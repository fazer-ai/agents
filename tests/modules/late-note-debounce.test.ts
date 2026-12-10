import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { ingestHandler } from "@/graph/ingest-job";
import { buildThreadStateGraph } from "@/graph/thread-state";
import {
  clearMediaAnnotations,
  mediaAnnotationFor,
  stashMediaAnnotation,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { recoverStrandedDelivery } from "@/modules/chatwoot/recover-delivery";
import { recordAndProcessChatwootDelivery } from "@/modules/chatwoot/webhook";
import {
  clearContactAuthState,
  mediaAdmissionKey,
  mediaAlreadyAdmitted,
} from "@/modules/contact-auth/state";
import { reengageConversation } from "@/modules/conversations/reengage";
import { flushDebounceJob } from "@/modules/debounce/handler";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// A late voice note's recovery that comes while the creation's debounce flush is still queued, on a
// conversation the bot holds: the flush's turn reads the words in with the message, so the replay
// waits for it and then closes on the turn's coverage, and memory holds the words once.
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

const INBOX = 81;
const BOT = 19;
const WORDS = "quero trocar o horário da consulta";
const SENT_AT = Math.floor(Date.now() / 1000) - 600;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;

function audioMessage(id: number, restWords = true) {
  return {
    id,
    content: "",
    message_type: 0,
    private: false,
    inbox_id: INBOX,
    created_at: SENT_AT,
    sender: { id: 77, name: "Cliente", type: "contact" },
    attachments: [
      {
        id: 5000 + id,
        file_type: "audio",
        data_url: "https://chat.repro.example/audio.ogg",
        meta: restWords ? { transcribed_text: WORDS } : {},
      },
    ],
  };
}

function client(
  messageId: number,
  sent: Array<[number, string]>,
  restWords = true,
) {
  const c = {
    getConversation: async (conversationId: number) => ({
      id: conversationId,
      status: "pending",
      inbox_id: INBOX,
      last_activity_at: SENT_AT,
      timestamp: SENT_AT,
      meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
    }),
    getMessages: async (_c: number, o?: { after?: number }) =>
      o?.after !== undefined
        ? { payload: [] }
        : { payload: [audioMessage(messageId, restWords)] },
    downloadAttachment: async () => ({
      bytes: new ArrayBuffer(64),
      contentType: "audio/ogg",
    }),
    updateAttachmentMeta: async () => ({}),
    sendMessage: async (conversationId: number, content: string) => {
      sent.push([conversationId, content]);
      return {};
    },
    toggleTyping: async () => ({}),
    sendPrivateNote: async () => ({}),
    listLabels: async () => [],
    listCustomAttributeDefinitions: async () => [],
    kanbanTaskForConversation: async () => null,
  } as unknown as ChatwootClient;
  return async () => c;
}

describe.skipIf(!dbUp)(
  "a late voice note recovered while its debounce flush is queued",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "RDL", slug: `rdl-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 81,
        baseUrl: "https://chat.repro.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const llm = await suDb.vaultEntry.create({
        data: { tenantId, name: "llm", secret: encryptJson("sk-test") },
        select: { id: true },
      });
      const stt = await suDb.vaultEntry.create({
        data: { tenantId, name: "stt", secret: encryptJson("stt-key") },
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
            credentialRef: `vault:${llm.id}`,
          },
          settings: {
            debounce: { enabled: true, windowSeconds: 15 },
            stt: {
              enabled: true,
              provider: "openai",
              credentialRef: `vault:${stt.id}`,
            },
          },
        },
      });
      agentId = agent.id;
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
          chatwootAgentBotId: BOT,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `rdl-route-${process.pid}`,
          name: "Atendente",
        },
      });
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX,
          name: "Suporte",
          agentId,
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

    test("the replay waits for the queued flush, and memory holds the words once", async () => {
      const convId = 9801;
      const messageId = 9901;
      const contactInboxId = 81_000 + convId;
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const webhook = (event: string) =>
        normalizeChatwootEvent({
          event,
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: SENT_AT,
          sender: { id: 77, name: "Cliente", type: "contact" },
          inbox: { id: INBOX, name: "Suporte" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              data_url: "https://chat.repro.example/audio.ogg",
            },
          ],
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: contactInboxId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          },
        });
      const memory = new MemorySaver();
      const sent: Array<[number, string]> = [];
      const makeClient = client(messageId, sent);
      let sttOk = false;
      const deps = {
        makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
        checkpointer: memory,
        sleep: async () => {},
        sttFetch: (async () => {
          return sttOk
            ? new Response(JSON.stringify({ text: WORDS }), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response("down", { status: 503 });
        }) as unknown as typeof fetch,
      };

      // The creation, live: its note cannot be read yet, and the bot's burst waits on the debounce.
      const created = webhook("message_created");
      if (!created) throw new Error("the creation did not normalize");
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `rdl-${process.pid}-create`,
        agentBotId: BOT,
        normalized: created,
        base: appDb,
        deps,
      });
      const debounceJob = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "DEBOUNCE",
          status: "PENDING",
          dedupeKey: { contains: String(convId) },
        },
        select: { id: true },
      });

      // The update bringing the note, read live on a conversation the bot holds: handed to the recovery.
      sttOk = true;
      const updated = webhook("message_updated");
      if (!updated) throw new Error("the update did not normalize");
      await recordAndProcessChatwootDelivery({
        tenantId,
        instanceId,
        deliveryId: `rdl-${process.pid}-update`,
        agentBotId: BOT,
        normalized: updated,
        base: appDb,
        deps,
      });
      const lateRow = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, event: "message_updated" },
        select: { id: true, status: true },
      });
      expect(lateRow.status).toBe("DEAD");

      // The recovery runs before the flush: it waits for it.
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        }),
      ).toBe("deferred");

      const runIngests = async () => {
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
        return ingests.length;
      };
      expect(await runIngests()).toBe(0);

      // The flush the creation armed reads the message with its words.
      const flushJob = await suDb.schedulerJob.update({
        where: { id: debounceJob.id },
        data: { status: "CLAIMED", runAt: new Date() },
        select: { id: true, claimSeq: true, payload: true },
      });
      // A flush already claimed is still the turn that reads the words.
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        }),
      ).toBe("deferred");
      await flushDebounceJob({
        job: {
          id: flushJob.id,
          tenantId,
          kind: "DEBOUNCE",
          payload: flushJob.payload as Record<string, unknown>,
          attempts: 0,
          claimSeq: flushJob.claimSeq,
        },
        base: appDb,
        deps: { makeModel: deps.makeModel, makeClient, checkpointer: memory },
      });
      await suDb.schedulerJob.updateMany({
        where: { id: debounceJob.id, status: "CLAIMED" },
        data: { status: "DONE" },
      });

      // The flush closed the note's row in the write that says it folded the words in: the
      // recovery's next attempt finds it settled, with nothing to append.
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        }),
      ).toBe("superseded");
      expect(await runIngests()).toBe(0);

      const state = await buildThreadStateGraph(memory).getState({
        configurable: { thread_id: graphThreadId },
      });
      const messages =
        (state.values as { messages?: BaseMessage[] } | undefined)?.messages ??
        [];
      const content = (m: BaseMessage) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      expect(messages.filter((m) => content(m).includes(WORDS))).toHaveLength(
        1,
      );
      expect(sent).toEqual([[convId, "Entendi."]]);
    });

    // A process that drains no flush (its debounce worker off) does not wait for one: the replay reads
    // the note now.
    test("a replay does not wait for a flush when this process drains none", async () => {
      const convId = 9803;
      const messageId = 9903;
      const contactInboxId = 81_000 + convId;
      const webhook = (event: string) =>
        normalizeChatwootEvent({
          event,
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: SENT_AT,
          sender: { id: 77, name: "Cliente", type: "contact" },
          inbox: { id: INBOX, name: "Suporte" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              data_url: "https://chat.repro.example/audio.ogg",
            },
          ],
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: contactInboxId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          },
        });
      const memory = new MemorySaver();
      const sent: Array<[number, string]> = [];
      let sttOk = false;
      const deps = {
        makeClient: client(messageId, sent),
        makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
        checkpointer: memory,
        sleep: async () => {},
        sttFetch: (async () =>
          sttOk
            ? new Response(JSON.stringify({ text: WORDS }), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response("down", { status: 503 })) as unknown as typeof fetch,
      };
      for (const event of ["message_created", "message_updated"]) {
        const n = webhook(event);
        if (!n) throw new Error("the webhook did not normalize");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${messageId}-${event}`,
          agentBotId: BOT,
          normalized: n,
          base: appDb,
          deps,
        });
        sttOk = true;
      }
      expect(
        await suDb.schedulerJob.count({
          where: { tenantId, kind: "DEBOUNCE", status: "PENDING" },
        }),
      ).toBeGreaterThan(0);
      const lateRow = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, conversationId: convId, event: "message_updated" },
        select: { id: true },
      });
      const saved = config.debounceWorker.enabled;
      config.debounceWorker.enabled = false;
      try {
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: lateRow.id,
            base: appDb,
            deps,
          }),
        ).not.toBe("deferred");
      } finally {
        config.debounceWorker.enabled = saved;
      }
    });

    // The update brings the words on the wire while the creation's flush is queued, and Chatwoot's page
    // does not carry them yet: the flush reads the update's words, with no provider call.
    test("a live update's words reach a queued flush", async () => {
      const convId = 9802;
      const messageId = 9902;
      const contactInboxId = 81_000 + convId;
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const webhook = (event: string, words: boolean) =>
        normalizeChatwootEvent({
          event,
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: SENT_AT,
          sender: { id: 77, name: "Cliente", type: "contact" },
          inbox: { id: INBOX, name: "Suporte" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              ...(words
                ? {
                    data_url: "https://chat.repro.example/audio.ogg",
                    transcribed_text: WORDS,
                  }
                : {}),
            },
          ],
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: contactInboxId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          },
        });
      const memory = new MemorySaver();
      const sent: Array<[number, string]> = [];
      const makeClient = client(messageId, sent, false);
      let sttCalls = 0;
      const deps = {
        makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
        checkpointer: memory,
        sleep: async () => {},
        sttFetch: (async () => {
          sttCalls += 1;
          return new Response(JSON.stringify({ text: WORDS }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      };
      for (const [event, words] of [
        ["message_created", false],
        ["message_updated", true],
      ] as const) {
        const n = webhook(event, words);
        if (!n) throw new Error("the webhook did not normalize");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${messageId}-${event}`,
          agentBotId: BOT,
          normalized: n,
          base: appDb,
          deps,
        });
      }
      const debounceJob = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "DEBOUNCE",
          status: "PENDING",
          dedupeKey: { contains: String(convId) },
        },
        select: { id: true, claimSeq: true, payload: true },
      });
      await suDb.schedulerJob.update({
        where: { id: debounceJob.id },
        data: { status: "CLAIMED", runAt: new Date() },
      });
      await flushDebounceJob({
        job: {
          id: debounceJob.id,
          tenantId,
          kind: "DEBOUNCE",
          payload: debounceJob.payload as Record<string, unknown>,
          attempts: 0,
          claimSeq: debounceJob.claimSeq,
        },
        base: appDb,
        deps: { makeModel: deps.makeModel, makeClient, checkpointer: memory },
      });
      const state = await buildThreadStateGraph(memory).getState({
        configurable: { thread_id: graphThreadId },
      });
      const messages =
        (state.values as { messages?: BaseMessage[] } | undefined)?.messages ??
        [];
      const content = (m: BaseMessage) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      expect(messages.filter((m) => content(m).includes(WORDS))).toHaveLength(
        1,
      );
      expect(sttCalls).toBe(0);
    });

    // A /teste responder queues its turn but remembers nothing between turns, so the update with the
    // words reaches no memory of its own: the words still go where that turn's flush reads them.
    test("a live update's words are kept for a test responder's queued flush", async () => {
      const convId = 9804;
      const messageId = 9904;
      clearMediaAnnotations();
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "test" },
      });
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          status: "pending",
          testActivatedAt: new Date(),
          threadId: `rdl-${process.pid}-${convId}`,
          lastEventAt: new Date(SENT_AT * 1000),
          contactInboxId: 81_000 + convId,
        },
      });
      try {
        const n = normalizeChatwootEvent({
          event: "message_updated",
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: SENT_AT,
          sender: { id: 77, name: "Cliente", type: "contact" },
          inbox: { id: INBOX, name: "Suporte" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              data_url: "https://chat.repro.example/audio.ogg",
              transcribed_text: WORDS,
            },
          ],
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: 81_000 + convId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          },
        });
        if (!n) throw new Error("the webhook did not normalize");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${messageId}-updated`,
          agentBotId: BOT,
          normalized: n,
          base: appDb,
          deps: {
            makeClient: client(messageId, [], false),
            makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        });
        expect(
          mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
        ).toBe(WORDS);
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { mode: "production" },
        });
      }
    });

    // After a restart the flush holds no yes for a voice note whose own gate gave no answer (its
    // endpoint timed out on the recovery, which writes no refusal): the burst's yes does not answer
    // for the note, so the fill asks the note's gate, reads it only on that gate's own yes, and
    // keeps that yes. Its no, or the flush's own gate refusing the whole burst, raises the refusal
    // mark, and a refused note is remembered as unheard, never as late. A yes this process still
    // holds from the arrival pass is not asked again.
    test.each([
      ["the note's gate gives no answer", "error", 0, 9806],
      ["the note's gate allows", "allowed", 1, 9807],
      ["the arrival pass's yes is still held", "cached", 1, 9809],
      ["the note's gate refuses", "denied", 0, 9810],
      ["the flush's own gate refuses the burst", "burst-denied", 0, 9811],
      [
        "the note's gate refuses a note the arrival could not download",
        "denied-unavailable",
        0,
        9812,
      ],
      [
        "a later refusal covers a note whose transcription timed out",
        "denied-timed-out",
        0,
        9813,
      ],
      [
        "the flush's own gate, asked without the text it is sent, refuses the burst",
        "burst-denied-textless",
        0,
        9815,
      ],
    ] as const)(
      "after a restart, a flush reads an unread note only on its own gate's yes: %s",
      async (_label, noteGate, expectedStt, convId) => {
        const messageId = convId + 100;
        const key = await suDb.vaultEntry.create({
          data: {
            tenantId,
            name: `auth-${convId}`,
            kind: "bearer_token",
            secret: encryptJson("AUTH"),
          },
          select: { id: true },
        });
        const before = await suDb.agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        });
        await suDb.agent.update({
          where: { id: agentId },
          data: {
            settings: {
              ...(before.settings as Record<string, unknown>),
              contactAuth: {
                enabled: true,
                url: "https://203.0.113.9:9443/check",
                credentialRef: `vault:${key.id}`,
                handoffEnabled: false,
                ...(noteGate === "burst-denied-textless"
                  ? { includeMessageText: true }
                  : {}),
              },
            },
          },
        });
        const burstDenied =
          noteGate === "burst-denied" || noteGate === "burst-denied-textless";
        const answers: Array<"allowed" | "error" | "denied"> = [];
        // The gate's contract: a 401 is a denial.
        let authCalls = 0;
        const contactAuthFetch = (async () => {
          authCalls += 1;
          const answer = answers.shift();
          return answer === "error"
            ? new Response("down", { status: 500 })
            : answer === "denied"
              ? new Response("no", { status: 401 })
              : new Response(JSON.stringify({ authorized: true }), {
                  status: 200,
                });
        }) as unknown as typeof fetch;
        let sttCalls = 0;
        let sttOk = false;
        const sttFetch = (async () => {
          sttCalls += 1;
          return sttOk
            ? new Response(JSON.stringify({ text: WORDS }), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response("down", { status: 503 });
        }) as unknown as typeof fetch;
        const memory = new MemorySaver();
        const makeClient = client(messageId, [], false);
        try {
          const n = normalizeChatwootEvent({
            event: "message_created",
            id: messageId,
            content: "",
            message_type: "incoming",
            private: false,
            created_at: SENT_AT,
            sender: { id: convId, name: "Cliente", type: "contact" },
            inbox: { id: INBOX, name: "Suporte" },
            attachments: [
              {
                id: 5000 + messageId,
                file_type: "audio",
                data_url: "https://chat.repro.example/audio.ogg",
              },
            ],
            conversation: {
              id: convId,
              inbox_id: INBOX,
              status: "pending",
              contact_inbox: { id: 81_000 + convId },
              meta: {
                assignee: null,
                sender: {
                  id: convId,
                  name: "Cliente",
                  phone_number: "+5511966665555",
                },
              },
            },
          });
          if (!n) throw new Error("the webhook did not normalize");
          answers.push("allowed");
          await recordAndProcessChatwootDelivery({
            tenantId,
            instanceId,
            deliveryId: `rdl-${process.pid}-${messageId}-created`,
            agentBotId: BOT,
            normalized: n,
            base: appDb,
            deps: {
              makeClient,
              makeModel: () =>
                new FakeListChatModel({ responses: ["Entendi."] }),
              checkpointer: memory,
              sleep: async () => {},
              sttFetch,
              contactAuthFetch,
            },
          });
          // The restart: this process holds no annotation and, but in the last case, no yes.
          await new Promise((r) => setTimeout(r, 5));
          clearMediaAnnotations();
          if (noteGate !== "cached") clearContactAuthState();
          sttOk = true;
          // The update that follows the note reaches a gate whose endpoint is down: no answer, so no
          // refusal is written and the note is not read.
          answers.push("error");
          if (noteGate !== "cached")
            await recordAndProcessChatwootDelivery({
              tenantId,
              instanceId,
              deliveryId: `rdl-${process.pid}-${messageId}-updated`,
              agentBotId: BOT,
              normalized: { ...n, event: "message_updated" },
              base: appDb,
              deps: {
                makeClient,
                makeModel: () =>
                  new FakeListChatModel({ responses: ["Entendi."] }),
                checkpointer: memory,
                sleep: async () => {},
                sttFetch,
                contactAuthFetch,
              },
            });
          expect(
            (
              await suDb.conversation.findFirstOrThrow({
                where: { tenantId, chatwootConversationId: convId },
                select: { mediaRefusedThroughMessageId: true },
              })
            ).mediaRefusedThroughMessageId,
          ).toBeNull();
          sttCalls = 0;
          authCalls = 0;
          answers.length = 0;
          // NOTE: The arrival pass's mark that the file could not be downloaded, held again.
          if (noteGate === "denied-unavailable")
            stashMediaAnnotation(
              { tenantId, instanceId, messageId },
              { transcriptionUnavailable: true },
            );
          // NOTE: The arrival pass gave up on the words, then a refusal of a later message covered the note.
          if (noteGate === "denied-timed-out") {
            stashMediaAnnotation(
              { tenantId, instanceId, messageId },
              { transcriptionTimedOut: true },
            );
            await suDb.conversation.updateMany({
              where: { tenantId, chatwootConversationId: convId },
              data: { mediaRefusedThroughMessageId: BigInt(messageId + 5) },
            });
          }
          const refusedNote =
            noteGate === "denied" ||
            noteGate === "denied-unavailable" ||
            noteGate === "denied-timed-out";
          if (burstDenied) answers.push("denied");
          else
            answers.push(
              "allowed",
              noteGate === "cached"
                ? "error"
                : refusedNote
                  ? "denied"
                  : noteGate,
            );
          const job = await suDb.schedulerJob.findFirstOrThrow({
            where: {
              tenantId,
              kind: "DEBOUNCE",
              status: "PENDING",
              dedupeKey: { contains: String(convId) },
            },
            select: { id: true, claimSeq: true, payload: true },
          });
          await suDb.schedulerJob.update({
            where: { id: job.id },
            data: { status: "CLAIMED", runAt: new Date() },
          });
          await flushDebounceJob({
            job: {
              id: job.id,
              tenantId,
              kind: "DEBOUNCE",
              payload: job.payload as Record<string, unknown>,
              attempts: 0,
              claimSeq: job.claimSeq,
            },
            base: appDb,
            deps: {
              makeModel: () =>
                new FakeListChatModel({ responses: ["Entendi."] }),
              makeClient,
              checkpointer: memory,
              sttFetch,
              contactAuthFetch,
            },
          });
          expect(sttCalls).toBe(expectedStt);
          expect(authCalls).toBe(
            noteGate === "cached" ||
              burstDenied ||
              noteGate === "denied-timed-out"
              ? 1
              : 2,
          );
          expect(
            mediaAlreadyAdmitted(
              mediaAdmissionKey(tenantId, instanceId, messageId, agentId),
            ),
          ).toBe(noteGate === "allowed" || noteGate === "cached");
          expect(
            (
              await suDb.conversation.findFirstOrThrow({
                where: { tenantId, chatwootConversationId: convId },
                select: { mediaRefusedThroughMessageId: true },
              })
            ).mediaRefusedThroughMessageId,
          ).toBe(
            noteGate === "denied-timed-out"
              ? BigInt(messageId + 5)
              : refusedNote || noteGate === "burst-denied"
                ? BigInt(messageId)
                : null,
          );
          // What the turn remembered of the note: a refused one is unheard, never late.
          const state = await buildThreadStateGraph(memory).getState({
            configurable: {
              thread_id: contactInboxThreadId(
                tenantId,
                instanceId,
                81_000 + convId,
              ),
            },
          });
          const remembered = (
            (state.values as { messages?: BaseMessage[] } | undefined)
              ?.messages ?? []
          )
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : JSON.stringify(m.content),
            )
            .join("\n");
          if (refusedNote || burstDenied)
            expect(remembered).not.toContain("não ficou pronta a tempo");
          if (refusedNote)
            expect(remembered).toContain("mensagem de áudio não audível");
        } finally {
          await suDb.agent.update({
            where: { id: agentId },
            data: { settings: before.settings as never },
          });
        }
      },
    );

    // A re-engage that heard a late voice note settles the note's debt in the same write that says a
    // turn folded its words in: a restart before the note's recovery does not send it to STT again.
    test("a re-engage that heard a late note closes its debt, so a restart's recovery does not read it again", async () => {
      const convId = 9814;
      const messageId = convId + 100;
      const key = await suDb.vaultEntry.create({
        data: {
          tenantId,
          name: `auth-${convId}`,
          kind: "bearer_token",
          secret: encryptJson("AUTH"),
        },
        select: { id: true },
      });
      const before = await suDb.agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { settings: true },
      });
      await suDb.agent.update({
        where: { id: agentId },
        data: {
          settings: {
            ...(before.settings as Record<string, unknown>),
            contactAuth: {
              enabled: true,
              url: "https://203.0.113.9:9443/check",
              credentialRef: `vault:${key.id}`,
              handoffEnabled: false,
            },
          },
        },
      });
      const answers: Array<"allowed" | "error" | "denied"> = [];
      // The gate's contract: a 401 is a denial.
      const contactAuthFetch = (async () => {
        const answer = answers.shift();
        return answer === "error"
          ? new Response("down", { status: 500 })
          : answer === "denied"
            ? new Response("no", { status: 401 })
            : new Response(JSON.stringify({ authorized: true }), {
                status: 200,
              });
      }) as unknown as typeof fetch;
      let sttCalls = 0;
      let sttOk = false;
      const sttFetch = (async () => {
        sttCalls += 1;
        return sttOk
          ? new Response(JSON.stringify({ text: WORDS }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : new Response("down", { status: 503 });
      }) as unknown as typeof fetch;
      const memory = new MemorySaver();
      const makeClient = client(messageId, [], false);
      try {
        const n = normalizeChatwootEvent({
          event: "message_created",
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: SENT_AT,
          sender: { id: convId, name: "Cliente", type: "contact" },
          inbox: { id: INBOX, name: "Suporte" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              data_url: "https://chat.repro.example/audio.ogg",
            },
          ],
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: 81_000 + convId },
            meta: {
              assignee: null,
              sender: {
                id: convId,
                name: "Cliente",
                phone_number: "+5511966665555",
              },
            },
          },
        });
        if (!n) throw new Error("the webhook did not normalize");
        answers.push("allowed");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${messageId}-created`,
          agentBotId: BOT,
          normalized: n,
          base: appDb,
          deps: {
            makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
            checkpointer: memory,
            sleep: async () => {},
            sttFetch,
            contactAuthFetch,
          },
        });
        // The restart: this process holds no annotation and, but in the last case, no yes.
        await new Promise((r) => setTimeout(r, 5));
        clearMediaAnnotations();
        clearContactAuthState();
        sttOk = true;
        // The update that follows the note reaches a gate whose endpoint is down: no answer, so no
        // refusal is written and the note is not read.
        answers.push("error");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${messageId}-updated`,
          agentBotId: BOT,
          normalized: { ...n, event: "message_updated" },
          base: appDb,
          deps: {
            makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
            checkpointer: memory,
            sleep: async () => {},
            sttFetch,
            contactAuthFetch,
          },
        });
        expect(
          (
            await suDb.conversation.findFirstOrThrow({
              where: { tenantId, chatwootConversationId: convId },
              select: { mediaRefusedThroughMessageId: true },
            })
          ).mediaRefusedThroughMessageId,
        ).toBeNull();
        const lateRow = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: {
            tenantId,
            deliveryId: `rdl-${process.pid}-${messageId}-updated`,
          },
          select: { id: true, status: true },
        });
        expect(lateRow.status).toBe("DEAD");
        sttCalls = 0;
        answers.length = 0;
        const convDbId = (
          await suDb.conversation.findFirstOrThrow({
            where: { tenantId, chatwootConversationId: convId },
            select: { id: true },
          })
        ).id;
        const deps = {
          makeClient,
          makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
          checkpointer: memory,
          sleep: async () => {},
          sttFetch,
          contactAuthFetch,
        };
        answers.push("allowed", "allowed");
        const res = await reengageConversation(
          { tenantId, userId: null, role: "TENANT_ADMIN" },
          convDbId,
          deps,
          appDb,
        );
        expect(res.outcome).toBe("posted");
        expect(sttCalls).toBe(1);
        expect(
          await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: lateRow.id },
            select: { status: true, turnCovered: true },
          }),
        ).toEqual({ status: "PROCESSED", turnCovered: true });
        // The restart, then the note's recovery.
        clearMediaAnnotations();
        clearContactAuthState();
        answers.push("allowed", "allowed");
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        });
        expect(sttCalls).toBe(1);
        expect(
          (
            await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
              where: { id: lateRow.id },
              select: { status: true },
            })
          ).status,
        ).toBe("PROCESSED");
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { settings: before.settings as never },
        });
      }
    });

    // A test responder remembers nothing between turns, so a stranded update with the words has no
    // proof of its own until the queued flush reads them in with the message: its recovery waits for
    // that flush instead of spending its attempts and reporting the memory lost.
    test("a test responder's stranded update with the words waits for the queued flush", async () => {
      const convId = 9808;
      const messageId = 9908;
      clearMediaAnnotations();
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "test" },
      });
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          status: "pending",
          testActivatedAt: new Date(),
          threadId: `rdl-${process.pid}-${convId}`,
          lastEventAt: new Date(SENT_AT * 1000),
          contactInboxId: 81_000 + convId,
        },
      });
      const memory = new MemorySaver();
      const makeClient = client(messageId, [], true);
      const deps = {
        makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
        checkpointer: memory,
        sleep: async () => {},
      };
      try {
        for (const [event, words] of [
          ["message_created", false],
          ["message_updated", true],
        ] as const) {
          const n = normalizeChatwootEvent({
            event,
            id: messageId,
            content: "",
            message_type: "incoming",
            private: false,
            created_at: SENT_AT,
            sender: { id: 77, name: "Cliente", type: "contact" },
            inbox: { id: INBOX, name: "Suporte" },
            attachments: [
              {
                id: 5000 + messageId,
                file_type: "audio",
                ...(words
                  ? {
                      data_url: "https://chat.repro.example/audio.ogg",
                      transcribed_text: WORDS,
                    }
                  : {}),
              },
            ],
            conversation: {
              id: convId,
              inbox_id: INBOX,
              status: "pending",
              contact_inbox: { id: 81_000 + convId },
              meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
            },
          });
          if (!n) throw new Error("the webhook did not normalize");
          await recordAndProcessChatwootDelivery({
            tenantId,
            instanceId,
            deliveryId: `rdl-${process.pid}-${messageId}-${event}`,
            agentBotId: BOT,
            normalized: n,
            base: appDb,
            deps,
          });
        }
        // The process died with the update's row claimed: the sweep leaves it DEAD for the recovery.
        const lateRow = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: { tenantId, conversationId: convId, event: "message_updated" },
          select: { id: true },
        });
        await suDb.chatwootWebhookDelivery.update({
          where: { id: lateRow.id },
          data: { status: "DEAD", attempts: 0 },
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: lateRow.id,
            base: appDb,
            deps,
          }),
        ).toBe("deferred");
        const job = await suDb.schedulerJob.findFirstOrThrow({
          where: {
            tenantId,
            kind: "DEBOUNCE",
            status: "PENDING",
            dedupeKey: { contains: String(convId) },
          },
          select: { id: true, claimSeq: true, payload: true },
        });
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "CLAIMED", runAt: new Date() },
        });
        await flushDebounceJob({
          job: {
            id: job.id,
            tenantId,
            kind: "DEBOUNCE",
            payload: job.payload as Record<string, unknown>,
            attempts: 0,
            claimSeq: job.claimSeq,
          },
          base: appDb,
          deps: { makeModel: deps.makeModel, makeClient, checkpointer: memory },
        });
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "DONE" },
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: lateRow.id,
            base: appDb,
            deps,
          }),
        ).toBe("superseded");
        expect(
          await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: lateRow.id },
            select: { status: true, turnCovered: true },
          }),
        ).toEqual({ status: "PROCESSED", turnCovered: true });
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { mode: "production" },
        });
      }
    });

    // A burst holds A as text and B as a voice note already heard, in one turn input that names both.
    // A's own note, attached after the turn, is no burst member's words: the flush that saw A's text
    // alone leaves A's recovery open, and the recovery folds A's words in beside B's.
    test.each([
      ["other words", 9816, "pode ser às três da tarde"],
      ["the same words", 9817, WORDS],
    ] as const)(
      "a burst member's late note is not taken for another member's heard note, saying %s",
      async (_label, convId, OTHER) => {
        const a = convId + 100;
        const b = convId + 101;
        const contactInboxId = 81_000 + convId;
        const event = (
          event: string,
          id: number,
          text: string,
          audio: boolean,
        ) =>
          normalizeChatwootEvent({
            event,
            id,
            content: text,
            message_type: "incoming",
            private: false,
            created_at: SENT_AT,
            sender: { id: 77, name: "Cliente", type: "contact" },
            inbox: { id: INBOX, name: "Suporte" },
            attachments: audio
              ? [
                  {
                    id: 5000 + id,
                    file_type: "audio",
                    data_url: "https://chat.repro.example/audio.ogg",
                  },
                ]
              : [],
            conversation: {
              id: convId,
              inbox_id: INBOX,
              status: "pending",
              contact_inbox: { id: contactInboxId },
              meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
            },
          });
        // `null`: no attachment yet, `""`: the note attached and not transcribed.
        const row = (id: number, text: string, words: string | null) => ({
          id,
          content: text,
          message_type: 0,
          private: false,
          inbox_id: INBOX,
          created_at: SENT_AT,
          sender: { id: 77, name: "Cliente", type: "contact" },
          attachments:
            words === null
              ? []
              : [
                  {
                    id: 5000 + id,
                    file_type: "audio",
                    data_url: "https://chat.repro.example/audio.ogg",
                    meta: words === "" ? {} : { transcribed_text: words },
                  },
                ],
        });
        const c = {
          getConversation: async (conversationId: number) => ({
            id: conversationId,
            status: "pending",
            inbox_id: INBOX,
            last_activity_at: SENT_AT,
            timestamp: SENT_AT,
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          }),
          // The page the flush reads still shows A without its note.
          getMessages: async (_c: number, o?: { after?: number }) =>
            o?.after !== undefined
              ? { payload: [] }
              : {
                  payload: [
                    row(a, "oi", pageHasNote ? "" : null),
                    row(b, "", OTHER),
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
          listLabels: async () => [],
          listCustomAttributeDefinitions: async () => [],
          kanbanTaskForConversation: async () => null,
        } as unknown as ChatwootClient;
        const makeClient = async () => c;
        let pageHasNote = false;
        let heard: string | null = OTHER;
        const memory = new MemorySaver();
        const deps = {
          makeClient,
          makeModel: () => new FakeListChatModel({ responses: ["Entendi."] }),
          checkpointer: memory,
          sleep: async () => {},
          sttFetch: (async () =>
            heard === null
              ? new Response("down", { status: 503 })
              : new Response(JSON.stringify({ text: heard }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                })) as unknown as typeof fetch,
        };
        clearMediaAnnotations();
        for (const [id, text, audio] of [
          [a, "oi", false],
          [b, "", true],
        ] as const) {
          const n = event("message_created", id, text, audio);
          if (!n) throw new Error("the creation did not normalize");
          await recordAndProcessChatwootDelivery({
            tenantId,
            instanceId,
            deliveryId: `rdl-${process.pid}-${id}-created`,
            agentBotId: BOT,
            normalized: n,
            base: appDb,
            deps,
          });
        }
        // A's note, attached after the burst, cannot be read yet: its recovery owes it.
        heard = null;
        const updated = event("message_updated", a, "oi", true);
        if (!updated) throw new Error("the update did not normalize");
        await recordAndProcessChatwootDelivery({
          tenantId,
          instanceId,
          deliveryId: `rdl-${process.pid}-${a}-updated`,
          agentBotId: BOT,
          normalized: updated,
          base: appDb,
          deps,
        });
        const lateRow = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: { tenantId, deliveryId: `rdl-${process.pid}-${a}-updated` },
          select: { id: true, status: true },
        });
        expect(lateRow.status).toBe("DEAD");
        const job = await suDb.schedulerJob.findFirstOrThrow({
          where: {
            tenantId,
            kind: "DEBOUNCE",
            status: "PENDING",
            dedupeKey: { contains: String(convId) },
          },
          select: { id: true, claimSeq: true, payload: true },
        });
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "CLAIMED", runAt: new Date() },
        });
        await flushDebounceJob({
          job: {
            id: job.id,
            tenantId,
            kind: "DEBOUNCE",
            payload: job.payload as Record<string, unknown>,
            attempts: 0,
            claimSeq: job.claimSeq,
          },
          base: appDb,
          deps: { makeModel: deps.makeModel, makeClient, checkpointer: memory },
        });
        await suDb.schedulerJob.updateMany({
          where: { id: job.id, status: "CLAIMED" },
          data: { status: "DONE" },
        });
        // The flush read A's text and B's words, never A's note.
        expect(
          (
            await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
              where: { id: lateRow.id },
              select: { status: true },
            })
          ).status,
        ).toBe("DEAD");
        heard = WORDS;
        pageHasNote = true;
        clearMediaAnnotations();
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        });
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
        const state = await buildThreadStateGraph(memory).getState({
          configurable: {
            thread_id: contactInboxThreadId(
              tenantId,
              instanceId,
              contactInboxId,
            ),
          },
        });
        const texts = (
          (state.values as { messages?: BaseMessage[] } | undefined)
            ?.messages ?? []
        ).map((m) =>
          typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        );
        // Each note once: B's in the turn's input, A's in its own completion.
        const notes = texts.filter(
          (t) => t.includes(OTHER) || t.includes(WORDS),
        );
        expect(notes).toHaveLength(2);
        expect(notes.filter((t) => t.includes(WORDS))).toHaveLength(
          OTHER === WORDS ? 2 : 1,
        );
        // Each note read again on a later update is held by its id: B's by the turn's input, A's by
        // its completion. Nothing is armed, and nothing is written twice.
        for (const [id, words] of [
          [a, WORDS],
          [b, OTHER],
        ] as const) {
          heard = words;
          clearMediaAnnotations();
          const again = event(
            "message_updated",
            id,
            id === a ? "oi" : "",
            true,
          );
          if (!again) throw new Error("the update did not normalize");
          await recordAndProcessChatwootDelivery({
            tenantId,
            instanceId,
            deliveryId: `rdl-${process.pid}-${id}-updated-again`,
            agentBotId: BOT,
            normalized: again,
            base: appDb,
            deps,
          });
        }
        expect(
          await suDb.schedulerJob.count({
            where: { tenantId, kind: "INGEST_MESSAGE", status: "PENDING" },
          }),
        ).toBe(0);
      },
    );
  },
);
