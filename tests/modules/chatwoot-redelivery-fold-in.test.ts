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
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { runClaimed } from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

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
    beforeAll(async () => {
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
      if (!dbUp) return;
      const cp = await getCheckpointer();
      for (const conv of [
        9801, 9802, 9803, 9804, 9805, 9806, 9807, 9809, 9810,
      ]) {
        await cp.deleteThread(
          contactInboxThreadId(tenantId, instanceId, contactInboxOf(conv)),
        );
      }
      for (const table of [
        "execution_logs",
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

    async function drainJobs(): Promise<void> {
      for (let pass = 0; pass < 10; pass++) {
        const claimed = await claimDueTrafficJobs(
          50,
          appDb,
          new Date(),
          tenantId,
        );
        if (claimed.length === 0) return;
        for (const job of claimed) await runClaimed(job, appDb);
      }
    }

    // The model's first round reacts to the customer's message, the next one replies.
    const counts = { rounds: 0 };
    const makeModel = () => {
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
      const delivery = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `fi-${process.pid}-${deliverySeq}`,
          event: args.event ?? "message_created",
          status: "PENDING",
        },
        select: { id: true },
      });
      const seen: { outcome: string | null } = { outcome: null };
      args.onRow?.(delivery.id);
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: delivery.id,
        agentBotId: OUR_BOT,
        normalized: n,
        base: args.base ?? appDb,
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel,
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

    test("on a conversation with no contact-inbox thread, a message a dispensal range covers is still read into that thread", async () => {
      expect(
        await deliver({
          conv: 9809,
          messageId: 90,
          heldByPerson: false,
          content: "primeira",
          noContactInbox: true,
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9809 },
        select: { id: true },
      });
      await suDb.replyDispensal.create({
        data: {
          tenantId,
          conversationId: conv.id,
          fromMessageId: 90,
          toMessageId: 95,
        },
      });
      await deliver({
        conv: 9809,
        messageId: 91,
        heldByPerson: false,
        content: "tardia-h",
        noContactInbox: true,
      });
      const cp = await getCheckpointer();
      const state = await cp.get({
        configurable: { thread_id: `${tenantId}:${instanceId}:9809` },
      });
      const fallback = ((state?.channel_values as { messages?: BaseMessage[] })
        ?.messages ?? []) as BaseMessage[];
      expect(
        fallback.filter((m) => String(m.content).includes("tardia-h")).length,
      ).toBe(1);
      await cp.deleteThread(`${tenantId}:${instanceId}:9809`);
    });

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

    test("a placeholder armed while the copy with the words is claimed does not replace them", async () => {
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
          messageId: 83,
          text,
          role: "customer",
          agentId,
          compactionEnabled: false,
          lateParts: {
            pending,
            blocks:
              pending.length === 0
                ? { audio: "<mensagem-de-audio>palavras-m</mensagem-de-audio>" }
                : {},
          },
          base: appDb,
        });
      const where = {
        tenantId,
        kind: "INGEST_MESSAGE" as const,
        dedupeKey: ingestDedupeKey(graphThreadId, 83),
      };
      await arm("<mensagem-de-audio>palavras-m</mensagem-de-audio>", []);
      await suDb.schedulerJob.updateMany({
        where,
        data: { status: "CLAIMED", claimedAt: new Date() },
      });
      await arm("<mensagem de áudio não audível>", ["audio"]);
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where,
        select: { payloadSecret: true },
      });
      expect(decryptJson<string>(row.payloadSecret ?? "")).toContain(
        "palavras-m",
      );
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
    });

    test("a copy that read one of two files does not replace a waiting copy that read both", async () => {
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxOf(9808),
      );
      const both =
        "<documento>arquivo-n1</documento>\n<documento>arquivo-n2</documento>";
      const one = "<documento>arquivo-n1</documento>";
      const arm = (
        text: string,
        pending: ("audio" | "files")[],
        files: string,
      ) =>
        armIngest({
          tenantId,
          instanceId,
          conversationId: 9808,
          contactInboxId: contactInboxOf(9808),
          graphThreadId,
          messageId: 84,
          text,
          role: "human_agent",
          agentId,
          compactionEnabled: false,
          lateParts: { pending, blocks: { files } },
          base: appDb,
        });
      await arm(
        `<atendente enviou um arquivo do tipo 'file'>\n${both}`,
        [],
        both,
      );
      await arm(
        `<atendente enviou um arquivo do tipo 'file'>\n${one}`,
        ["files"],
        one,
      );
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: ingestDedupeKey(graphThreadId, 84),
        },
        select: { payloadSecret: true, payload: true },
      });
      const text = decryptJson<string>(row.payloadSecret ?? "");
      expect(text).toContain("arquivo-n2");
      expect(text.match(/arquivo-n1/g)).toHaveLength(1);
      expect((row.payload as Record<string, unknown>).latePending).toEqual([]);
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
    });

    test("two copies that each read some of three files keep every file either read, and stay open for the third", async () => {
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxOf(9808),
      );
      const arm = (files: string) =>
        armIngest({
          tenantId,
          instanceId,
          conversationId: 9808,
          contactInboxId: contactInboxOf(9808),
          graphThreadId,
          messageId: 85,
          text: `<atendente enviou um arquivo do tipo 'file'>\n${files}`,
          role: "human_agent",
          agentId,
          compactionEnabled: false,
          lateParts: { pending: ["files"], blocks: { files } },
          base: appDb,
        });
      await arm(
        "<documento>[a.pdf] arquivo-p1\n\n[b.pdf] arquivo-p2</documento>",
      );
      await arm("<documento>[a.pdf] arquivo-p1</documento>");
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: ingestDedupeKey(graphThreadId, 85),
        },
        select: { payloadSecret: true, payload: true },
      });
      const text = decryptJson<string>(row.payloadSecret ?? "");
      expect(text).toContain("arquivo-p2");
      expect(text.match(/arquivo-p1/g)).toHaveLength(1);
      expect((row.payload as Record<string, unknown>).latePending).toEqual([
        "files",
      ]);
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
    });

    test("two copies that read two different quotes keep both whole, a line they share included", async () => {
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxOf(9808),
      );
      const arm = (files: string) =>
        armIngest({
          tenantId,
          instanceId,
          conversationId: 9808,
          contactInboxId: contactInboxOf(9808),
          graphThreadId,
          messageId: 86,
          text: `<atendente enviou um arquivo do tipo 'file'>\n${files}`,
          role: "human_agent",
          agentId,
          compactionEnabled: false,
          lateParts: { pending: ["files"], blocks: { files } },
          base: appDb,
        });
      await arm(
        "<documento>[q1.pdf] Orcamento-q1\n\nTotal: 348 unidades</documento>",
      );
      await arm(
        "<documento>[q2.pdf] Orcamento-q2\n\nTotal: 348 unidades</documento>",
      );
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: ingestDedupeKey(graphThreadId, 86),
        },
        select: { payloadSecret: true },
      });
      const text = decryptJson<string>(row.payloadSecret ?? "");
      expect(text).toContain("Orcamento-q1");
      expect(text).toContain("Orcamento-q2");
      expect(text.match(/Total: 348 unidades/g)).toHaveLength(2);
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
  },
);
