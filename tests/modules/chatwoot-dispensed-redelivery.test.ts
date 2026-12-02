// A REDELIVERY OF A MESSAGE THE OWNERSHIP GATE DISPENSED RUNS NOTHING. A message that arrives while a
// person holds the conversation is refused a reply by id and handed to ingestion. When the
// conversation is the bot's again and Chatwoot delivers that message once more, the claim at the send
// refuses it, so the turn stands down before its model and its tools, and the words the ingestion
// kept stay in the thread. Driven through the real receiver, so the gate writes the dispensal itself.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId, getCheckpointer } from "@/graph/checkpointer";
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

const INBOX = 97;
const OUR_BOT = 9;
const REPLY = "Certo!";
const CONV = 9701;
const CONTACT_INBOX = 97_000 + CONV;

let tenantId = 0n;
let instanceId = 0n;
let deliverySeq = 0;
let stamp = Math.floor(Date.now() / 1000);
const realFetch = globalThis.fetch;

describe.skipIf(!dbUp)(
  "a redelivery of a message the ownership gate dispensed (issue #1921)",
  () => {
    beforeAll(async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof globalThis.fetch;
      const t = await suDb.tenant.create({
        data: { name: "DR", slug: `dr-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 35,
        baseUrl: "https://chat.dispensed-redelivery.example",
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
          webhookRouteTokenHash: `dr-${process.pid}`,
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
      await (await getCheckpointer()).deleteThread(
        contactInboxThreadId(tenantId, instanceId, CONTACT_INBOX),
      );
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

    async function drainIngest(): Promise<void> {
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
    const page: number[] = [];
    const sent: string[] = [];
    const reactions: number[] = [];
    const client = {
      getMessages: async () => ({
        payload: page.map((id) => ({
          id,
          content: `mensagem ${id}`,
          message_type: 0,
          private: false,
        })),
      }),
      getLatestIncomingMessage: async () => ({
        id: Math.max(...page),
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
      toggleTyping: async () => ({}),
      markRead: async () => ({}),
      sendPrivateNote: async () => ({}),
      toggleStatus: async () => ({}),
    } as unknown as ChatwootClient;

    async function deliver(
      messageId: number,
      heldByPerson: boolean,
    ): Promise<string | null> {
      stamp += 1;
      const n = normalizeChatwootEvent({
        event: "message_created",
        id: messageId,
        private: false,
        content: `mensagem ${messageId}`,
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        conversation: {
          id: CONV,
          inbox_id: INBOX,
          status: heldByPerson ? "open" : "pending",
          contact_inbox: { id: CONTACT_INBOX },
          meta: heldByPerson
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
      deliverySeq += 1;
      const delivery = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `dr-${process.pid}-${deliverySeq}`,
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
        deps: { makeModel, makeClient: async () => client },
      });
      await drainIngest();
      return seen.outcome;
    }

    async function thread(): Promise<BaseMessage[]> {
      const cp = await getCheckpointer();
      const state = await cp.get({
        configurable: {
          thread_id: contactInboxThreadId(tenantId, instanceId, CONTACT_INBOX),
        },
      });
      return ((state?.channel_values as { messages?: BaseMessage[] })
        ?.messages ?? []) as BaseMessage[];
    }

    test("stands down before the model, keeps the words, and the next message is answered", async () => {
      page.push(3);
      expect(await deliver(3, true)).toBeNull();
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: CONV },
        select: { id: true },
      });
      expect(
        await suDb.messageReplyClaim.findMany({
          where: { conversationId: conv.id },
          select: { messageId: true, reason: true },
        }),
      ).toEqual([{ messageId: 3, reason: "DISPENSED" }]);

      // The person hands the conversation back, and Chatwoot delivers message 3 again.
      expect(await deliver(3, false)).toBe("superseded");
      expect({ rounds: counts.rounds, reactions, sent }).toEqual({
        rounds: 0,
        reactions: [],
        sent: [],
      });
      const words = (await thread()).filter(
        (m) => m.getType() === "human" && String(m.content) === "mensagem 3",
      );
      expect(words.length).toBe(1);

      // Control: the customer's next message is still answered.
      page.push(4);
      expect(await deliver(4, false)).toBe("posted");
      expect({ rounds: counts.rounds, reactions, sent }).toEqual({
        rounds: 2,
        reactions: [4],
        sent: [REPLY],
      });
    });
  },
);
