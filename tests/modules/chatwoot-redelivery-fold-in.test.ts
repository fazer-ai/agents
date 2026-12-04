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
import { flushDebounceJob } from "@/modules/debounce/handler";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { runClaimed } from "@/modules/scheduler/worker";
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
const GUARD_MODEL = "guard-fold-in";

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let deliverySeq = 0;
let guardRef = "";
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
// A named file of a multi-attachment message (email, API), with what vision wrote back on its meta.
const named = (
  id: number,
  name: string,
  fileType: "file" | "image",
  meta?: Record<string, string>,
): Attachment => ({
  id: 80_000 + id,
  file_type: fileType,
  data_url: `https://chat.fold-in.example/files/${name}`,
  ...(meta ? { meta } : {}),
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
      const guardKey = await suDb.vaultEntry.create({
        data: { tenantId, name: "guard-key", secret: encryptJson("sk-guard") },
        select: { id: true },
      });
      guardRef = `vault:${guardKey.id}`;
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
        9801, 9802, 9803, 9804, 9805, 9806, 9807, 9809, 9810, 9811, 9812, 9813,
        9814, 9815, 9816, 9817, 9818, 9819, 9820, 9821, 9822, 9823, 9824, 9825,
        9826, 9827,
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
        "vault_entries",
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
    const makeModel = (cfg?: { model?: string }) => {
      if (cfg?.model === GUARD_MODEL)
        return guardrailModel(async () => ({
          content: JSON.stringify({
            violated: true,
            categories: ["toxicity"],
            rationale: "screened",
          }),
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
    // What the Chatwoot page lists as a message's attachments, meta included, when a case sets it.
    const pageAttachments = new Map<number, Attachment[]>();
    const client = {
      getMessages: async (conv: number) => ({
        payload: (pages.get(conv) ?? []).map((id) => ({
          id,
          content: `mensagem ${id}`,
          message_type: 0,
          private: false,
          ...(pageAttachments.has(id)
            ? { attachments: pageAttachments.get(id) }
            : {}),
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
      // The image descriptions the eager vision pass read on this delivery.
      described?: string;
      // Leaves the queued jobs undrained, so a later delivery re-arms them.
      drain?: boolean;
      // The ledger row as the receiver writes it, naming the conversation and the message.
      realRow?: boolean;
      // Replays this row as the sweep's recovery does: claimed from DEAD, with the duty it recorded.
      replayOf?: bigint;
      // Images the mailbox kept in an email body, by their urls.
      bodyImages?: string[];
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
      if (args.described && n.message)
        n.message.imageDescription = args.described;
      if (args.unread && n.message) n.message.attachmentsUnread = args.unread;
      if (args.bodyImages && n.message)
        n.message.emailBodyImages = args.bodyImages;
      deliverySeq += 1;
      const recorded =
        args.replayOf === undefined
          ? null
          : await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
              where: { id: args.replayOf },
              select: {
                id: true,
                owesMemoryOnly: true,
                settleScopedToThisDelivery: true,
              },
            });
      const delivery =
        recorded ??
        (await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `fi-${process.pid}-${deliverySeq}`,
            event: args.event ?? "message_created",
            status: "PENDING",
            ...(args.realRow
              ? {
                  conversationId: args.conv,
                  inboundMessageId: args.messageId,
                  routeObserved: false,
                }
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
        ...(recorded
          ? {
              claimFrom: "DEAD" as const,
              owesMemoryOnly: recorded.owesMemoryOnly === true,
              settleScopedToThisDelivery:
                recorded.settleScopedToThisDelivery ?? undefined,
            }
          : {}),
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel,
          makeClient: async () => client,
          sleep: async () => {},
        },
      });
      if (args.drain !== false) await drainJobs();
      return seen.outcome;
    }

    // Runs the coalescing flush that is armed, ahead of its window, with this file's model and client.
    async function flush(): Promise<void> {
      const armed = await suDb.schedulerJob.findMany({
        where: { tenantId, kind: "DEBOUNCE", status: "PENDING" },
        select: { id: true, payload: true, claimSeq: true },
      });
      for (const row of armed) {
        await flushDebounceJob({
          job: {
            id: row.id,
            tenantId,
            kind: "DEBOUNCE",
            payload: row.payload as Record<string, unknown>,
            attempts: 0,
            claimSeq: row.claimSeq,
          },
          base: appDb,
          deps: {
            makeModel,
            makeClient: async () => client,
            sleep: async () => {},
          },
        });
        await suDb.schedulerJob.delete({ where: { id: row.id } });
      }
      await drainJobs();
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

    // An injected scheduler that refuses to queue an ingestion.
    const refusingIngest = () =>
      appDb.$extends({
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

    // The input screening stops every customer message in silence.
    async function screenInput(debounce: boolean): Promise<void> {
      await suDb.agent.update({
        where: { id: agentId },
        data: {
          settings: {
            debounce: { enabled: debounce },
            split: { enabled: false },
            guardrails: {
              enabled: true,
              provider: "openai",
              model: GUARD_MODEL,
              credentialRef: guardRef,
              input: {
                enabled: true,
                action: "silent",
                checks: {
                  toxicity: true,
                  unsafeContent: false,
                  competitorMentions: false,
                  promptAdherence: false,
                },
              },
              output: { enabled: false },
            },
          },
        },
      });
    }

    test("a message the input screening stopped in silence stays out of memory when it is delivered again", async () => {
      await screenInput(false);
      try {
        expect(
          await deliver({
            conv: 9812,
            messageId: 120,
            heldByPerson: false,
            content: "triada-m",
          }),
        ).toBe("blocked");
        expect(await occurrences(9812, "triada-m")).toBe(0);
        const before = snapshot();

        await deliver({
          conv: 9812,
          messageId: 120,
          heldByPerson: false,
          content: "triada-m",
        });
        expect(snapshot()).toEqual(before);
        expect(await occurrences(9812, "triada-m")).toBe(0);
      } finally {
        await setDebounce(false);
      }
    });

    test("a burst the screening stopped in the flush stays out of memory when one of its messages is delivered again", async () => {
      await screenInput(true);
      try {
        await deliver({
          conv: 9820,
          messageId: 200,
          heldByPerson: false,
          content: "triada-s",
        });
        const before = snapshot();
        await flush();
        expect(await occurrences(9820, "triada-s")).toBe(0);
        await deliver({
          conv: 9820,
          messageId: 200,
          heldByPerson: false,
          content: "triada-s",
        });
        expect(snapshot()).toEqual(before);
        expect(await occurrences(9820, "triada-s")).toBe(0);
      } finally {
        await setDebounce(false);
      }
    });

    test("a stood-down redelivery on a real ledger row stays open when its ingestion cannot be queued", async () => {
      expect(
        await deliver({
          conv: 9813,
          messageId: 130,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(130)],
        }),
      ).toBe("posted");
      let row = 0n;
      await expect(
        deliver({
          conv: 9813,
          messageId: 130,
          heldByPerson: false,
          content: "segue o pdf",
          attachments: [pdf(130)],
          extracted: "conteudo-pdf-n",
          base: refusingIngest(),
          realRow: true,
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
      expect(await occurrences(9813, "conteudo-pdf-n")).toBe(0);
    });

    test("the replay of a stood-down redelivery whose reply another turn claimed only completes, and settles only its own row", async () => {
      expect(
        await deliver({
          conv: 9814,
          messageId: 140,
          heldByPerson: false,
          content: "primeira",
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9814 },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 141,
          reason: "CLAIMED",
        },
      });
      // Another route's delivery of the same message, still in flight.
      const other = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `fi-${process.pid}-other-141`,
          event: "message_created",
          status: "PROCESSING",
          conversationId: 9814,
          inboundMessageId: 141,
          routeObserved: false,
        },
        select: { id: true },
      });
      const before = snapshot();
      let row = 0n;
      await expect(
        deliver({
          conv: 9814,
          messageId: 141,
          heldByPerson: false,
          content: "recusada-o",
          base: refusingIngest(),
          realRow: true,
          onRow: (id) => {
            row = id;
          },
        }),
      ).rejects.toThrow();
      // The sweep reports the stranded row and its recovery replays it.
      await suDb.chatwootWebhookDelivery.update({
        where: { id: row },
        data: { status: "DEAD" },
      });
      await deliver({
        conv: 9814,
        messageId: 141,
        heldByPerson: false,
        content: "recusada-o",
        replayOf: row,
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9814, "recusada-o")).toBe(0);
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { id: { in: [row, other.id] } },
        select: { id: true, status: true },
      });
      expect(rows.find((r) => r.id === row)?.status).toBe("PROCESSED");
      expect(rows.find((r) => r.id === other.id)?.status).toBe("PROCESSING");
    });

    test("with debounce on and no contact-inbox, a message a dispensal range covers runs no model and no tool", async () => {
      expect(
        await deliver({
          conv: 9815,
          messageId: 150,
          heldByPerson: false,
          content: "primeira",
          noContactInbox: true,
        }),
      ).toBe("posted");
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 9815 },
        select: { id: true },
      });
      await suDb.replyDispensal.create({
        data: {
          tenantId,
          conversationId: conv.id,
          fromMessageId: 150,
          toMessageId: 155,
        },
      });
      const before = snapshot();
      await setDebounce(true);
      try {
        await deliver({
          conv: 9815,
          messageId: 151,
          heldByPerson: false,
          content: "tardia-p",
          noContactInbox: true,
        });
        await flush();
      } finally {
        await setDebounce(false);
      }
      expect(snapshot()).toEqual(before);
      const cp = await getCheckpointer();
      await cp.deleteThread(`${tenantId}:${instanceId}:9815`);
    });

    test("a queued copy with two files is not trimmed by a later copy that read only one of them", async () => {
      const both = [
        named(1, "a-160.pdf", "file", { extracted_text: "arquivo-a" }),
        named(2, "b-160.pdf", "file", { extracted_text: "arquivo-b" }),
      ];
      const onlyA = [
        named(1, "a-160.pdf", "file", { extracted_text: "arquivo-a" }),
        named(2, "b-160.pdf", "file"),
      ];
      await deliver({
        conv: 9816,
        messageId: 160,
        heldByPerson: true,
        content: "dois anexos",
        attachments: both,
        extracted: "[a-160.pdf] arquivo-a\n\n[b-160.pdf] arquivo-b",
        drain: false,
      });
      await deliver({
        conv: 9816,
        messageId: 160,
        heldByPerson: true,
        content: "dois anexos",
        attachments: onlyA,
        extracted: "[a-160.pdf] arquivo-a",
        unread: 1,
        drain: false,
      });
      await drainJobs();
      expect(await occurrences(9816, "arquivo-a")).toBe(1);
      expect(await occurrences(9816, "arquivo-b")).toBe(1);
    });

    test("a file still unread when the flush re-read the conversation after a restart is kept when a redelivery reads it", async () => {
      // The page carries what vision wrote back on each file's meta, and this process remembers
      // nothing of an earlier read.
      pageAttachments.set(170, [
        named(3, "a-170.pdf", "file", { extracted_text: "texto-a-170" }),
        named(4, "b-170.pdf", "file"),
      ]);
      await setDebounce(true);
      try {
        await deliver({
          conv: 9817,
          messageId: 170,
          heldByPerson: false,
          content: "dois anexos",
          attachments: [
            named(3, "a-170.pdf", "file", { extracted_text: "texto-a-170" }),
            named(4, "b-170.pdf", "file"),
          ],
        });
        const sentBefore = sent.length;
        await flush();
        expect(sent.length).toBe(sentBefore + 1);
        expect(await occurrences(9817, "texto-a-170")).toBe(1);
        const before = snapshot();

        await deliver({
          conv: 9817,
          messageId: 170,
          heldByPerson: false,
          content: "dois anexos",
          attachments: [
            named(3, "a-170.pdf", "file", { extracted_text: "texto-a-170" }),
            named(4, "b-170.pdf", "file", { extracted_text: "texto-b-170" }),
          ],
          extracted: "[a-170.pdf] texto-a-170\n\n[b-170.pdf] texto-b-170",
        });
        expect(snapshot()).toEqual(before);
      } finally {
        await setDebounce(false);
      }
      expect(await occurrences(9817, "texto-a-170")).toBe(1);
      expect(await occurrences(9817, "texto-b-170")).toBe(1);
    });

    test("a paragraph two documents share is kept in the second one", async () => {
      const aOnly = [
        named(5, "a-180.pdf", "file", {
          extracted_text: "texto-a-180\n\nparagrafo-comum",
        }),
        named(6, "b-180.pdf", "file"),
      ];
      const both = [
        aOnly[0] as Attachment,
        named(6, "b-180.pdf", "file", {
          extracted_text: "texto-b-180\n\nparagrafo-comum",
        }),
      ];
      expect(
        await deliver({
          conv: 9818,
          messageId: 180,
          heldByPerson: false,
          content: "dois contratos",
          attachments: aOnly,
          extracted: "[a-180.pdf] texto-a-180\n\nparagrafo-comum",
          unread: 1,
        }),
      ).toBe("posted");
      const before = snapshot();
      await deliver({
        conv: 9818,
        messageId: 180,
        heldByPerson: false,
        content: "dois contratos",
        attachments: both,
        extracted:
          "[a-180.pdf] texto-a-180\n\nparagrafo-comum\n\n[b-180.pdf] texto-b-180\n\nparagrafo-comum",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9818, "texto-a-180")).toBe(1);
      expect(await occurrences(9818, "texto-b-180")).toBe(1);
      expect(await occurrences(9818, "paragrafo-comum")).toBe(2);
    });

    test("an image already held is not written again when a later delivery describes it differently", async () => {
      const first = [
        named(7, "x-190.jpg", "image", { image_description: "gato-preto" }),
        named(8, "y-190.jpg", "image"),
      ];
      const later = [
        named(7, "x-190.jpg", "image", { image_description: "gato-escuro" }),
        named(8, "y-190.jpg", "image", { image_description: "cachorro-q" }),
      ];
      expect(
        await deliver({
          conv: 9819,
          messageId: 190,
          heldByPerson: false,
          content: "duas fotos",
          attachments: first,
          described: "[x-190.jpg] gato-preto",
          unread: 1,
        }),
      ).toBe("posted");
      const before = snapshot();
      await deliver({
        conv: 9819,
        messageId: 190,
        heldByPerson: false,
        content: "duas fotos",
        attachments: later,
        described: "[x-190.jpg] gato-escuro\n\n[y-190.jpg] cachorro-q",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9819, "gato-preto")).toBe(1);
      expect(await occurrences(9819, "gato-escuro")).toBe(0);
      expect(await occurrences(9819, "cachorro-q")).toBe(1);
    });

    test("a screened message stays out of memory when it is delivered again while a person holds the conversation", async () => {
      await screenInput(false);
      try {
        expect(
          await deliver({
            conv: 9821,
            messageId: 210,
            heldByPerson: false,
            content: "triada-h",
          }),
        ).toBe("blocked");
        await deliver({
          conv: 9821,
          messageId: 210,
          heldByPerson: true,
          content: "triada-h",
        });
        await deliver({
          conv: 9821,
          messageId: 210,
          heldByPerson: true,
          content: "triada-h",
          event: "message_updated",
        });
        expect(await occurrences(9821, "triada-h")).toBe(0);
      } finally {
        await setDebounce(false);
      }
    });

    test("the replay of a screened message whose claim cannot be read stays open, and keeps nothing", async () => {
      await screenInput(false);
      try {
        expect(
          await deliver({
            conv: 9822,
            messageId: 220,
            heldByPerson: false,
            content: "triada-r",
          }),
        ).toBe("blocked");
      } finally {
        await setDebounce(false);
      }
      const owed = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `fi-${process.pid}-owed-220`,
          event: "message_created",
          status: "DEAD",
          conversationId: 9822,
          inboundMessageId: 220,
          routeObserved: false,
          owesMemoryOnly: true,
          settleScopedToThisDelivery: true,
        },
        select: { id: true },
      });
      const blindPeek = appDb.$extends({
        query: {
          async $queryRaw({ args, query }) {
            const shape = JSON.stringify(args, (_k, v) =>
              typeof v === "bigint" ? String(v) : v,
            );
            if (shape.includes("screened") && shape.includes("ranged"))
              throw new Error("injected: claim lookup unavailable");
            return query(args);
          },
        },
      }) as unknown as PrismaClient;
      await expect(
        deliver({
          conv: 9822,
          messageId: 220,
          heldByPerson: false,
          content: "triada-r",
          replayOf: owed.id,
          base: blindPeek,
        }),
      ).rejects.toThrow();
      const after = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: owed.id },
        select: { status: true },
      });
      expect(after.status).not.toBe("PROCESSED");
      expect(await occurrences(9822, "triada-r")).toBe(0);
    });

    test("a queued copy that read one file is not made to lack it by a later copy that read none", async () => {
      const onlyA = [
        named(9, "a-230.pdf", "file", { extracted_text: "arquivo-a-230" }),
        named(10, "b-230.pdf", "file"),
      ];
      const none = [
        named(9, "a-230.pdf", "file"),
        named(10, "b-230.pdf", "file"),
      ];
      const both = [
        onlyA[0] as Attachment,
        named(10, "b-230.pdf", "file", { extracted_text: "arquivo-b-230" }),
      ];
      await deliver({
        conv: 9823,
        messageId: 230,
        heldByPerson: true,
        content: "dois anexos",
        attachments: onlyA,
        extracted: "[a-230.pdf] arquivo-a-230",
        unread: 1,
        drain: false,
      });
      await deliver({
        conv: 9823,
        messageId: 230,
        heldByPerson: true,
        content: "dois anexos",
        attachments: none,
        unread: 2,
        drain: false,
      });
      await drainJobs();
      expect(await occurrences(9823, "arquivo-a-230")).toBe(1);
      await deliver({
        conv: 9823,
        messageId: 230,
        heldByPerson: true,
        content: "dois anexos",
        attachments: both,
        extracted: "[a-230.pdf] arquivo-a-230\n\n[b-230.pdf] arquivo-b-230",
      });
      expect(await occurrences(9823, "arquivo-a-230")).toBe(1);
      expect(await occurrences(9823, "arquivo-b-230")).toBe(1);
    });

    test("a thread that holds a file under the one files part does not get it again when its files come one by one", async () => {
      // Read with no reading per attachment, as before files were held one by one.
      expect(
        await deliver({
          conv: 9824,
          messageId: 240,
          heldByPerson: false,
          content: "dois anexos",
          attachments: [
            named(11, "a-240.pdf", "file"),
            named(12, "b-240.pdf", "file"),
          ],
          extracted: "[a-240.pdf] arquivo-a-240",
          unread: 1,
        }),
      ).toBe("posted");
      expect(await occurrences(9824, "arquivo-a-240")).toBe(1);
      const before = snapshot();
      await deliver({
        conv: 9824,
        messageId: 240,
        heldByPerson: false,
        content: "dois anexos",
        attachments: [
          named(11, "a-240.pdf", "file", { extracted_text: "arquivo-a-240" }),
          named(12, "b-240.pdf", "file", { extracted_text: "arquivo-b-240" }),
        ],
        extracted: "[a-240.pdf] arquivo-a-240\n\n[b-240.pdf] arquivo-b-240",
      });
      expect(snapshot()).toEqual(before);
      expect(await occurrences(9824, "arquivo-a-240")).toBe(1);
      expect(await occurrences(9824, "arquivo-b-240")).toBe(1);
    });

    test("a screened message stays out of memory when it is delivered again outside business hours", async () => {
      await screenInput(false);
      try {
        expect(
          await deliver({
            conv: 9825,
            messageId: 250,
            heldByPerson: false,
            content: "triada-f",
          }),
        ).toBe("blocked");
      } finally {
        await setDebounce(false);
      }
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const hours = await suDb.businessHours.create({
        data: {
          tenantId,
          name: "Fechado",
          timezone: "America/Sao_Paulo",
          windows: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
            day: d,
            start: "00:00",
            end: "23:59",
          })),
          exceptions: [
            { date: day(-1), dateEnd: day(2), label: "Recesso", ranges: [] },
          ],
        },
        select: { id: true },
      });
      await suDb.agent.update({
        where: { id: agentId },
        data: { businessHoursId: hours.id },
      });
      try {
        const before = snapshot();
        await deliver({
          conv: 9825,
          messageId: 250,
          heldByPerson: false,
          content: "triada-f",
        });
        expect(snapshot()).toEqual(before);
        expect(await occurrences(9825, "triada-f")).toBe(0);
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { businessHoursId: null },
        });
        await suDb.businessHours.delete({ where: { id: hours.id } });
      }
    });

    test("an email whose queued copy read one body image still waits for the other after a poorer copy merges in", async () => {
      const body = [
        "https://chat.fold-in.example/rails/x-260.png",
        "https://chat.fold-in.example/rails/y-260.png",
      ];
      await deliver({
        conv: 9826,
        messageId: 260,
        heldByPerson: true,
        content: "segue o e-mail",
        bodyImages: body,
        described: "[x-260.png] foto-a-260",
        unread: 1,
        drain: false,
      });
      await deliver({
        conv: 9826,
        messageId: 260,
        heldByPerson: true,
        content: "segue o e-mail",
        bodyImages: body,
        unread: 2,
        drain: false,
      });
      await drainJobs();
      expect(await occurrences(9826, "foto-a-260")).toBe(1);
      await deliver({
        conv: 9826,
        messageId: 260,
        heldByPerson: true,
        content: "segue o e-mail",
        bodyImages: body,
        described: "[x-260.png] foto-a-260\n\n[y-260.png] foto-b-260",
      });
      expect(await occurrences(9826, "foto-a-260")).toBe(1);
      expect(await occurrences(9826, "foto-b-260")).toBe(1);
    });

    test("a file whose text the caption already says is still written when its files start coming one by one", async () => {
      expect(
        await deliver({
          conv: 9827,
          messageId: 270,
          heldByPerson: false,
          content: "segue a nota 4471",
          attachments: [
            named(13, "a-270.pdf", "file"),
            named(14, "b-270.pdf", "file"),
          ],
          extracted: "[a-270.pdf] arquivo-a-270",
          unread: 1,
        }),
      ).toBe("posted");
      expect(await occurrences(9827, "4471")).toBe(1);
      await deliver({
        conv: 9827,
        messageId: 270,
        heldByPerson: false,
        content: "segue a nota 4471",
        attachments: [
          named(13, "a-270.pdf", "file", { extracted_text: "arquivo-a-270" }),
          named(14, "b-270.pdf", "file", { extracted_text: "4471" }),
        ],
        extracted: "[a-270.pdf] arquivo-a-270\n\n[b-270.pdf] 4471",
      });
      expect(await occurrences(9827, "arquivo-a-270")).toBe(1);
      expect(await occurrences(9827, "4471")).toBe(2);
    });
  },
);
