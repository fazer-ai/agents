import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { RuntimeDeps } from "@/graph/runtime";
import { runScopedOn } from "@/lib/tenancy";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { ensureAgentBot } from "@/modules/chatwoot/provisioning";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { armHeldConversations } from "@/modules/conversations/held";
import { heldConversationsHandler } from "@/modules/conversations/held-job";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { heldChatwoot } from "../utils/held-chatwoot";

// A customer writes in a `pending` conversation whose bot does not answer. The effect asserted
// is what Chatwoot was told and whether a flush was armed for the agent that answers, since the
// defect was a delivery that ended well and changed nothing.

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

const INBOX = 210;
const BOT_A = 2101;
const BOT_B = 2102;
const FOREIGN_BOT = 2199;
const BOT_A_AGAIN = 2103;

describe.skipIf(!dbUp)(
  "a message on a conversation nobody answers (#2110)",
  () => {
    let tenantId = 0n;
    let instanceId = 0n;
    let inboxDbId = 0n;
    let agentA = 0n;
    let agentB = 0n;
    let seq = 0;
    let conv = 21_000;
    let cw = heldChatwoot();

    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "HELD", slug: `held-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 2110,
        baseUrl: "https://chat.held.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const mk = async (name: string, botId: number) => {
        const agent = await suDb.agent.create({
          data: {
            tenantId,
            name,
            systemPrompt: "x",
            mode: "production",
            enabled: true,
            modelConfig: {
              provider: "openai-compatible",
              model: "m",
              baseURL: "https://llm.held.example/v1",
            },
            settings: { debounce: { enabled: true, delaySeconds: 30 } },
          },
        });
        await suDb.chatwootAgentBot.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            agentId: agent.id,
            chatwootAgentBotId: botId,
            accessToken: encryptJson(`BOT-${botId}`),
            webhookSecret: encryptJson("S"),
            webhookRouteTokenHash: `held-${process.pid}-${botId}`,
            name,
          },
        });
        return agent.id;
      };
      agentA = await mk("Ana", BOT_A);
      agentB = await mk("Bia", BOT_B);
      const inbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX,
          name: "Vendas",
          agentId: agentA,
        },
      });
      inboxDbId = inbox.id;
    });

    afterAll(async () => {
      if (tenantId)
        await suDb.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${tenantId}`,
        );
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    beforeEach(async () => {
      cw = heldChatwoot();
      conv += 1;
      await suDb.agent.updateMany({
        where: { tenantId },
        data: { enabled: true, mode: "production" },
      });
      await bound(agentA, BOT_A);
    });

    async function bound(agentId: bigint | null, botId: number | null) {
      await suDb.inbox.update({ where: { id: inboxDbId }, data: { agentId } });
      cw.attached.set(INBOX, botId);
    }

    type Holder = { type: "User" | "AgentBot" | null; id: number | null };
    const bot = (id: number): Holder => ({ type: "AgentBot", id });

    function hold(holder: Holder, status = "pending") {
      cw.put(conv, {
        status,
        assigneeType: holder.type,
        assigneeId: holder.id,
        inboxId: INBOX,
      });
    }

    let messageId = 0;
    // One customer message, on the routes named: Chatwoot sends the same event to the inbox's bot and to
    // the bot holding the conversation.
    async function write(
      routes: number[],
      event: "message_created" | "conversation_updated" = "message_created",
      deps: RuntimeDeps = {},
    ) {
      messageId = 910_000 + ++seq;
      const c = cw.at(conv);
      for (const route of routes) {
        const conversation = {
          id: conv,
          inbox_id: INBOX,
          status: c.status,
          contact_inbox: { id: 210_000 + conv },
          meta: {
            assignee_type: c.assigneeType,
            assignee:
              c.assigneeId === null ? null : { id: c.assigneeId, name: "h" },
            sender: { id: 77, name: "Cliente", phone_number: "+5511999990000" },
          },
          channel: "Channel::Api",
          last_activity_at: Math.floor(c.updatedAt),
          updated_at: c.updatedAt,
        };
        const n = normalizeChatwootEvent(
          event === "message_created"
            ? {
                event,
                id: messageId,
                private: false,
                content: "oi, continua aí?",
                message_type: "incoming",
                sender: {
                  id: 77,
                  name: "Cliente",
                  phone_number: "+5511999990000",
                  type: null,
                },
                conversation,
              }
            : { event, ...conversation },
        );
        if (!n) throw new Error("payload did not normalize");
        const row = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `held-${process.pid}-${seq}-${route}`,
            event,
            status: "PENDING",
          },
          select: { id: true },
        });
        await processChatwootDelivery({
          tenantId,
          instanceId,
          deliveryRowId: row.id,
          agentBotId: route,
          normalized: n,
          base: appDb,
          deps: { makeClient: cw.makeClient as never, ...deps },
        });
      }
    }

    const row = () =>
      suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: conv },
        select: {
          id: true,
          status: true,
          assigneeType: true,
          assigneeId: true,
          lastHandledMessageId: true,
        },
      });
    const flushes = async () =>
      (
        await suDb.schedulerJob.findMany({
          where: { tenantId, kind: "DEBOUNCE", status: "PENDING" },
          select: { dedupeKey: true, payload: true },
        })
      ).filter((j) => j.dedupeKey.endsWith(`:${conv}`));
    const toggles = () => cw.writes.filter((w) => w.call === "toggle");

    async function off(agentId: bigint) {
      await suDb.agent.update({
        where: { id: agentId },
        data: { enabled: false },
      });
    }

    test("the inbox's agent is off: the conversation goes to the team, with the bot's own handoff", async () => {
      await off(agentA);
      hold(bot(BOT_A));
      await write([BOT_A]);
      expect(toggles()).toEqual([
        { call: "toggle", id: conv, status: "open", as: `BOT-${BOT_A}` },
      ]);
      expect(cw.at(conv).assigneeType).toBeNull();
      expect(await row()).toMatchObject({ status: "open", assigneeType: null });
      expect(await flushes()).toHaveLength(0);
    });

    test("off, and Chatwoot names nobody: the conversation goes to the team as well", async () => {
      await off(agentA);
      hold({ type: null, id: null });
      await write([BOT_A]);
      expect(cw.at(conv).status).toBe("open");
    });

    test("off, with a person on it: nothing is written", async () => {
      await off(agentA);
      hold({ type: "User", id: 5 });
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
    });

    test("off, held by a bot that is not of this instance: nothing is written", async () => {
      await off(agentA);
      hold(bot(FOREIGN_BOT));
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
    });

    test("another vendor's bot has it and the mirror still names ours: our agent does not answer", async () => {
      hold(bot(BOT_A));
      await write([BOT_A]);
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      cw.move(conv, { assigneeType: "AgentBot", assigneeId: FOREIGN_BOT });
      await write([BOT_A]);
      expect((await row()).assigneeId).toBe(BOT_A);
      expect(await flushes()).toHaveLength(0);
      expect(cw.writes).toEqual([]);
    });

    test("off, and somebody opened it before the write: it stays as they left it", async () => {
      await off(agentA);
      hold(bot(BOT_A));
      cw.onBeforeWrite((id) =>
        cw.move(id, { status: "open", assigneeType: "User", assigneeId: 5 }),
      );
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
      expect(cw.at(conv)).toMatchObject({ status: "open", assigneeId: 5 });
      expect(await flushes()).toHaveLength(0);
    });

    test("on, with its own conversation: nothing is written and it answers (control)", async () => {
      hold(bot(BOT_A));
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
      expect(await flushes()).toHaveLength(1);
    });

    for (const routes of [
      [BOT_B, BOT_A],
      [BOT_A, BOT_B],
    ]) {
      test(`after a change of agent the new one takes the conversation and answers (routes ${routes.join(", ")})`, async () => {
        await bound(agentB, BOT_B);
        hold(bot(BOT_A));
        await write(routes);
        expect(cw.writes).toEqual([
          { call: "transfer", id: conv, botId: BOT_B },
        ]);
        const r = await row();
        expect(r).toMatchObject({
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: BOT_B,
        });
        // The message is still owed: nothing marked it as decided, and one flush waits to answer it.
        expect(r.lastHandledMessageId).toBeNull();
        const armed = await flushes();
        expect(armed).toHaveLength(1);
        expect(armed[0]?.payload).toMatchObject({ agentBotId: BOT_B });
      });
    }

    test("after a change of agent, the previous one's route leaves the message to the inbox's", async () => {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await bound(agentB, BOT_B);
      hold(bot(BOT_A));
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
      expect(await flushes()).toHaveLength(0);
      expect((await row()).lastHandledMessageId).toBeNull();
      const [delivery] = await suDb.chatwootWebhookDelivery.findMany({
        where: { tenantId },
        orderBy: { id: "desc" },
        take: 1,
      });
      expect(delivery).toMatchObject({
        status: "PROCESSED",
        owesMemoryOnly: null,
      });
      expect(await pass()).toBeNull();
      expect(
        await suDb.schedulerJob.count({
          where: { tenantId, dedupeKey: { contains: String(210_000 + conv) } },
        }),
      ).toBe(0);
    });

    const pass = () =>
      suDb.schedulerJob.findFirst({
        where: { tenantId, kind: "HELD_CONVERSATIONS" },
      });

    // Chatwoot chose the recipients before the change, so the inbox's route never gets this one.
    describe("a message sent before the change, on the previous one's route", () => {
      beforeEach(async () => {
        await suDb.schedulerJob.deleteMany({ where: { tenantId } });
        await bound(agentB, BOT_B);
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { responderBoundAt: new Date(Date.now() + 60_000) },
        });
      });
      afterEach(async () => {
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { responderBoundAt: null },
        });
      });

      for (const holder of [BOT_A, BOT_B])
        test(`held by bot ${holder}: the pass owes it to the new agent`, async () => {
          hold(bot(holder));
          await write([BOT_A]);
          expect((await row()).lastHandledMessageId).toBeNull();
          expect((await pass())?.payload).toMatchObject({
            answerSince: expect.any(String),
          });
        });

      test("the inbox's agent is off: the team gets it at once, told by the bot", async () => {
        await off(agentB);
        hold(bot(BOT_B));
        await write([BOT_A]);
        expect(toggles()).toEqual([
          { call: "toggle", id: conv, status: "open", as: `BOT-${BOT_B}` },
        ]);
      });
    });

    for (const pass of ["PENDING", "CLAIMED"] as const)
      test(`a new message where a turn was cut after an action, the pass being ${pass}: the team gets it, and nobody answers`, async () => {
        await suDb.schedulerJob.deleteMany({ where: { tenantId } });
        hold(bot(BOT_B));
        await bound(agentB, BOT_B);
        await write([BOT_B], "conversation_updated");
        await suDb.conversation.update({
          where: { id: (await row()).id },
          data: { cutAfterAction: true },
        });
        await runScopedOn(
          appDb,
          { tenantId, userId: null, role: "TENANT_ADMIN" },
          (db) =>
            armHeldConversations(db, {
              tenantId,
              inboxId: inboxDbId,
            }),
        );
        await suDb.schedulerJob.updateMany({
          where: { tenantId, kind: "HELD_CONVERSATIONS" },
          data: { status: pass },
        });
        await write([BOT_B]);
        expect(cw.at(conv).status).toBe("open");
        expect(cw.notes).toHaveLength(1);
        expect(await flushes()).toHaveLength(0);
        // Given back by the team, it is the agent's again.
        cw.move(conv, {
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: BOT_B,
        });
        await write([BOT_B], "conversation_updated");
        await write([BOT_B]);
        expect(cw.at(conv).status).toBe("pending");
        expect(await flushes()).toHaveLength(1);
      });

    // Out of the pass's reach when the agent changed, and back in the previous one's name later.
    for (const [path, away] of [
      ["resolved, and the customer reopens it", { status: "resolved" }],
      ["snoozed, and it comes back", { status: "snoozed" }],
      [
        "with a person, who gives it back to the bot",
        { status: "open", assigneeType: "User" as const, assigneeId: 5 },
      ],
    ] as const) {
      test(`${path}: after a change of agent the new one takes it and answers`, async () => {
        hold(bot(BOT_A));
        await write([BOT_A]);
        cw.move(conv, away);
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: conv },
          data: away,
        });
        await suDb.schedulerJob.deleteMany({ where: { tenantId } });
        await bound(agentB, BOT_B);
        cw.move(conv, {
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: BOT_A,
        });
        // Chatwoot tells the change itself first: a message says nothing about who holds it.
        await write([BOT_B], "conversation_updated");
        await write([BOT_B, BOT_A]);
        expect(await row()).toMatchObject({
          status: "pending",
          assigneeId: BOT_B,
        });
        expect(await flushes()).toHaveLength(1);
      });
    }

    // What the change itself arms, in a test that writes the binding by hand.
    const armed = () =>
      runScopedOn(
        appDb,
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        (db) =>
          armHeldConversations(db, {
            tenantId,
            inboxId: inboxDbId,
          }),
      );

    // Without debounce the delivery runs the turn itself, and the change lands in one of its waits.
    for (const wait of [
      "the model",
      "the contact gate",
      "the contact gate, and the pass has not moved it yet",
    ] as const) {
      test(`a change of agent while the previous one waits for ${wait}: the new one answers, once`, async () => {
        await suDb.schedulerJob.deleteMany({ where: { tenantId } });
        const settings = {
          debounce: { enabled: false },
          contactAuth: {
            enabled: wait.startsWith("the contact gate"),
            // An address, so the SSRF guard has no name to resolve.
            url: "https://203.0.113.9:9443/check",
          },
        };
        const was = await suDb.agent.findUniqueOrThrow({
          where: { id: agentA },
        });
        await suDb.agent.update({ where: { id: agentA }, data: { settings } });
        // The one that takes over runs its turns in the delivery too.
        const direct = { debounce: { enabled: !wait.endsWith("yet") } };
        await suDb.agent.update({
          where: { id: agentB },
          data: { settings: direct },
        });
        let changed = false;
        const change = async (now: string) => {
          if (changed || !wait.startsWith(now)) return;
          changed = true;
          await bound(agentB, BOT_B);
          if (wait.endsWith("yet")) return armed();
          cw.move(conv, { assigneeId: BOT_B });
          await suDb.conversation.updateMany({
            where: { tenantId, chatwootConversationId: conv },
            data: { assigneeId: BOT_B },
          });
        };
        const model = {
          invoke: async () => {
            await change("the model");
            return new AIMessage("Oi, sou a Bia.");
          },
          bindTools: () => model,
        } as unknown as BaseChatModel;
        const deps: RuntimeDeps = {
          makeModel: () => model,
          makeClient: cw.makeClient as never,
          checkpointer: new MemorySaver(),
          contactAuthFetch: (async () => {
            await change("the contact gate");
            return new Response(JSON.stringify({ authorized: true }));
          }) as unknown as typeof fetch,
        };
        hold(bot(BOT_A));
        cw.messages.set(conv, [
          {
            id: 910_000 + seq + 1,
            content: "oi, continua aí?",
            message_type: 0,
            private: false,
            created_at: Math.floor(Date.now() / 1000),
          },
        ]);
        try {
          await write([BOT_A], "message_created", deps);
          expect(changed).toBe(true);
          expect(cw.writes.filter((w) => w.call === "send")).toEqual([]);
          if (wait === "the model")
            expect((await row()).lastHandledMessageId).toBeNull();
          for (let i = 0; i < 2; i++) {
            const job = await pass();
            const res = await heldConversationsHandler(
              job as unknown as ClaimedJob,
              appDb,
              deps,
            );
            if (res.outcome === "reschedule")
              await suDb.schedulerJob.update({
                where: { id: job?.id },
                data: { payload: res.payload as Prisma.InputJsonValue },
              });
          }
        } finally {
          await suDb.agent.updateMany({
            where: { tenantId },
            data: { settings: was.settings as Prisma.InputJsonValue },
          });
        }
        expect(
          cw.writes.filter((w) => w.call === "send").map((w) => [w.id, w.as]),
        ).toEqual([[conv, `BOT-${BOT_B}`]]);
      });
    }

    test("off, and Chatwoot does not answer: the message settles and the background pass is armed", async () => {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await off(agentA);
      hold(bot(BOT_A));
      cw.failing.add(conv);
      await write([BOT_A]);
      expect(await pass()).toMatchObject({ status: "PENDING" });
    });

    test("a change of agent, and Chatwoot does not answer: the delivery stays owed", async () => {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await bound(agentB, BOT_B);
      hold(bot(BOT_A));
      cw.failing.add(conv);
      await expect(write([BOT_B])).rejects.toThrow("chatwoot is down");
      expect(await pass()).toMatchObject({ status: "PENDING" });
      expect((await row()).lastHandledMessageId).toBeNull();
    });

    test("after a change to an agent that is off, the conversation goes to the team", async () => {
      await bound(agentB, BOT_B);
      await off(agentB);
      hold(bot(BOT_A));
      await write([BOT_B, BOT_A]);
      expect(cw.at(conv).status).toBe("open");
      expect(await flushes()).toHaveLength(0);
    });

    // Chatwoot takes a deleted bot off its conversations and sends no event about it, so the mirror goes
    // on naming a bot that no longer exists.
    for (const enabled of [true, false])
      test(`the agent's bot was deleted in Chatwoot and made again: the next message is ${enabled ? "answered" : "the team's, the agent being off"}`, async () => {
        hold(bot(BOT_A));
        await write([BOT_A]);
        await suDb.schedulerJob.deleteMany({ where: { tenantId } });
        const stored = await suDb.chatwootAgentBot.findFirstOrThrow({
          where: { tenantId, agentId: agentA },
        });
        cw.move(conv, { assigneeType: null, assigneeId: null });
        await ensureAgentBot(
          tenantId,
          instanceId,
          agentA,
          "Ana",
          {
            listAgentBots: async () => [],
            createAgentBot: async () => ({
              id: BOT_A_AGAIN,
              access_token: `BOT-${BOT_A_AGAIN}`,
              secret: "S",
            }),
          } as never,
          { base: appDb, webhookBaseUrl: "https://agents.held.example" },
        );
        try {
          await bound(agentA, BOT_A_AGAIN);
          if (!enabled) await off(agentA);
          expect((await row()).assigneeId).toBe(BOT_A);
          await write([BOT_A_AGAIN]);
          expect(await flushes()).toHaveLength(enabled ? 1 : 0);
          expect(cw.at(conv).status).toBe(enabled ? "pending" : "open");
        } finally {
          await suDb.chatwootAgentBot.update({
            where: { id: stored.id },
            data: {
              chatwootAgentBotId: BOT_A,
              accessToken: stored.accessToken,
              webhookSecret: stored.webhookSecret,
              webhookRouteTokenHash: stored.webhookRouteTokenHash,
            },
          });
          await suDb.chatwootInstance.update({
            where: { id: instanceId },
            data: { retiredBotIds: [] },
          });
        }
      });

    test("after a change to an agent in test mode, the previous agent's conversation goes to the team", async () => {
      await bound(agentB, BOT_B);
      await suDb.agent.update({
        where: { id: agentB },
        data: { mode: "test" },
      });
      hold(bot(BOT_A));
      await write([BOT_B, BOT_A]);
      expect(cw.at(conv).status).toBe("open");
    });

    test("an agent on in monitoring keeps its own pending conversation", async () => {
      await suDb.agent.update({
        where: { id: agentA },
        data: { mode: "monitoring" },
      });
      hold(bot(BOT_A));
      await write([BOT_A]);
      expect(cw.writes).toEqual([]);
    });

    test("the inbox has no agent any more: the holder's own route sends it to the team", async () => {
      await bound(null, null);
      hold(bot(BOT_A));
      await write([BOT_A]);
      expect(cw.at(conv).status).toBe("open");
      // No webhook of this inbox reaches us after that, so the mirror is written here.
      expect(await row()).toMatchObject({ status: "open", assigneeType: null });
    });

    test("a change of agent never takes a conversation from the person who has it", async () => {
      await bound(agentB, BOT_B);
      hold({ type: "User", id: 5 });
      await write([BOT_B]);
      expect(cw.writes).toEqual([]);
    });
  },
);
