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
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { recoverStrandedDelivery } from "@/modules/chatwoot/recover-delivery";
import { recordAndProcessChatwootDelivery } from "@/modules/chatwoot/webhook";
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
        where: { tenantId, kind: "DEBOUNCE", status: "PENDING" },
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

      // The recovery's next attempt closes on the turn's coverage, with nothing to append.
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: lateRow.id,
          base: appDb,
          deps,
        }),
      ).toBe("covered");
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
        where: { tenantId, kind: "DEBOUNCE", status: "PENDING" },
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
  },
);
