import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { buildThreadStateGraph } from "@/graph/thread-state";
import {
  clearMediaAnnotations,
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
  "a late voice note, the debounce flush and the re-engage",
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
  },
);
