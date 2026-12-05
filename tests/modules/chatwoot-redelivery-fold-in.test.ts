// A REDELIVERY THAT STANDS DOWN KEEPS WHAT ONLY IT CARRIES. A message whose reply is
// already decided (a claim, a dispensal by id or by range) runs no model and no tool when Chatwoot
// delivers it again, and whatever that delivery carries that the thread lacks (a voice note's words, a
// document read only now, the message itself when no turn ever read it) reaches the thread through
// continuous ingestion, once. Driven through the real receiver, debounce on and off.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId, getCheckpointer } from "@/graph/checkpointer";
import { armIngest, ingestDedupeKey } from "@/graph/ingest-job";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { retireCoveredDeliveries } from "@/modules/chatwoot/delivery-sweep";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { flushDebounceJob } from "@/modules/debounce/handler";
import {
  claimDueDebounceJobs,
  claimDueTrafficJobs,
} from "@/modules/scheduler/service";
import {
  getJobHandler,
  registerJobHandler,
  runClaimed,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { guardrailModel } from "../utils/scripted-models";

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

const INBOX = 98;
const OUR_BOT = 19;
const REPLY = "Certo!";
const GUARD_MODEL = "guard-sentinel";

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let deliverySeq = 0;
let stamp = Math.floor(Date.now() / 1000);
const realFetch = globalThis.fetch;
const contactInboxOf = (conv: number) => 98_000 + conv;

type Attachment = Record<string, unknown>;
const audio = (id: number, transcript?: string): Attachment => ({
  id: 50_000 + id,
  file_type: "audio",
  data_url: `https://chat.fold-in.example/${id}.ogg`,
  ...(transcript ? { transcribed_text: transcript } : {}),
});
const pin = (id: number, title: string): Attachment => ({
  id: 60_000 + id,
  file_type: "location",
  coordinates_lat: -23.55,
  coordinates_long: -46.63,
  fallback_title: title,
});
const pdf = (id: number): Attachment => ({
  id: 70_000 + id,
  file_type: "file",
  data_url: `https://chat.fold-in.example/${id}.pdf`,
});

describe.skipIf(!dbUp)(
  "a redelivery that stands down keeps what only it carries (issue #1929)",
  () => {
    const previousDebounce = getJobHandler("DEBOUNCE");
    beforeAll(async () => {
      // The flush with this file's model and Chatwoot double, put back in `afterAll`.
      registerJobHandler("DEBOUNCE", (job, base) =>
        flushDebounceJob({
          job,
          base,
          deps: {
            makeModel: makeModel as never,
            makeClient: async () => client,
            sleep: async () => {},
          },
        }),
      );
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof globalThis.fetch;
      const t = await suDb.tenant.create({
        data: { name: "FI", slug: `fi-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 36,
        baseUrl: "https://chat.fold-in.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          mode: "production",
          systemPrompt: "Você é prestativa.",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: { debounce: { enabled: false }, split: { enabled: false } },
        },
        select: { id: true },
      });
      agentId = agent.id;
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: OUR_BOT,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `fi-${process.pid}`,
          name: "bot",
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
      globalThis.fetch = realFetch;
      if (previousDebounce) registerJobHandler("DEBOUNCE", previousDebounce);
      else unregisterJobHandler("DEBOUNCE");
      if (!dbUp) return;
      const cp = await getCheckpointer();
      for (const conv of [
        9801, 9802, 9803, 9804, 9805, 9806, 9807, 9809, 9810, 9811, 9812, 9813,
        9814, 9815, 9816, 9817, 9818,
      ]) {
        await cp.deleteThread(
          contactInboxThreadId(tenantId, instanceId, contactInboxOf(conv)),
        );
      }
      for (const table of [
        "execution_logs",
        "vault_entries",
        "scheduler_jobs",
        "message_reply_claims",
        "reply_dispensals",
        "chatwoot_webhook_deliveries",
        "agent_threads",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
        "agents",
        "chatwoot_instances",
        "chatwoot_deployments",
      ]) {
        await suDb
          .$executeRawUnsafe(
            `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
          )
          .catch(() => {});
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    // `at` past the debounce window runs the flush too.
    async function drainJobs(at = new Date()): Promise<void> {
      for (let pass = 0; pass < 10; pass++) {
        const claimed = [
          ...(await claimDueTrafficJobs(50, appDb, at, tenantId)),
          ...(await claimDueDebounceJobs(50, appDb, at, tenantId)),
        ];
        if (claimed.length === 0) return;
        for (const job of claimed) await runClaimed(job, appDb);
      }
    }

    // The model's first round reacts to the customer's message, the next one replies.
    const counts = { rounds: 0 };
    // The input screening's verdict, when a case turns the guardrails on.
    const screening = { verdict: null as string | null };
    const makeModel = (cfg?: { model?: string }) => {
      if (cfg?.model === GUARD_MODEL)
        return guardrailModel(async () => ({
          content: screening.verdict ?? "{}",
        }));
      let n = 0;
      return {
        invoke: async () => new AIMessage(REPLY),
        bindTools: () => ({
          invoke: async () => {
            counts.rounds++;
            n++;
            if (n === 1) {
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "react_to_message",
                    args: { emoji: "👍" },
                    id: `call_react_${counts.rounds}`,
                  },
                ],
              });
            }
            return new AIMessage(REPLY);
          },
        }),
      } as unknown as BaseChatModel;
    };
    const sent: string[] = [];
    const reactions: number[] = [];
    const pages = new Map<number, number[]>();
    const client = {
      getMessages: async (conv: number) => ({
        payload: (pages.get(conv) ?? []).map((id) => ({
          id,
          content: `mensagem ${id}`,
          message_type: 0,
          private: false,
        })),
      }),
      getLatestIncomingMessage: async (conv: number) => ({
        id: Math.max(...(pages.get(conv) ?? [0])),
        isReaction: false,
      }),
      addMessageReaction: async (_c: number, messageId: number) => {
        reactions.push(messageId);
        return {};
      },
      sendMessage: async (_c: number, content: string) => {
        sent.push(content);
        return {};
      },
      downloadAttachment: async () => {
        throw new Error("no file is downloaded here");
      },
      toggleTyping: async () => ({}),
      markRead: async () => ({}),
      sendPrivateNote: async () => ({}),
      toggleStatus: async () => ({}),
    } as unknown as ChatwootClient;

    async function deliver(args: {
      conv: number;
      messageId: number;
      heldByPerson: boolean;
      content?: string;
      attachments?: Attachment[];
      event?: "message_created" | "message_updated";
      // What the eager vision pass read from the file on this delivery. Set on the message as that
      // pass sets it, since no vision provider is configured here.
      extracted?: string;
      // Files the eager pass could not read on this delivery.
      unread?: number;
      // The database the receiver runs on, when a case injects a failure.
      base?: PrismaClient;
      // Told the delivery's own row id.
      onRow?: (id: bigint) => void;
      // A payload that names no contact-inbox, so the conversation keys its own thread.
      noContactInbox?: boolean;
      // The row carries the conversation and message columns the receiver writes.
      realRow?: boolean;
      // Replays this ledger row instead of writing a new one.
      replayRow?: bigint;
    }): Promise<string | null> {
      stamp += 1;
      const page = pages.get(args.conv) ?? [];
      if (!page.includes(args.messageId)) page.push(args.messageId);
      pages.set(args.conv, page);
      const n = normalizeChatwootEvent({
        event: args.event ?? "message_created",
        id: args.messageId,
        private: false,
        content: args.content ?? "",
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        ...(args.attachments ? { attachments: args.attachments } : {}),
        conversation: {
          id: args.conv,
          inbox_id: INBOX,
          status: args.heldByPerson ? "open" : "pending",
          ...(args.noContactInbox
            ? {}
            : { contact_inbox: { id: contactInboxOf(args.conv) } }),
          meta: args.heldByPerson
            ? {
                assignee_type: "user",
                assignee: { id: 5, name: "Ana" },
                sender: { id: 77, name: "Cliente" },
              }
            : { assignee: null, sender: { id: 77, name: "Cliente" } },
          channel: "Channel::Api",
          last_activity_at: stamp,
          updated_at: stamp,
        },
      });
      if (!n) throw new Error("payload did not normalize");
      if (args.extracted && n.message) n.message.extractedText = args.extracted;
      if (args.unread && n.message) n.message.attachmentsUnread = args.unread;
      deliverySeq += 1;
      // A replay takes the row back from DEAD with what its stranded pass recorded, as the recovery does.
      const replayed =
        args.replayRow === undefined
          ? null
          : await suDb.chatwootWebhookDelivery.update({
              where: { id: args.replayRow },
              data: { status: "DEAD" },
              select: {
                id: true,
                owesMemoryOnly: true,
                settleScopedToThisDelivery: true,
              },
            });
      const delivery =
        replayed ??
        (await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `fi-${process.pid}-${deliverySeq}`,
            event: args.event ?? "message_created",
            status: "PENDING",
            // A real row names its conversation and message, which is what a turn's settlement finds.
            ...(args.realRow
              ? { conversationId: args.conv, inboundMessageId: args.messageId }
              : {}),
          },
          select: { id: true },
        }));
      const seen: { outcome: string | null } = { outcome: null };
      args.onRow?.(delivery.id);
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: delivery.id,
        agentBotId: OUR_BOT,
        normalized: n,
        base: args.base ?? appDb,
        ...(replayed
          ? {
              claimFrom: "DEAD" as const,
              owesMemoryOnly: replayed.owesMemoryOnly === true,
              settleScopedToThisDelivery:
                replayed.settleScopedToThisDelivery ?? undefined,
            }
          : {}),
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel: makeModel as never,
          makeClient: async () => client,
          sleep: async () => {},
        },
      });
      await drainJobs();
      return seen.outcome;
    }

    async function thread(conv: number): Promise<BaseMessage[]> {
      const cp = await getCheckpointer();
      const state = await cp.get({
        configurable: {
          thread_id: contactInboxThreadId(
            tenantId,
            instanceId,
            contactInboxOf(conv),
          ),
        },
      });
      return ((state?.channel_values as { messages?: BaseMessage[] })
        ?.messages ?? []) as BaseMessage[];
    }

    async function occurrences(conv: number, needle: string): Promise<number> {
      let total = 0;
      for (const m of await thread(conv)) {
        total += String(m.content).split(needle).length - 1;
      }
      return total;
    }

    async function setDebounce(enabled: boolean): Promise<void> {
      await suDb.agent.update({
        where: { id: agentId },
        data: {
          settings: { debounce: { enabled }, split: { enabled: false } },
        },
      });
    }

    const snapshot = () => ({
      rounds: counts.rounds,
      reactions: [...reactions],
      sent: [...sent],
    });

    test("a voice note with a pin, kept as a placeholder while a person held the conversation, gets its words from the redelivery after the hand-back", async () => {
      await deliver({
        conv: 9801,
        messageId: 11,
        heldByPerson: true,
        attachments: [audio(11), pin(11, "Ponto-A")],
      });
      expect(await occurrences(9801, "Ponto-A")).toBe(1);
      const before = snapshot();

      await deliver({
        conv: 9801,
        messageId: 11,
        heldByPerson: false,
        attachments: [audio(11, "transcricao-a"), pin(11, "Ponto-A")],
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9801, "transcricao-a")).toBe(1);
      expect(await occurrences(9801, "Ponto-A")).toBe(1);
    });

    test("a late transcription of a placeholder with a pin keeps the pin once, and a repeated update adds nothing", async () => {
      await deliver({
        conv: 9802,
        messageId: 21,
        heldByPerson: true,
        attachments: [audio(21), pin(21, "Ponto-B")],
      });
      const update = {
        conv: 9802,
        messageId: 21,
        heldByPerson: true,
        event: "message_updated" as const,
        attachments: [audio(21, "transcricao-b"), pin(21, "Ponto-B")],
      };
      await deliver(update);
      await deliver(update);
      expect(await occurrences(9802, "transcricao-b")).toBe(1);
      expect(await occurrences(9802, "Ponto-B")).toBe(1);
    });

    test("a document read only on the redelivery of an answered message reaches the thread, and nothing runs again", async () => {
      expect(
        await deliver({
          conv: 9803,
          messageId: 31,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(31)],
        }),
      ).toBe("posted");
      const before = snapshot();
      expect(await occurrences(9803, "conteudo-pdf-c")).toBe(0);

      // With debounce on, the redelivery must still not arm a flush that answers nothing and keeps
      // nothing.
      await setDebounce(true);
      try {
        await deliver({
          conv: 9803,
          messageId: 31,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(31)],
          extracted: "conteudo-pdf-c",
        });
      } finally {
        await setDebounce(false);
      }
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9803, "conteudo-pdf-c")).toBe(1);
      expect(await occurrences(9803, "segue o pdf")).toBe(1);
    });

    test("a message a dispensal range already covers runs no model, and its words are kept once", async () => {
      // An earlier message mirrors the conversation and is answered.
      expect(
        await deliver({
          conv: 9804,
          messageId: 40,
          heldByPerson: false,
          content: "primeira",
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9804 },
        select: { id: true },
      });
      await suDb.replyDispensal.create({
        data: {
          tenantId,
          conversationId: conv.id,
          fromMessageId: 40,
          toMessageId: 45,
        },
      });
      const before = snapshot();

      await deliver({
        conv: 9804,
        messageId: 41,
        heldByPerson: false,
        content: "tardia-d",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9804, "tardia-d")).toBe(1);
    });

    test("a pure duplicate of an answered message adds nothing to the thread", async () => {
      expect(
        await deliver({
          conv: 9805,
          messageId: 51,
          heldByPerson: false,
          content: "pergunta-e",
        }),
      ).toBe("posted");
      const before = snapshot();
      const size = (await thread(9805)).length;

      await deliver({
        conv: 9805,
        messageId: 51,
        heldByPerson: false,
        content: "pergunta-e",
      });
      expect(snapshot()).toEqual(before);
      expect((await thread(9805)).length).toBe(size);
      expect(await occurrences(9805, "pergunta-e")).toBe(1);
    });

    test("a voice note a turn read as a placeholder gets its words, and the pin the turn read is not written again", async () => {
      expect(
        await deliver({
          conv: 9806,
          messageId: 61,
          heldByPerson: false,
          attachments: [audio(61), pin(61, "Ponto-F")],
        }),
      ).toBe("posted");
      expect(await occurrences(9806, "Ponto-F")).toBe(1);
      const before = snapshot();

      await deliver({
        conv: 9806,
        messageId: 61,
        heldByPerson: false,
        attachments: [audio(61, "transcricao-f"), pin(61, "Ponto-F")],
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9806, "transcricao-f")).toBe(1);
      expect(await occurrences(9806, "Ponto-F")).toBe(1);
    });

    test("a redelivery of a message another reply claimed and the thread keeps out adds nothing", async () => {
      // The input screening keeps a stopped message out of the thread and still claims its reply,
      // and the compaction takes an answered input out of it: either way the thread does not name it.
      expect(
        await deliver({
          conv: 9807,
          messageId: 70,
          heldByPerson: false,
          content: "primeira",
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9807 },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 71,
          reason: "CLAIMED",
        },
      });
      const before = snapshot();

      await deliver({
        conv: 9807,
        messageId: 71,
        heldByPerson: false,
        content: "recusada-g",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9807, "recusada-g")).toBe(0);
    });

    test("files read only on later deliveries reach the thread one by one, and none is repeated", async () => {
      // The vision pass writes one labelled extraction per file, joined by a blank line.
      const files = [pdf(62), pdf(63), pdf(64)];
      expect(
        await deliver({
          conv: 9806,
          messageId: 62,
          heldByPerson: false,
          attachments: files,
          extracted: "pdf-um",
          unread: 2,
        }),
      ).toBe("posted");
      const before = snapshot();
      // A redelivery that reads nothing new adds nothing.
      await deliver({
        conv: 9806,
        messageId: 62,
        heldByPerson: false,
        attachments: files,
        extracted: "pdf-um",
        unread: 2,
      });
      expect(await occurrences(9806, "pdf-um")).toBe(1);
      // The second file is read while the third is still unread: it is kept all the same.
      await deliver({
        conv: 9806,
        messageId: 62,
        heldByPerson: false,
        attachments: files,
        extracted: "pdf-um\n\npdf-dois",
        unread: 1,
      });
      expect(await occurrences(9806, "pdf-dois")).toBe(1);
      const everything = {
        conv: 9806,
        messageId: 62,
        heldByPerson: false,
        attachments: files,
        extracted: "pdf-um\n\npdf-dois\n\npdf-tres",
      };
      await deliver(everything);
      await deliver(everything);
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9806, "pdf-um")).toBe(1);
      expect(await occurrences(9806, "pdf-dois")).toBe(1);
      expect(await occurrences(9806, "pdf-tres")).toBe(1);
    });

    test("a message a gate dispensed by id whose append never landed is kept whole on its redelivery", async () => {
      expect(
        await deliver({
          conv: 9810,
          messageId: 100,
          heldByPerson: false,
          content: "primeira",
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9810 },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 101,
          reason: "DISPENSED",
        },
      });
      const before = snapshot();

      await deliver({
        conv: 9810,
        messageId: 101,
        heldByPerson: false,
        content: "dispensada-j",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9810, "dispensada-j")).toBe(1);
    });

    test("a queued copy with a file is merged with a later copy that has the words", async () => {
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxOf(9808),
      );
      const arm = (
        text: string,
        pending: ("audio" | "files")[],
        blocks: Partial<Record<"audio" | "files", string>>,
      ) =>
        armIngest({
          tenantId,
          instanceId,
          conversationId: 9808,
          contactInboxId: contactInboxOf(9808),
          graphThreadId,
          messageId: 82,
          text,
          role: "customer",
          agentId,
          compactionEnabled: false,
          lateParts: { pending, blocks },
          base: appDb,
        });
      await arm(
        "<mensagem de áudio não audível>\n<documento>arquivo-k</documento>",
        ["audio"],
        { files: "<documento>arquivo-k</documento>" },
      );
      await arm(
        "<mensagem-de-audio>palavras-k</mensagem-de-audio>",
        ["files"],
        { audio: "<mensagem-de-audio>palavras-k</mensagem-de-audio>" },
      );
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: ingestDedupeKey(graphThreadId, 82),
        },
        select: { payloadSecret: true, payload: true },
      });
      const text = decryptJson<string>(row.payloadSecret ?? "");
      expect(text).toContain("palavras-k");
      expect(text).toContain("arquivo-k");
      expect((row.payload as Record<string, unknown>).latePending).toEqual([]);
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
    });

    // A conversation-keyed thread has no ingestion, so the only way to read a decided message into it
    // is a model run, whose tools act on a message nobody is to answer. It stands down instead, with
    // debounce on and off alike, and the message stays out of that thread.
    for (const [conv, debounce] of [
      [9809, false],
      [9812, true],
    ] as const) {
      test(`on a conversation with no contact-inbox thread, a message a dispensal range covers runs no model and no tool (debounce ${debounce ? "on" : "off"})`, async () => {
        expect(
          await deliver({
            conv,
            messageId: 90,
            heldByPerson: false,
            content: "primeira",
            noContactInbox: true,
          }),
        ).toBe("posted");
        const row = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: conv },
          select: { id: true },
        });
        await suDb.replyDispensal.create({
          data: {
            tenantId,
            conversationId: row.id,
            fromMessageId: 90,
            toMessageId: 95,
          },
        });
        const before = snapshot();
        let ledger = 0n;
        await setDebounce(debounce);
        try {
          await deliver({
            conv,
            messageId: 91,
            heldByPerson: false,
            content: `tardia-${conv}`,
            noContactInbox: true,
            realRow: true,
            onRow: (id) => {
              ledger = id;
            },
          });
        } finally {
          await setDebounce(false);
        }
        expect(snapshot()).toEqual(before);
        const cp = await getCheckpointer();
        const thread = `${tenantId}:${instanceId}:${conv}`;
        const state = await cp.get({ configurable: { thread_id: thread } });
        const fallback = ((
          state?.channel_values as { messages?: BaseMessage[] }
        )?.messages ?? []) as BaseMessage[];
        expect(
          fallback.filter((m) => String(m.content).includes(`tardia-${conv}`))
            .length,
        ).toBe(0);
        const settled = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: ledger },
          select: { status: true },
        });
        expect(settled.status).toBe("PROCESSED");
        await cp.deleteThread(thread);
      });
    }

    test("a placeholder armed after the words for the same message does not replace them in the queue", async () => {
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxOf(9808),
      );
      const arm = (text: string, pending: ("audio" | "files")[]) =>
        armIngest({
          tenantId,
          instanceId,
          conversationId: 9808,
          contactInboxId: contactInboxOf(9808),
          graphThreadId,
          messageId: 81,
          text,
          role: "customer",
          agentId,
          compactionEnabled: false,
          lateParts: {
            pending,
            blocks:
              pending.length === 0
                ? { audio: "<mensagem-de-audio>palavras-i</mensagem-de-audio>" }
                : {},
          },
          base: appDb,
        });
      await arm("<mensagem-de-audio>palavras-i</mensagem-de-audio>", []);
      await arm("<mensagem de áudio não audível>", ["audio"]);
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: ingestDedupeKey(graphThreadId, 81),
        },
        select: { payloadSecret: true },
      });
      expect(decryptJson<string>(row.payloadSecret ?? "")).toContain(
        "palavras-i",
      );
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
    });

    test("a redelivery whose append cannot be queued leaves its row for the sweep, owing memory only", async () => {
      expect(
        await deliver({
          conv: 9811,
          messageId: 110,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(110)],
        }),
      ).toBe("posted");
      const failing = appDb.$extends({
        query: {
          schedulerJob: {
            async $allOperations({ args, query }) {
              const shape = JSON.stringify(args, (_k, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (shape.includes("INGEST_MESSAGE"))
                throw new Error("injected: scheduler unavailable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      let row = 0n;
      await expect(
        deliver({
          conv: 9811,
          messageId: 110,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(110)],
          extracted: "conteudo-pdf-l",
          base: failing,
          onRow: (id) => {
            row = id;
          },
        }),
      ).rejects.toThrow();
      const after = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: row },
        select: { status: true, owesMemoryOnly: true },
      });
      expect(after.status).toBe("PROCESSING");
      expect(after.owesMemoryOnly).toBe(true);
    });

    async function setScreening(on: boolean, debounce = false): Promise<void> {
      const key = on
        ? await suDb.vaultEntry.create({
            data: {
              tenantId,
              name: `guard-${Date.now()}`,
              secret: encryptJson("sk-guard"),
            },
            select: { id: true },
          })
        : null;
      screening.verdict = on
        ? JSON.stringify({
            violated: true,
            categories: ["toxicity"],
            rationale: "screened",
          })
        : null;
      await suDb.agent.update({
        where: { id: agentId },
        data: {
          settings: {
            debounce: { enabled: debounce },
            split: { enabled: false },
            ...(key
              ? {
                  guardrails: {
                    enabled: true,
                    provider: "openai",
                    model: GUARD_MODEL,
                    credentialRef: `vault:${key.id}`,
                    input: {
                      enabled: true,
                      action: "silent",
                      checks: {
                        toxicity: true,
                        unsafeContent: false,
                        competitorMentions: false,
                      },
                    },
                    output: { enabled: false },
                  },
                }
              : {}),
          },
        },
      });
    }

    test("a message the input screening kept out stays out of the thread when it is delivered again", async () => {
      await setScreening(true);
      try {
        expect(
          await deliver({
            conv: 9813,
            messageId: 120,
            heldByPerson: false,
            content: "barrada-m",
          }),
        ).toBe("blocked");
        expect(await occurrences(9813, "barrada-m")).toBe(0);
        const before = snapshot();
        for (let i = 0; i < 2; i++) {
          await deliver({
            conv: 9813,
            messageId: 120,
            heldByPerson: false,
            content: "barrada-m",
          });
        }
        expect(snapshot()).toEqual(before);
        expect(await occurrences(9813, "barrada-m")).toBe(0);
      } finally {
        await setScreening(false);
      }
    });

    test("a burst the input screening kept out on the flush stays out of the thread when it is delivered again", async () => {
      await setScreening(true, true);
      try {
        await deliver({
          conv: 9814,
          messageId: 121,
          heldByPerson: false,
          content: "barrada-n",
        });
        await drainJobs(new Date(Date.now() + 10 * 60_000));
        expect(await occurrences(9814, "barrada-n")).toBe(0);
        const before = snapshot();
        await deliver({
          conv: 9814,
          messageId: 121,
          heldByPerson: false,
          content: "barrada-n",
        });
        await drainJobs(new Date(Date.now() + 10 * 60_000));
        expect(snapshot()).toEqual(before);
        expect(await occurrences(9814, "barrada-n")).toBe(0);
      } finally {
        await setScreening(false);
      }
    });

    test("a redelivery whose append cannot be queued stays open on its real row, and its replay keeps the document and settles only its own row", async () => {
      expect(
        await deliver({
          conv: 9815,
          messageId: 112,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(112)],
          realRow: true,
        }),
      ).toBe("posted");
      const failing = appDb.$extends({
        query: {
          schedulerJob: {
            async $allOperations({ args, query }) {
              const shape = JSON.stringify(args, (_k, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (shape.includes("INGEST_MESSAGE"))
                throw new Error("injected: scheduler unavailable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      // Another route's delivery of the same message, still being processed.
      const other = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `fi-${process.pid}-other-112`,
          event: "message_created",
          status: "PROCESSING",
          claimedAt: new Date(),
          routeObserved: false,
          conversationId: 9815,
          inboundMessageId: 112,
        },
        select: { id: true, claimedAt: true },
      });
      const redelivery = {
        conv: 9815,
        messageId: 112,
        heldByPerson: false,
        content: "segue o pdf",
        attachments: [pdf(112)],
        extracted: "conteudo-pdf-o",
        realRow: true,
      };
      let row = 0n;
      await expect(
        deliver({
          ...redelivery,
          base: failing,
          onRow: (id) => {
            row = id;
          },
        }),
      ).rejects.toThrow();
      const stranded = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: row },
        select: {
          status: true,
          owesMemoryOnly: true,
          settleScopedToThisDelivery: true,
        },
      });
      expect(stranded).toEqual({
        status: "PROCESSING",
        owesMemoryOnly: true,
        settleScopedToThisDelivery: true,
      });
      expect(await occurrences(9815, "conteudo-pdf-o")).toBe(0);
      const before = snapshot();

      await deliver({ ...redelivery, replayRow: row });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9815, "conteudo-pdf-o")).toBe(1);
      expect(await occurrences(9815, "segue o pdf")).toBe(1);
      const after = await suDb.chatwootWebhookDelivery.findMany({
        where: { id: { in: [row, other.id] } },
        select: { id: true, status: true, claimedAt: true },
      });
      expect(after.find((r) => r.id === row)?.status).toBe("PROCESSED");
      expect(after.find((r) => r.id === other.id)).toEqual({
        id: other.id,
        status: "PROCESSING",
        claimedAt: other.claimedAt,
      });
    });

    // A scheduler client whose INGEST_MESSAGE enqueue always fails, running `before` first.
    const failingIngest = (before?: () => Promise<void>) =>
      appDb.$extends({
        query: {
          schedulerJob: {
            async $allOperations({ args, query }) {
              const shape = JSON.stringify(args, (_k, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (shape.includes("INGEST_MESSAGE")) {
                await before?.();
                throw new Error("injected: scheduler unavailable");
              }
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;

    test("a redelivery row the winning turn closed before its enqueue failed is reopened, and a later settlement leaves it for the sweep", async () => {
      expect(
        await deliver({
          conv: 9816,
          messageId: 113,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(113)],
          realRow: true,
        }),
      ).toBe("posted");
      const redelivery = {
        conv: 9816,
        messageId: 113,
        heldByPerson: false,
        content: "segue o pdf",
        attachments: [pdf(113)],
        extracted: "conteudo-pdf-q",
        realRow: true,
      };
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9816 },
        select: { id: true },
      });
      const winnerSettles = () =>
        retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: 9816,
          conversationRowId: conv.id,
          messageIds: [113],
          covered: true,
          settlement: "answered",
          base: appDb,
        });
      let row = 0n;
      await expect(
        deliver({
          ...redelivery,
          base: failingIngest(async () => {
            await winnerSettles();
          }),
          onRow: (id) => {
            row = id;
          },
        }),
      ).rejects.toThrow();
      await winnerSettles();
      expect(
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row },
          select: {
            status: true,
            owesMemoryOnly: true,
            settleScopedToThisDelivery: true,
          },
        }),
      ).toEqual({
        status: "PROCESSING",
        owesMemoryOnly: true,
        settleScopedToThisDelivery: true,
      });
      await deliver({ ...redelivery, replayRow: row });
      expect(await occurrences(9816, "conteudo-pdf-q")).toBe(1);
    });

    test("the replay of a redelivery of a message another reply claimed and the thread keeps out adds nothing", async () => {
      expect(
        await deliver({
          conv: 9817,
          messageId: 114,
          heldByPerson: false,
          content: "primeira",
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9817 },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 115,
          reason: "CLAIMED",
        },
      });
      const redelivery = {
        conv: 9817,
        messageId: 115,
        heldByPerson: false,
        content: "recusada-r",
        realRow: true,
      };
      let row = 0n;
      await expect(
        deliver({
          ...redelivery,
          base: failingIngest(),
          onRow: (id) => {
            row = id;
          },
        }),
      ).rejects.toThrow();
      const before = snapshot();
      await deliver({ ...redelivery, replayRow: row });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9817, "recusada-r")).toBe(0);
    });

    test("a screening record that cannot be written fails the turn before anything decides the burst, and its retry keeps the text out", async () => {
      await setScreening(true);
      try {
        const failing = appDb.$extends({
          query: {
            agentThread: {
              async update({ args, query }) {
                if (
                  (args.data as { recentSyncedMessageIds?: unknown })
                    .recentSyncedMessageIds !== undefined
                )
                  throw new Error("injected: thread record unavailable");
                return query(args);
              },
            },
          },
        }) as unknown as PrismaClient;
        const first = await deliver({
          conv: 9818,
          messageId: 116,
          heldByPerson: false,
          content: "barrada-s",
          base: failing,
        }).catch(() => "threw");
        expect(first).not.toBe("blocked");
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: 9818 },
          select: { id: true },
        });
        expect(
          await suDb.messageReplyClaim.count({
            where: { tenantId, conversationId: conv.id, messageId: 116 },
          }),
        ).toBe(0);
        expect(
          await deliver({
            conv: 9818,
            messageId: 116,
            heldByPerson: false,
            content: "barrada-s",
          }),
        ).toBe("blocked");
        await deliver({
          conv: 9818,
          messageId: 116,
          heldByPerson: false,
          content: "barrada-s",
        });
        expect(await occurrences(9818, "barrada-s")).toBe(0);
      } finally {
        await setScreening(false);
      }
    });
  },
);
