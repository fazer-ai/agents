// A DELIVERY THE DIRECT REPLY ALSO ANSWERED IS SETTLED WITH IT. A turn that folded its
// message into the thread and then failed leaves that delivery open for the recovery. The next
// message's reply reads the older one, and its claim covers it. The older delivery is settled when
// that turn is over, whatever it ended as, so the recovery does not replay a message already answered.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { conversationStamp, messageIdsStamp } from "@/graph/markers";
import { buildThreadStateGraph } from "@/graph/thread-state";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import {
  HandoffThenReplyModel,
  HandoffThenThrowModel,
} from "../utils/scripted-models";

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

const INBOX = 96;
const OUR_BOT = 9;
const REPLY = "Claro, vamos agendar.";
const CLOSING = "Vou te encaminhar para o time.";

let tenantId = 0n;
let instanceId = 0n;
let deliverySeq = 0;
const realFetch = globalThis.fetch;

describe.skipIf(!dbUp)(
  "a delivery the direct reply also answered (issue #1902)",
  () => {
    beforeAll(async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof globalThis.fetch;
      const t = await suDb.tenant.create({
        data: { name: "AA", slug: `aa-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 34,
        baseUrl: "https://chat.also-answered.example",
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
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: OUR_BOT,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `aa-${process.pid}`,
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
      for (const table of [
        "execution_logs",
        "scheduler_jobs",
        "message_reply_claims",
        "chatwoot_webhook_deliveries",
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

    test.each([
      ["a reply", 9601, "reply", "PROCESSING", "posted"],
      // NOTE: The closing line went out, and the turn then read the conversation as the team's. The
      // row was already reported lost, so its correction says it was answered.
      [
        "a transfer the turn then reads as taken over",
        9602,
        "transfer",
        "DEAD",
        "taken-over",
      ],
      // NOTE: The closing line went out on the failure path, and the turn then threw.
      [
        "a transfer whose next model call throws",
        9603,
        "transfer-throws",
        "PROCESSING",
        "error",
      ],
      // NOTE: The claim was won and the send then failed: nothing reached the customer, so the
      // correction says the message was consumed, not answered.
      ["a reply whose send fails", 9604, "reply-unsent", "DEAD", "error"],
    ] as const)(
      "the older message's open delivery is settled once %s claimed it",
      async (_label, convId, model, strandedStatus, expected) => {
        const contactInboxId = 96_000 + convId;
        const checkpointer = new MemorySaver();
        // NOTE: Message 1's turn folded it in and then failed: its words are in the thread, its
        // delivery is still PROCESSING, and nothing claimed it.
        await buildThreadStateGraph(checkpointer).updateState(
          {
            configurable: {
              thread_id: contactInboxThreadId(
                tenantId,
                instanceId,
                contactInboxId,
              ),
            },
          },
          {
            messages: [
              new HumanMessage({
                id: "turn:1",
                content: "oi",
                additional_kwargs: {
                  ...conversationStamp(convId),
                  ...messageIdsStamp([1]),
                },
              }),
            ],
          },
        );
        const stranded = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `aa-${process.pid}-stranded-${convId}`,
            event: "message_created",
            status: strandedStatus,
            claimedAt: new Date(),
            conversationId: convId,
            inboundMessageId: 1,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          },
          select: { id: true },
        });

        const sent: string[] = [];
        const client = {
          getMessages: async () => ({
            payload: [
              { id: 1, content: "oi", message_type: 0, private: false },
              {
                id: 2,
                content: "queria agendar",
                message_type: 0,
                private: false,
              },
            ],
          }),
          sendMessage: async (_c: number, content: string) => {
            if (model === "reply-unsent") throw new Error("send failed");
            sent.push(content);
            return {};
          },
          toggleTyping: async () => ({}),
          markRead: async () => ({}),
          sendPrivateNote: async () => ({}),
          toggleStatus: async () => {
            await suDb.conversation.updateMany({
              where: { tenantId, chatwootConversationId: convId },
              data: { status: "open", assigneeType: "User", assigneeId: 41 },
            });
            return {};
          },
        } as unknown as ChatwootClient;

        const n = normalizeChatwootEvent({
          event: "message_created",
          id: 2,
          private: false,
          content: "queria agendar",
          message_type: "incoming",
          sender: { id: 77, name: "Cliente", type: null },
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: contactInboxId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
            channel: "Channel::Api",
            last_activity_at: Math.floor(Date.now() / 1000),
            updated_at: Math.floor(Date.now() / 1000),
          },
        });
        if (!n) throw new Error("payload did not normalize");
        deliverySeq += 1;
        const delivery = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `aa-${process.pid}-${deliverySeq}`,
            event: "message_created",
            status: "PENDING",
          },
          select: { id: true },
        });
        const seen: { outcome: string | null } = { outcome: null };
        await processChatwootDelivery({
          tenantId,
          instanceId,
          deliveryRowId: delivery.id,
          agentBotId: OUR_BOT,
          normalized: n,
          base: appDb,
          onDirectTurn: (r) => {
            seen.outcome = r.kind === "outcome" ? r.outcome : "error";
          },
          deps: {
            makeModel: () =>
              model === "reply" || model === "reply-unsent"
                ? new FakeListChatModel({ responses: [REPLY] })
                : model === "transfer"
                  ? (new HandoffThenReplyModel(
                      "Vou te encaminhar!",
                      CLOSING,
                    ) as unknown as BaseChatModel)
                  : (new HandoffThenThrowModel(
                      CLOSING,
                    ) as unknown as BaseChatModel),
            makeClient: async () => client,
            checkpointer,
          },
        });

        expect(seen.outcome).toBe(expected);
        expect(sent).toEqual(
          model === "reply"
            ? [REPLY]
            : model === "reply-unsent"
              ? []
              : [CLOSING],
        );
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: convId },
          select: { id: true },
        });
        expect(
          (
            await suDb.messageReplyClaim.findMany({
              where: { conversationId: conv.id },
              select: { messageId: true },
              orderBy: { messageId: "asc" },
            })
          ).map((r) => r.messageId),
        ).toEqual([1, 2]);
        const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: stranded.id },
          select: { status: true },
        });
        expect(row.status).toBe("PROCESSED");
        const corrections = await flowLogRows(suDb, {
          where: { tenantId, conversationId: conv.id, stage: "delivery" },
          select: { detail: true },
          orderBy: { id: "asc" },
        });
        expect(
          corrections
            .map(
              (c) => c.detail as { outcome?: string; conversationId?: number },
            )
            .filter((d) => d.conversationId === convId)
            .map((d) => d.outcome),
        ).toEqual(
          strandedStatus === "DEAD"
            ? [model === "reply-unsent" ? "consumed_late" : "answered_late"]
            : [],
        );
      },
    );

    // A duplicate of a message another turn's reply already claimed stands down before its model, while
    // that turn may still be sending: it settles its own delivery and leaves the winner's to the winner.
    test("a duplicate that stands down before its model settles only its own delivery", async () => {
      const convId = 9610;
      const contactInboxId = 96_000 + convId;
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          contactInboxId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastEventAt: new Date(),
          replyClaimFloorMessageId: 0,
          lastRepliedMessageId: 2,
        },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 2,
          reason: "CLAIMED",
        },
      });
      const winner = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-winner-${convId}`,
          event: "message_created",
          status: "PROCESSING",
          claimedAt: new Date(),
          conversationId: convId,
          inboundMessageId: 2,
          routeAgentBotId: OUR_BOT,
          routeObserved: false,
        },
        select: { id: true },
      });
      const n = normalizeChatwootEvent({
        event: "message_created",
        id: 2,
        private: false,
        content: "queria agendar",
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        conversation: {
          id: convId,
          inbox_id: INBOX,
          status: "pending",
          contact_inbox: { id: contactInboxId },
          meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          channel: "Channel::Api",
          last_activity_at: Math.floor(Date.now() / 1000),
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      if (!n) throw new Error("payload did not normalize");
      deliverySeq += 1;
      const duplicate = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-${deliverySeq}`,
          event: "message_created",
          status: "PENDING",
        },
        select: { id: true },
      });
      let modelCalls = 0;
      const seen: { outcome: string | null } = { outcome: null };
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: duplicate.id,
        agentBotId: OUR_BOT,
        normalized: n,
        base: appDb,
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel: () => {
            const model = new FakeListChatModel({ responses: [REPLY] });
            const invoke = model.invoke.bind(model);
            model.invoke = ((...args: Parameters<typeof invoke>) => {
              modelCalls += 1;
              return invoke(...args);
            }) as typeof model.invoke;
            return model;
          },
          makeClient: async () =>
            ({
              getMessages: async () => ({
                payload: [
                  {
                    id: 2,
                    content: "queria agendar",
                    message_type: 0,
                    private: false,
                  },
                ],
              }),
              sendMessage: async () => ({}),
              toggleTyping: async () => ({}),
              markRead: async () => ({}),
            }) as unknown as ChatwootClient,
          checkpointer: new MemorySaver(),
        },
      });
      expect({ outcome: seen.outcome, modelCalls }).toEqual({
        outcome: "superseded",
        modelCalls: 0,
      });
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { id: { in: [winner.id, duplicate.id] } },
        select: { id: true, status: true },
      });
      const status = (id: bigint) => rows.find((r) => r.id === id)?.status;
      expect({
        winner: status(winner.id),
        duplicate: status(duplicate.id),
      }).toEqual({ winner: "PROCESSING", duplicate: "PROCESSED" });
    });
  },
);
