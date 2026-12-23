import {
  afterAll,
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
import type { TenantContext } from "@/lib/tenancy";
import { deleteAgent, updateAgent } from "@/modules/agents/service";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import { bindInbox } from "@/modules/chatwoot/management";
import { heldConversationsKey } from "@/modules/conversations/held";
import { heldConversationsHandler } from "@/modules/conversations/held-job";
import {
  previewAgentStop,
  previewInboxChange,
  releaseStoppedAgent,
} from "@/modules/conversations/held-preview";
import { flushDebounceJob } from "@/modules/debounce/handler";
import { debounceDedupeKey } from "@/modules/debounce/service";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import type { WriteResult } from "@/modules/mcp/write";
import { agentDelete, agentUpdate } from "@/modules/mcp/write-agents";
import { inboxBind } from "@/modules/mcp/write-channels";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { heldChatwoot } from "../utils/held-chatwoot";

// What an agent was holding when it was switched off, replaced, removed or deleted: the change
// arms one pass per inbox, in its own transaction, and the pass moves every conversation.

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

const INBOX = 310;
const OTHER_INBOX = 311;
const BOT_A = 3101;
const BOT_B = 3102;
const FOREIGN_BOT = 3199;

let turns = 0;
let modelDown = false;
// What the new agent's contact gate answers.
let auth = { status: 200, authorized: true };
const model = {
  invoke: async () => {
    turns += 1;
    if (modelDown) throw new Error("the provider is down");
    return new AIMessage("Oi, sou a Bia.");
  },
  bindTools: () => model,
} as unknown as BaseChatModel;

describe.skipIf(!dbUp)(
  "the pass over what an agent was holding (#2110)",
  () => {
    let tenantId = 0n;
    let ctx: TenantContext;
    let instanceId = 0n;
    let inboxId = 0n;
    let otherInboxId = 0n;
    let agentA = 0n;
    let agentB = 0n;
    let conv = 31_000;
    let cw = heldChatwoot();

    async function mkAgent(name: string, botId: number) {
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
          settings: {},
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
          webhookRouteTokenHash: `heldjob-${process.pid}-${botId}`,
          name,
        },
      });
      return agent.id;
    }

    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "HELDJOB", slug: `heldjob-${process.pid}` },
      });
      tenantId = t.id;
      ctx = { tenantId, userId: null, role: "TENANT_ADMIN" };
      instanceId = (
        await seedChatwootInstance(suDb, {
          tenantId,
          accountId: 3110,
          baseUrl: "https://chat.heldjob.example",
          adminToken: encryptJson("ADMIN"),
        })
      ).id;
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
      turns = 0;
      auth = { status: 200, authorized: true };
      modelDown = false;
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await suDb.conversation.deleteMany({ where: { tenantId } });
      await suDb.inbox.deleteMany({ where: { tenantId } });
      await suDb.agent.deleteMany({ where: { tenantId } });
      await suDb.chatwootInstance.update({
        where: { id: instanceId },
        data: { retiredBotIds: [] },
      });
      agentA = await mkAgent("Ana", BOT_A);
      agentB = await mkAgent("Bia", BOT_B);
      const mkInbox = async (chatwootInboxId: number, agentId: bigint) =>
        (
          await suDb.inbox.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootInboxId,
              name: `Caixa ${chatwootInboxId}`,
              agentId,
            },
          })
        ).id;
      inboxId = await mkInbox(INBOX, agentA);
      otherInboxId = await mkInbox(OTHER_INBOX, agentB);
      cw.attached.set(INBOX, BOT_A);
      cw.attached.set(OTHER_INBOX, BOT_B);
    });

    type Holder = { type: "User" | "AgentBot" | null; id: number | null };
    const bot = (id: number): Holder => ({ type: "AgentBot", id });
    const person: Holder = { type: "User", id: 5 };

    // One conversation, the same in Chatwoot and in the mirror.
    async function held(
      holder: Holder,
      o: {
        status?: string;
        inbox?: bigint;
        extra?: Partial<Prisma.ConversationUncheckedCreateInput>;
      } = {},
    ) {
      conv += 1;
      const status = o.status ?? "pending";
      cw.put(conv, {
        status,
        assigneeType: holder.type,
        assigneeId: holder.id,
        inboxId: (o.inbox ?? inboxId) === inboxId ? INBOX : OTHER_INBOX,
      });
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conv,
          contactInboxId: 310_000 + conv,
          threadId: `heldjob-${process.pid}-${conv}`,
          inboxId: o.inbox ?? inboxId,
          status,
          assigneeType: holder.type,
          assigneeId: holder.id,
          ...o.extra,
        },
      });
      return conv;
    }

    const jobOf = (id: bigint) =>
      suDb.schedulerJob.findFirst({
        where: {
          tenantId,
          kind: "HELD_CONVERSATIONS",
          dedupeKey: heldConversationsKey(id),
        },
      });

    // Runs the armed pass to its end, writing the row after each run as the scheduler does: a reschedule
    // replaces the payload and clears the attempts, a failure keeps the payload and counts one, and ends
    // this call. `stepMs` is how much each look at the clock takes.
    async function runPass(id: bigint, stepMs = 0) {
      let at = new Date();
      const runs: Record<string, unknown>[] = [];
      for (let i = 0; i < 30; i++) {
        const job = await jobOf(id);
        if (!job) throw new Error("no pass was armed");
        const write = (data: Prisma.SchedulerJobUncheckedUpdateInput) =>
          suDb.schedulerJob.update({ where: { id: job.id }, data });
        runs.push(job.payload as Record<string, unknown>);
        const res = await heldConversationsHandler(
          job as unknown as ClaimedJob,
          appDb,
          deps(),
          () => {
            at = new Date(at.getTime() + stepMs);
            return at;
          },
        ).catch(async (err: unknown) => {
          await write({ attempts: job.attempts + 1 });
          throw err;
        });
        if (res.outcome !== "reschedule") {
          await write({ status: "DONE" });
          return runs;
        }
        await write({
          attempts: 0,
          ...(res.payload
            ? { payload: res.payload as Prisma.InputJsonValue }
            : {}),
        });
        at = res.runAt > at ? res.runAt : at;
      }
      throw new Error("the pass did not end");
    }

    const deps = () => ({
      makeModel: () => model,
      makeClient: cw.makeClient as never,
      checkpointer: new MemorySaver(),
      contactAuthFetch: (async () =>
        new Response(JSON.stringify({ authorized: auth.authorized }), {
          status: auth.status,
        })) as unknown as typeof fetch,
    });
    const customerWrote = (id: number, messageId: number) =>
      cw.messages.set(id, [
        {
          id: messageId,
          content: "ainda tem vaga amanhã?",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
        },
      ]);
    const sends = () => cw.writes.filter((w) => w.call === "send");

    const off = () => updateAgent(ctx, agentA, { enabled: false }, appDb);
    const bind = (agentId: bigint | null) =>
      bindInbox(
        ctx,
        inboxId,
        agentId,
        { makeClient: cw.makeClient as never },
        appDb,
      );

    test("switched off: what its bot and nobody were holding is opened, and the rest is left alone", async () => {
      const mine = await held(bot(BOT_A));
      const nobodys = await held({ type: null, id: null });
      const withPerson = await held(person);
      const foreign = await held(bot(FOREIGN_BOT));
      const resolved = await held(bot(BOT_A), { status: "resolved" });
      const elsewhere = await held(bot(BOT_B), { inbox: otherInboxId });
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 2,
        goesTo: "team",
      });
      await off();
      expect(await jobOf(otherInboxId)).toBeNull();
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
      expect(cw.at(nobodys).status).toBe("open");
      expect(cw.at(withPerson)).toMatchObject({
        status: "pending",
        assigneeId: 5,
      });
      expect(cw.at(foreign).assigneeId).toBe(FOREIGN_BOT);
      expect(cw.at(resolved).status).toBe("resolved");
      expect(cw.at(elsewhere).assigneeId).toBe(BOT_B);
      // Quietly: the bot's own token would notify every member of the inbox once per conversation.
      expect(cw.writes.map((w) => w.as)).toEqual(["admin", "admin"]);
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 0,
        goesTo: "team",
      });
    });

    test("a save that does not switch it off arms nothing, and neither does switching it on", async () => {
      await updateAgent(ctx, agentA, { name: "Ana 2" }, appDb);
      expect(await jobOf(inboxId)).toBeNull();
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: false },
      });
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      expect(await jobOf(inboxId)).toBeNull();
    });

    test("switched back on before the pass: the agent keeps its conversations", async () => {
      const mine = await held(bot(BOT_A));
      await off();
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({
        status: "pending",
        assigneeId: BOT_A,
      });
      expect(cw.writes).toEqual([]);
    });

    test("a person takes it between the last read and the write: they keep it", async () => {
      const mine = await held(bot(BOT_A));
      await off();
      cw.onBeforeWrite((id) => {
        cw.onBeforeWrite(null);
        cw.move(id, { status: "open", assigneeType: "User", assigneeId: 9 });
      });
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({ status: "open", assigneeId: 9 });
      expect(cw.writes).toEqual([]);
    });

    test("switched back on while Chatwoot is being asked: the agent keeps it", async () => {
      const mine = await held(bot(BOT_A));
      await off();
      cw.onRead(async () => {
        cw.onRead(null);
        await suDb.agent.update({
          where: { id: agentA },
          data: { enabled: true },
        });
      });
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({
        status: "pending",
        assigneeId: BOT_A,
      });
      expect(cw.writes).toEqual([]);
    });

    test("another vendor's bot took it and the mirror does not know yet: it stays there", async () => {
      const mine = await held(bot(BOT_A));
      await off();
      cw.move(mine, { assigneeId: FOREIGN_BOT });
      await runPass(inboxId);
      expect(cw.at(mine).assigneeId).toBe(FOREIGN_BOT);
      expect(cw.writes).toEqual([]);
    });

    test("a change of agent never takes a conversation from a person the mirror does not know yet", async () => {
      const mine = await held(bot(BOT_A));
      cw.move(mine, { assigneeType: "User", assigneeId: 9 });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({
        assigneeType: "User",
        assigneeId: 9,
      });
    });

    test("more than a page, with the first run cut short: every one is moved once", async () => {
      const all: number[] = [];
      for (let i = 0; i < 45; i++) all.push(await held(bot(BOT_A)));
      await off();
      const runs = await runPass(inboxId, 2_000);
      expect(runs.length).toBeGreaterThanOrEqual(2);
      expect(all.every((id) => cw.at(id).status === "open")).toBe(true);
      expect(cw.writes).toHaveLength(45);
    });

    test("one that fails does not stop the others, and is tried again", async () => {
      const broken = await held(bot(BOT_A));
      const fine = await held(bot(BOT_A));
      await off();
      cw.failing.add(broken);
      const job = await jobOf(inboxId);
      const first = await heldConversationsHandler(
        job as unknown as ClaimedJob,
        appDb,
        { makeClient: cw.makeClient as never },
      );
      expect(cw.at(fine).status).toBe("open");
      expect(first).toMatchObject({
        outcome: "reschedule",
        payload: { passes: 1 },
      });
      // Never answering again ends as a failed job, which the scheduler alerts on, not as silence.
      await expect(runPass(inboxId)).rejects.toThrow("could not be moved");
      cw.failing.clear();
      await runPass(inboxId);
      expect(cw.at(broken).status).toBe("open");
    });

    test("out of passes with more than a page left: the retries start from the first one", async () => {
      const all: number[] = [];
      for (let i = 0; i < 25; i++) all.push(await held(bot(BOT_A)));
      await off();
      for (const id of all) cw.failing.add(id);
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      // Still down: the attempts add up, which is what ends in the alert.
      await expect(runPass(inboxId)).rejects.toThrow("cannot be settled");
      expect((await jobOf(inboxId))?.attempts).toBe(2);
      cw.failing.clear();
      await runPass(inboxId);
      expect(all.every((id) => cw.at(id).status === "open")).toBe(true);
    });

    test("one that never moves does not hold back the answers of the others", async () => {
      const broken = await held(bot(BOT_A));
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 504, lastInboundAt: new Date() },
      });
      customerWrote(caught, 504);
      await bind(agentB);
      cw.failing.add(broken);
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      expect(sends().map((w) => w.id)).toEqual([caught]);
    });

    test("the old agent switched off right after the change: the new one still answers", async () => {
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 505, lastInboundAt: new Date() },
      });
      customerWrote(caught, 505);
      await bind(agentB);
      await off();
      await runPass(inboxId);
      expect(sends().map((w) => [w.id, w.as])).toEqual([
        [caught, `BOT-${BOT_B}`],
      ]);
    });

    test("a pass that ended leaves nothing for the next one to answer", async () => {
      await bind(agentB);
      await runPass(inboxId);
      await held(bot(BOT_A));
      await off();
      expect((await jobOf(inboxId))?.payload).toEqual({
        inboxId: String(inboxId),
      });
    });

    test("the number counts what the change moves, and nothing else", async () => {
      await held(bot(BOT_A));
      await held({ type: null, id: null });
      await held(bot(BOT_B));
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "agent",
      });
      expect(await previewInboxChange(ctx, inboxId, null, appDb)).toEqual({
        count: 3,
        goesTo: "team",
      });
    });

    test("an agent that left conversations in an inbox another one answers: they go there, not to the team", async () => {
      const left = await held(bot(BOT_A), { inbox: otherInboxId });
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "agent",
      });
      const mine = await held(bot(BOT_A));
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "team",
        toAgent: 1,
      });
      await off();
      expect(await previewAgentStop(ctx, agentA, appDb)).toMatchObject({
        underway: true,
      });
      await runPass(inboxId);
      await runPass(otherInboxId);
      expect(cw.at(mine).status).toBe("open");
      expect(cw.at(left).assigneeId).toBe(BOT_B);
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 0,
        goesTo: "team",
      });
    });

    test("a bind that commits after the deleted agent's bot was taken off gets its bot back", async () => {
      await deleteAgent(ctx, agentA, appDb);
      await runPass(inboxId);
      await bind(agentB);
      // The detach landed on the bot the bind had already attached.
      cw.attached.set(INBOX, null);
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBe(BOT_B);
    });

    test("an answer that never goes out spends the attempts, and the provider back sends it once", async () => {
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 506, lastInboundAt: new Date() },
      });
      customerWrote(caught, 506);
      await bind(agentB);
      modelDown = true;
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      await expect(runPass(inboxId)).rejects.toThrow("cannot be settled");
      await expect(runPass(inboxId)).rejects.toThrow("cannot be settled");
      expect((await jobOf(inboxId))?.attempts).toBe(3);
      expect(turns).toBeGreaterThan(0);
      modelDown = false;
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([caught]);
    });

    test("one that Chatwoot no longer has is no progress, and is not counted again", async () => {
      const gone = await held(bot(BOT_A));
      const broken = await held(bot(BOT_A));
      await off();
      cw.failing.add(gone);
      cw.failing.add(broken);
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      cw.failing.delete(gone);
      cw.gone.add(gone);
      await expect(runPass(inboxId)).rejects.toThrow("cannot be settled");
      expect((await jobOf(inboxId))?.attempts).toBe(2);
      expect((await previewAgentStop(ctx, agentA, appDb)).count).toBe(1);
    });

    // A message the change caught, for an agent that refuses it: what a delivery refused the same way
    // does with the conversation.
    const settingsOf = (contactAuth: Record<string, unknown>) =>
      suDb.agent.update({
        where: { id: agentB },
        data: {
          settings: {
            contactAuth: {
              enabled: true,
              // An address, so the SSRF guard has no name to resolve.
              url: "https://203.0.113.9:9443/check",
              ...contactAuth,
            },
          },
        },
      });
    async function caughtNow(messageId: number) {
      const contact = await suDb.contact.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootContactId: 70_000 + messageId,
          name: "Cliente",
          phone: `+5511988${messageId}000`,
        },
      });
      const id = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: messageId,
          lastInboundAt: new Date(),
          contactId: contact.id,
        },
      });
      customerWrote(id, messageId);
      return id;
    }

    test("the new agent's contact gate refuses: the conversation goes to the team, told by the bot", async () => {
      const caught = await caughtNow(601);
      await settingsOf({});
      auth = { status: 200, authorized: false };
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(caught)).toMatchObject({ status: "open", assigneeId: null });
      expect(cw.writes.at(-1)).toMatchObject({
        call: "toggle",
        as: `BOT-${BOT_B}`,
      });
      expect(turns).toBe(0);
    });

    test("refused by a gate set not to hand over: it stays, as after any refusal", async () => {
      const caught = await caughtNow(602);
      await settingsOf({ handoffEnabled: false });
      auth = { status: 200, authorized: false };
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(caught)).toMatchObject({
        status: "pending",
        assigneeId: BOT_B,
      });
    });

    test("a gate that does not answer is tried again", async () => {
      const caught = await caughtNow(603);
      await settingsOf({});
      auth = { status: 500, authorized: false };
      await bind(agentB);
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      auth = { status: 200, authorized: true };
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([caught]);
    });

    test("over the month's ceiling: the conversation goes to the team", async () => {
      const caught = await caughtNow(604);
      await suDb.tenant.update({
        where: { id: tenantId },
        data: {
          settings: { spendCeiling: { enabled: true, monthlyInboxUsd: 10 } },
        },
      });
      await suDb.spendCostSnapshot.create({
        data: {
          tenantId,
          source: "inbox",
          monthStart: new Date(
            Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
          ),
          costUsd: 12,
          polledAt: new Date(),
        },
      });
      try {
        await bind(agentB);
        await runPass(inboxId);
      } finally {
        await suDb.spendCostSnapshot.deleteMany({ where: { tenantId } });
        await suDb.tenant.update({
          where: { id: tenantId },
          data: { settings: {} },
        });
      }
      expect(cw.at(caught).status).toBe("open");
      expect(turns).toBe(0);
    });

    test("the new agent put in test before the answer: silent, and the conversation goes to the team", async () => {
      const caught = await caughtNow(605);
      await bind(agentB);
      let moved = false;
      cw.onTransfer(async () => {
        moved = true;
        await suDb.agent.update({
          where: { id: agentB },
          data: { mode: "test" },
        });
      });
      await runPass(inboxId);
      expect(moved).toBe(true);
      expect(turns).toBe(0);
      expect(cw.at(caught).status).toBe("open");
    });

    test("Chatwoot cannot say which bot is on the inbox: the conversations are opened anyway", async () => {
      const mine = await held(bot(BOT_A));
      await deleteAgent(ctx, agentA, appDb);
      cw.failInboxRead(new ChatwootApiError(404, "inbox"));
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
      // Any other failure is work left, not a reason to stop.
      const late = await held(bot(BOT_A));
      cw.failInboxRead(new Error("chatwoot is down"));
      await suDb.schedulerJob.updateMany({
        where: { tenantId, dedupeKey: heldConversationsKey(inboxId) },
        data: { status: "PENDING", payload: { inboxId: String(inboxId) } },
      });
      await expect(runPass(inboxId)).rejects.toThrow("after 5 passes");
      expect(cw.at(late).status).toBe("open");
    });

    test("the audit rows of the pass are the system's", async () => {
      await held(bot(BOT_A));
      await off();
      await runPass(inboxId);
      const rows = await suDb.auditLog.findMany({
        where: { tenantId, action: "conversation.handoff" },
        select: { actorType: true },
      });
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.actorType === "system")).toBe(true);
    });

    test("an agent that cannot run takes nothing, and the number says so", async () => {
      const mine = await held(bot(BOT_A));
      await suDb.agent.update({
        where: { id: agentB },
        data: { modelConfig: { provider: "openai", model: "gpt-5.4-mini" } },
      });
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
    });

    test("an inbox being left with no agent does not get the bot back from a pass in between", async () => {
      await suDb.chatwootInstance.update({
        where: { id: instanceId },
        data: { retiredBotIds: [FOREIGN_BOT + 1] },
      });
      await off();
      // The unbind took the bot off and has not committed yet: it does so as the pass attaches it.
      cw.attached.set(INBOX, null);
      cw.onAttach(async () => {
        cw.onAttach(null);
        await suDb.inbox.update({
          where: { id: inboxId },
          data: { agentId: null },
        });
      });
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBeNull();
      // The same, with the commit after the pass is over: the one the unbind arms takes it off.
      await suDb.inbox.update({
        where: { id: inboxId },
        data: { agentId: agentA },
      });
      await bind(null);
      cw.attached.set(INBOX, BOT_A);
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBeNull();
    });

    test("another agent on the inbox: it takes the previous one's conversations, and only those", async () => {
      const mine = await held(bot(BOT_A));
      const withPerson = await held(person);
      const foreign = await held(bot(FOREIGN_BOT));
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "agent",
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({
        status: "pending",
        assigneeId: BOT_B,
      });
      expect(cw.at(withPerson).assigneeId).toBe(5);
      expect(cw.at(foreign).assigneeId).toBe(FOREIGN_BOT);
    });

    test("a change of agent: a person who takes it right before the write keeps it", async () => {
      const mine = await held(bot(BOT_A));
      await bind(agentB);
      cw.onBeforeWrite((id) => {
        cw.onBeforeWrite(null);
        cw.move(id, { assigneeType: "User", assigneeId: 9 });
      });
      await runPass(inboxId);
      expect(cw.at(mine)).toMatchObject({
        assigneeType: "User",
        assigneeId: 9,
      });
      expect(cw.writes.filter((w) => w.id === mine)).toEqual([]);
    });

    test("a Chatwoot without the conditional hand-over: the plain one, after one more read", async () => {
      cw = heldChatwoot({ conditionalTransfer: false });
      cw.attached.set(INBOX, BOT_A);
      cw.attached.set(OTHER_INBOX, BOT_B);
      const mine = await held(bot(BOT_A));
      const taken = await held(bot(BOT_A));
      await bind(agentB);
      // A person arrives while the missing route is being asked for: after every earlier read.
      cw.onBeforeWrite((id) => {
        if (id === taken)
          cw.move(taken, { assigneeType: "User", assigneeId: 9 });
      });
      await runPass(inboxId);
      expect(cw.at(mine).assigneeId).toBe(BOT_B);
      expect(cw.at(taken)).toMatchObject({
        assigneeType: "User",
        assigneeId: 9,
      });
    });

    test("an agent already off: what it kept is counted, and opened only when somebody asks", async () => {
      const mine = await held(bot(BOT_A));
      await expect(releaseStoppedAgent(ctx, agentA, appDb)).rejects.toThrow(
        "this agent is on",
      );
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: false },
      });
      expect((await previewAgentStop(ctx, agentA, appDb)).count).toBe(1);
      await updateAgent(ctx, agentA, { enabled: false }, appDb);
      expect(await jobOf(inboxId)).toBeNull();
      expect(await releaseStoppedAgent(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
    });

    test("the inbox left with no agent: they are opened", async () => {
      const mine = await held(bot(BOT_A));
      expect(await previewInboxChange(ctx, inboxId, null, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await bind(null);
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
    });

    test("the agent that is already there: nothing moves", async () => {
      await held(bot(BOT_A));
      expect(await previewInboxChange(ctx, inboxId, agentA, appDb)).toEqual({
        count: 0,
        goesTo: "none",
      });
      await bind(agentA);
      expect(await jobOf(inboxId)).toBeNull();
    });

    test("deleted: its conversations are opened and its bot leaves the inbox", async () => {
      const mine = await held(bot(BOT_A));
      await deleteAgent(ctx, agentA, appDb);
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
      expect(cw.attached.get(INBOX)).toBeNull();
    });

    test("deleted, and another vendor's bot is on the inbox by then: it stays", async () => {
      await deleteAgent(ctx, agentA, appDb);
      cw.attached.set(INBOX, FOREIGN_BOT);
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBe(FOREIGN_BOT);
    });

    test("a message the change caught in the middle is answered by the new agent, once", async () => {
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 501, lastInboundAt: new Date() },
      });
      customerWrote(caught, 501);
      await bind(agentB);
      await runPass(inboxId);
      expect(sends()).toEqual([
        {
          call: "send",
          id: caught,
          content: "Oi, sou a Bia.",
          as: `BOT-${BOT_B}`,
        },
      ]);
    });

    test("a message already decided, or from long before the change, is not answered now", async () => {
      const decided = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: 502,
          lastHandledMessageId: 502,
          lastInboundAt: new Date(),
        },
      });
      const old = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: 503,
          lastInboundAt: new Date(Date.now() - 3 * 3_600_000),
        },
      });
      customerWrote(decided, 502);
      customerWrote(old, 503);
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(old).assigneeId).toBe(BOT_B);
      expect(sends()).toEqual([]);
    });

    test("a flush armed under the previous agent answers as the new one", async () => {
      const id = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 504, lastInboundAt: new Date() },
      });
      customerWrote(id, 504);
      await bind(agentB);
      const threadId = `${tenantId}:${instanceId}:${id}`;
      const row = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "DEBOUNCE",
          dedupeKey: debounceDedupeKey(threadId),
          status: "CLAIMED",
          runAt: new Date(),
          payload: { threadId, agentBotId: BOT_A, burstStartedAt: 1 },
        },
      });
      const out = await flushDebounceJob({
        job: row as unknown as ClaimedJob,
        base: appDb,
        deps: deps(),
      });
      expect(out).toEqual({ outcome: "done" });
      expect(cw.at(id).assigneeId).toBe(BOT_B);
      expect(sends().map((w) => w.as)).toEqual([`BOT-${BOT_B}`]);
    });

    test("MCP: each preview says how many move and where, and changes nothing", async () => {
      const mine = await held(bot(BOT_A));
      const as: VerifiedToken = {
        userId: 1n,
        tenantId,
        role: "TENANT_ADMIN",
        scopes: ["mcp:read", "mcp:write"],
        clientId: "c",
        jti: "j",
      };
      const mcp = { base: appDb, makeClient: cw.makeClient as never };
      const team = { count: 1, goesTo: "team" };
      const agent_id = String(agentA);
      const heldOf = (r: WriteResult) => r.ok && r.data.heldConversations;
      expect(
        heldOf(await agentUpdate(as, { agent_id, enabled: false }, mcp)),
      ).toEqual(team);
      expect(heldOf(await agentDelete(as, { agent_id }, mcp))).toEqual(team);
      const inbox_id = String(inboxId);
      expect(
        heldOf(await inboxBind(as, { inbox_id, agent_id: null }, mcp)),
      ).toEqual(team);
      expect(
        heldOf(
          await inboxBind(as, { inbox_id, agent_id: String(agentB) }, mcp),
        ),
      ).toEqual({ count: 1, goesTo: "agent" });
      expect(await jobOf(inboxId)).toBeNull();
      expect(cw.writes).toEqual([]);
      // Renaming it moves nobody, so it says nothing about conversations.
      expect(
        heldOf(await agentUpdate(as, { agent_id, name: "Ana 3" }, mcp)),
      ).toBeUndefined();
      const applied = await agentUpdate(
        as,
        { agent_id, enabled: false, dry_run: false },
        mcp,
      );
      expect(heldOf(applied)).toEqual(team);
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
      // Said again of an agent already off, it opens what is still held.
      const kept = await held(bot(BOT_A));
      await agentUpdate(as, { agent_id, enabled: false, dry_run: false }, mcp);
      await runPass(inboxId);
      expect(cw.at(kept).status).toBe("open");
    });

    test("a disconnected account is left alone", async () => {
      const mine = await held(bot(BOT_A));
      await off();
      await suDb.chatwootInstance.update({
        where: { id: instanceId },
        data: { disconnectedAt: new Date() },
      });
      try {
        expect((await previewAgentStop(ctx, agentA, appDb)).count).toBe(0);
        await runPass(inboxId);
      } finally {
        await suDb.chatwootInstance.update({
          where: { id: instanceId },
          data: { disconnectedAt: null },
        });
      }
      expect(cw.at(mine).status).toBe("pending");
    });
  },
);
