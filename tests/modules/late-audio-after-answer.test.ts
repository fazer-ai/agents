import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { HumanMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { ingestHandler } from "@/graph/ingest-job";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { clearMediaAnnotations } from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import {
  MAX_RECOVERY_ATTEMPTS,
  recoverStrandedDelivery,
} from "@/modules/chatwoot/recover-delivery";
import { recordAndProcessChatwootDelivery } from "@/modules/chatwoot/webhook";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// A message a turn answered from its text, whose voice note Chatwoot attaches only on a later update:
// the turn covered the message without the note, so the note's words still owe the memory, live and
// on the recovery, and a note the turn did read is not written a second time.
const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

const INBOX = 84;
const BOT = 24;
const WORDS = "quero remarcar a entrega para sexta";
const SENT_AT = Math.floor(Date.now() / 1000) - 600;
let tenantId = 0n;
let instanceId = 0n;
let stt = 0;
let sttOk = true;
const sttFetch = (async () => {
  stt += 1;
  return sttOk
    ? new Response(JSON.stringify({ text: WORDS }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    : new Response("down", { status: 503 });
}) as unknown as typeof fetch;

function client(messageId: number, text: string, audio: () => boolean) {
  const c = {
    getConversation: async (conversationId: number) => ({
      id: conversationId,
      status: "pending",
      inbox_id: INBOX,
      last_activity_at: SENT_AT,
      timestamp: SENT_AT,
      meta: { assignee: null, sender: { id: 78, name: "Cliente" } },
    }),
    getMessages: async (_c: number, o?: { after?: number }) =>
      o?.after !== undefined
        ? { payload: [] }
        : {
            payload: [
              {
                id: messageId,
                content: text,
                message_type: 0,
                private: false,
                inbox_id: INBOX,
                created_at: SENT_AT,
                sender: { id: 78, name: "Cliente", type: "contact" },
                attachments: audio()
                  ? [
                      {
                        id: 6000 + messageId,
                        file_type: "audio",
                        data_url: "https://chat.late-answer.example/a.ogg",
                        meta: {},
                      },
                    ]
                  : [],
              },
            ],
          },
    downloadAttachment: async () => ({
      bytes: new ArrayBuffer(64),
      contentType: "audio/ogg",
    }),
    updateAttachmentMeta: async () => ({}),
    sendMessage: async () => ({}),
    toggleTyping: async () => ({}),
    sendPrivateNote: async () => ({}),
    getConversationLabels: async () => [],
    listLabels: async () => [],
    listCustomAttributeDefinitions: async () => [],
    kanbanTaskForConversation: async () => null,
  } as unknown as ChatwootClient;
  return async () => c;
}

function webhook(
  event: "message_created" | "message_updated",
  convId: number,
  messageId: number,
  text: string,
  audio: boolean,
  // A person holds the conversation, and the words, when given, already ride on the attachment.
  held?: { words?: string },
) {
  const n = normalizeChatwootEvent({
    event,
    id: messageId,
    content: text,
    message_type: "incoming",
    private: false,
    created_at: SENT_AT,
    sender: { id: 78, name: "Cliente", type: "contact" },
    inbox: { id: INBOX, name: "Suporte" },
    attachments: audio
      ? [
          {
            id: 6000 + messageId,
            file_type: "audio",
            data_url: "https://chat.late-answer.example/a.ogg",
            ...(held?.words ? { transcribed_text: held.words } : {}),
          },
        ]
      : [],
    conversation: {
      id: convId,
      inbox_id: INBOX,
      status: held ? "open" : "pending",
      contact_inbox: { id: 84_000 + convId },
      meta: held
        ? {
            assignee_type: "User",
            assignee: { id: 5, name: "Ana" },
            sender: { id: 78, name: "Cliente" },
          }
        : { assignee: null, sender: { id: 78, name: "Cliente" } },
    },
  });
  if (!n) throw new Error("the webhook did not normalize");
  return n;
}

async function runIngests(memory: MemorySaver) {
  const ingests = await suDb.schedulerJob.findMany({
    where: { tenantId, kind: "INGEST_MESSAGE", status: "PENDING" },
    select: { id: true },
  });
  for (const j of ingests) {
    const claimed = await suDb.schedulerJob.update({
      where: { id: j.id },
      data: { status: "CLAIMED" },
      select: {
        id: true,
        payload: true,
        payloadSecret: true,
        claimSeq: true,
        attempts: true,
      },
    });
    await ingestHandler(
      {
        id: claimed.id,
        tenantId,
        kind: "INGEST_MESSAGE",
        payload: claimed.payload as Record<string, unknown>,
        payloadSecret: claimed.payloadSecret,
        attempts: claimed.attempts,
        claimSeq: claimed.claimSeq,
      } as never,
      appDb,
      memory,
    );
  }
}

// The appends armed for one message, whatever became of them.
async function armedFor(messageId: number) {
  return suDb.schedulerJob.count({
    where: {
      tenantId,
      kind: "INGEST_MESSAGE",
      dedupeKey: { endsWith: `:${messageId}` },
    },
  });
}

async function thread(memory: MemorySaver, convId: number) {
  const state = await buildThreadStateGraph(memory).getState({
    configurable: {
      thread_id: contactInboxThreadId(tenantId, instanceId, 84_000 + convId),
    },
  });
  return (
    (state.values as { messages?: BaseMessage[] } | undefined)?.messages ?? []
  ).map((m) =>
    typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  );
}

function deps(
  makeClient: ReturnType<typeof client>,
  memory: MemorySaver,
  model = "Entendi.",
) {
  return {
    makeClient,
    makeModel: () => new FakeListChatModel({ responses: [model] }),
    checkpointer: memory,
    sleep: async () => {},
    sttFetch,
  };
}

describe.skipIf(!dbUp)(
  "a voice note attached after the turn answered its message",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "LAA", slug: `laa-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 84,
        baseUrl: "https://chat.late-answer.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const key = await suDb.vaultEntry.create({
        data: { tenantId, name: "llm", secret: encryptJson("sk-test") },
        select: { id: true },
      });
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          settings: {
            debounce: { enabled: false },
            split: { enabled: false },
            stt: {
              enabled: true,
              provider: "openai",
              credentialRef: `vault:${key.id}`,
            },
          },
        },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: BOT,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `laa-route-${process.pid}`,
          name: "Atendente",
        },
      });
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX,
          name: "Suporte",
          agentId: agent.id,
        },
      });
    });

    afterAll(async () => {
      if (tenantId) {
        for (const table of [
          "execution_logs",
          "scheduler_jobs",
          "chatwoot_webhook_deliveries",
          "agent_threads",
          "audit_logs",
          "llm_usage",
          "conversations",
          "contacts",
          "inboxes",
          "chatwoot_agent_bots",
          "agents",
          "vault_entries",
          "chatwoot_instances",
        ]) {
          await suDb
            .$executeRawUnsafe(
              `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
            )
            .catch(() => undefined);
        }
        await suDb.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${tenantId}`,
        );
      }
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    // The turn answers "oi", then the update brings the note: read live (`live`), or left to the
    // recovery by a reading that failed, which reads it (`recovery`) or, on its last attempt with the
    // provider still down, folds in the unread-audio marker (`marker`).
    test.each([
      ["live", 8401, WORDS, 1],
      ["recovery", 8402, WORDS, 2],
      ["marker", 8403, "<mensagem de áudio não audível", 2],
    ] as const)(
      "%s: the note reaches memory once, beside the answered text",
      async (mode, convId, expected, reads) => {
        const messageId = convId * 10 + 1;
        const memory = new MemorySaver();
        let audioOnRest = false;
        const makeClient = client(messageId, "oi", () => audioOnRest);
        clearMediaAnnotations();
        stt = 0;
        sttOk = true;
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `laa-${process.pid}-${convId}-created`,
          agentBotId: BOT,
          normalized: webhook(
            "message_created",
            convId,
            messageId,
            "oi",
            false,
          ),
          base: appDb,
          deps: deps(makeClient, memory),
        });
        audioOnRest = true;
        sttOk = mode === "live";
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `laa-${process.pid}-${convId}-updated`,
          agentBotId: BOT,
          normalized: webhook("message_updated", convId, messageId, "oi", true),
          base: appDb,
          deps: deps(makeClient, memory),
        });
        if (mode !== "live") {
          const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
            where: {
              tenantId,
              deliveryId: `laa-${process.pid}-${convId}-updated`,
            },
            select: { id: true, status: true },
          });
          expect(row.status).toBe("DEAD");
          if (mode === "marker")
            await suDb.chatwootWebhookDelivery.update({
              where: { id: row.id },
              data: { attempts: MAX_RECOVERY_ATTEMPTS - 1 },
            });
          clearMediaAnnotations();
          sttOk = mode === "recovery";
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: row.id,
            base: appDb,
            deps: deps(makeClient, memory),
          });
          expect(
            (
              await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
                where: { id: row.id },
                select: { status: true },
              })
            ).status,
          ).toBe("PROCESSED");
        }
        await runIngests(memory);
        const texts = await thread(memory, convId);
        expect(texts.filter((t) => t.includes(expected))).toHaveLength(1);
        expect(texts.filter((t) => t === "oi")).toHaveLength(1);
        expect(stt).toBe(reads);
      },
    );

    // A turn that read the note itself has its words: an update that arrives with the note unread on
    // the wire (Chatwoot's write-back not landed yet) completes nothing.
    test("a note the covering turn read is not written again", async () => {
      const convId = 8404;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      const makeClient = client(messageId, "", () => true);
      clearMediaAnnotations();
      stt = 0;
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      clearMediaAnnotations();
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      expect(await armedFor(messageId)).toBe(0);
      // A later delivery that cannot read the note, on its last attempt: the marker for a note
      // whose words the turn read adds nothing either.
      clearMediaAnnotations();
      sttOk = false;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated-2`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: `laa-${process.pid}-${convId}-updated-2`,
        },
        select: { id: true },
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: row.id },
        data: { status: "DEAD", attempts: MAX_RECOVERY_ATTEMPTS - 1 },
      });
      clearMediaAnnotations();
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: row.id,
        base: appDb,
        deps: deps(makeClient, memory),
      });
      sttOk = true;
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(texts.filter((t) => t.includes(WORDS))).toHaveLength(1);
      expect(texts.filter((t) => t.includes("não audível"))).toHaveLength(0);
    });

    // A second unread update read no better adds no second marker, and one read later still adds
    // the words: the marker stands for a note nobody read, not for its words.
    test("after the marker, a repeat adds nothing and a later reading adds the words", async () => {
      const convId = 8406;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      let audioOnRest = false;
      const makeClient = client(messageId, "oi", () => audioOnRest);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "oi", false),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      audioOnRest = true;
      const unreadUpdate = async (n: number, read: boolean) => {
        clearMediaAnnotations();
        sttOk = read;
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `laa-${process.pid}-${convId}-updated-${n}`,
          agentBotId: BOT,
          normalized: webhook("message_updated", convId, messageId, "oi", true),
          base: appDb,
          deps: deps(makeClient, memory),
        });
        if (read) return;
        const row = await suDb.chatwootWebhookDelivery.update({
          where: {
            chatwootInstanceId_deliveryId: {
              chatwootInstanceId: instanceId,
              deliveryId: `laa-${process.pid}-${convId}-updated-${n}`,
            },
          },
          data: { attempts: MAX_RECOVERY_ATTEMPTS - 1 },
          select: { id: true },
        });
        clearMediaAnnotations();
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: row.id,
          base: appDb,
          deps: deps(makeClient, memory),
        });
      };
      await unreadUpdate(1, false);
      await runIngests(memory);
      await unreadUpdate(2, false);
      await runIngests(memory);
      await unreadUpdate(3, true);
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(
        texts.filter((t) => t.includes("<mensagem de áudio não audível")),
      ).toHaveLength(1);
      expect(texts.filter((t) => t.includes(WORDS))).toHaveLength(1);
    });

    // A message no turn read and the thread does not name yet is folded in as the message itself
    // (`ingest:<id>`), never as a completion of a message the thread does not hold, and a repeat of
    // the update completes nothing.
    test("a note on a message the thread does not name is folded in as the message", async () => {
      const convId = 8407;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      const makeClient = client(messageId, "oi", () => true);
      clearMediaAnnotations();
      // The creation, with no attachment yet and nothing to render.
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "", false, {
          words: WORDS,
        }),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true, {
          words: WORDS,
        }),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await runIngests(memory);
      // Chatwoot delivers the same update again.
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "", false, {
          words: WORDS,
        }),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated-again`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true, {
          words: WORDS,
        }),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await runIngests(memory);
      const state = await buildThreadStateGraph(memory).getState({
        configurable: {
          thread_id: contactInboxThreadId(
            tenantId,
            instanceId,
            84_000 + convId,
          ),
        },
      });
      expect(
        ((state.values as { messages?: BaseMessage[] }).messages ?? [])
          .filter((m) => String(m.content).includes(WORDS))
          .map((m) => m.id),
      ).toEqual([`ingest:${messageId}`]);
    });

    // The message is out of the thread on purpose (the compaction summarized its attendance away):
    // the note completes only a message the thread names, and the message is not written again.
    test("a covered message the thread no longer names is not written again", async () => {
      const convId = 8405;
      const messageId = convId * 10 + 1;
      let audioOnRest = false;
      const makeClient = client(messageId, "oi", () => audioOnRest);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "oi", false),
        base: appDb,
        deps: deps(makeClient, new MemorySaver()),
      });
      audioOnRest = true;
      const compacted = new MemorySaver();
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true),
        base: appDb,
        deps: deps(makeClient, compacted),
      });
      expect(await armedFor(messageId)).toBe(0);
      await runIngests(compacted);
      expect(await thread(compacted, convId)).toEqual([]);
    });

    // The thread cannot be read when the update asks whether it already holds the note: the turn's
    // coverage proves nothing about the note, so the completion is armed and the ingestion decides.
    test("an unreadable thread leaves the note to the ingestion", async () => {
      const convId = 8408;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      let failReads = false;
      const flaky = new Proxy(memory, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (prop === "getTuple" && typeof v === "function")
            return (...a: unknown[]) => {
              if (failReads) throw new Error("checkpoint store down");
              return v.apply(target, a);
            };
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let audioOnRest = false;
      const makeClient = client(messageId, "oi", () => audioOnRest);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "oi", false),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      audioOnRest = true;
      failReads = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true),
        base: appDb,
        deps: deps(makeClient, flaky as unknown as MemorySaver),
      });
      failReads = false;
      expect(await armedFor(messageId)).toBe(1);
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(texts.filter((t) => t.includes(WORDS))).toHaveLength(1);
      expect(texts.filter((t) => t === "oi")).toHaveLength(1);
    });

    // A sibling delivery queued the note's words, then the recovery's last attempt could not read
    // it: the marker never takes the words' place in the queued append.
    test("a queued transcript outranks a later unread marker", async () => {
      const convId = 8409;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      let audioOnRest = false;
      const makeClient = client(messageId, "oi", () => audioOnRest);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "oi", false),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      audioOnRest = true;
      // The words arrive on one delivery of the update, read live and queued, not yet run.
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated-1`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      expect(await armedFor(messageId)).toBe(1);
      // Another delivery of the same update fails its reading and reaches its last attempt.
      clearMediaAnnotations();
      sttOk = false;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated-2`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "oi", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: `laa-${process.pid}-${convId}-updated-2`,
        },
        select: { id: true, status: true },
      });
      expect(row.status).toBe("DEAD");
      await suDb.chatwootWebhookDelivery.update({
        where: { id: row.id },
        data: { attempts: MAX_RECOVERY_ATTEMPTS - 1 },
      });
      clearMediaAnnotations();
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: row.id,
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(texts.filter((t) => t.includes(WORDS))).toHaveLength(1);
      expect(texts.filter((t) => t.includes("não audível"))).toHaveLength(0);
    });

    // A thread written before the proof by id: the turn's input carries the note's words but no
    // stamp. The update arms the completion, and under the lock the exact block in that input's text
    // holds it, so the words are not written twice.
    test("a thread from before the proof by id is read for the exact block", async () => {
      const convId = 8410;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      const makeClient = client(messageId, "", () => true);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook("message_created", convId, messageId, "", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      const graph = buildThreadStateGraph(memory);
      const config = {
        configurable: {
          thread_id: contactInboxThreadId(
            tenantId,
            instanceId,
            84_000 + convId,
          ),
        },
      };
      const before =
        ((await graph.getState(config)).values as { messages?: BaseMessage[] })
          .messages ?? [];
      const legacy = before
        .filter((m) => m.additional_kwargs?.fazerHeardAudio !== undefined)
        .map((m) => {
          const { fazerHeardAudio: _dropped, ...rest } = m.additional_kwargs;
          return new HumanMessage({
            id: m.id,
            content: m.content,
            additional_kwargs: rest,
          });
        });
      expect(legacy.length).toBeGreaterThan(0);
      await graph.updateState(config, { messages: legacy }, THREAD_STATE_NODE);
      clearMediaAnnotations();
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook("message_updated", convId, messageId, "", true),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      expect(await armedFor(messageId)).toBe(1);
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(texts.filter((t) => t.includes(WORDS))).toHaveLength(1);
    });
    // A person holds the conversation, so no turn covers the message: its text is folded in on the
    // creation, and the voice note Chatwoot attaches later is read by nobody, down to the recovery's
    // last attempt. The marker completes the message the thread already holds.
    test("an unread note on a message held while a person attended reaches memory as the marker", async () => {
      const convId = 8411;
      const messageId = convId * 10 + 1;
      const memory = new MemorySaver();
      let audioOnRest = false;
      const makeClient = client(messageId, "oi", () => audioOnRest);
      clearMediaAnnotations();
      sttOk = true;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-created`,
        agentBotId: BOT,
        normalized: webhook(
          "message_created",
          convId,
          messageId,
          "oi",
          false,
          {},
        ),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await runIngests(memory);
      expect(
        (await thread(memory, convId)).filter((t) => t === "oi"),
      ).toHaveLength(1);
      audioOnRest = true;
      clearMediaAnnotations();
      sttOk = false;
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `laa-${process.pid}-${convId}-updated`,
        agentBotId: BOT,
        normalized: webhook(
          "message_updated",
          convId,
          messageId,
          "oi",
          true,
          {},
        ),
        base: appDb,
        deps: deps(makeClient, memory),
      });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: `laa-${process.pid}-${convId}-updated`,
        },
        select: { id: true, status: true },
      });
      expect(row.status).toBe("DEAD");
      await suDb.chatwootWebhookDelivery.update({
        where: { id: row.id },
        data: { attempts: MAX_RECOVERY_ATTEMPTS - 1 },
      });
      clearMediaAnnotations();
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: row.id,
        base: appDb,
        deps: deps(makeClient, memory),
      });
      await runIngests(memory);
      const texts = await thread(memory, convId);
      expect(
        texts.filter((t) => t.includes("<mensagem de áudio não audível")),
      ).toHaveLength(1);
      expect(texts.filter((t) => t === "oi")).toHaveLength(1);
    });
  },
);
