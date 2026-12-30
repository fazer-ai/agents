import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { resolveGraphThreadId } from "@/graph/checkpointer";
import { clearFlushHold, markFlushHold } from "@/graph/inflight";
import { inFlightWork } from "@/lib/shutdown";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { deleteAgent, updateAgent } from "@/modules/agents/service";
import {
  openForTeamDedupeKey,
  resumeDedupeKey,
} from "@/modules/availability/resume";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import { bindInbox } from "@/modules/chatwoot/management";
import { ensureAgentBot } from "@/modules/chatwoot/provisioning";
import {
  armHeldConversations,
  CUT_TURN_NOTE,
  heldConversationsKey,
  OVERDUE_NOTE,
  passCutTurnOn,
} from "@/modules/conversations/held";
import { heldConversationsHandler } from "@/modules/conversations/held-job";
import {
  previewAgentStop,
  previewInboxChange,
  releaseStoppedAgent,
} from "@/modules/conversations/held-preview";
import { reengageConversation } from "@/modules/conversations/reengage";
import { createDataTableRows } from "@/modules/data-tables/rows";
import { createDataTable } from "@/modules/data-tables/service";
import { flushDebounceJob } from "@/modules/debounce/handler";
import { debounceDedupeKey } from "@/modules/debounce/service";
import { claimReplyBurst } from "@/modules/debounce/watermark";
import { registerToolpack } from "@/modules/integrations/toolpacks";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import type { WriteResult } from "@/modules/mcp/write";
import { agentDelete, agentUpdate } from "@/modules/mcp/write-agents";
import { inboxBind } from "@/modules/mcp/write-channels";
import {
  type ClaimedJob,
  retireJobsByDedupeKey,
} from "@/modules/scheduler/service";
import {
  getJobHandler,
  registerJobHandler,
  startScheduler,
  stopScheduler,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogCount } from "../utils/flowlog";
import { heldChatwoot } from "../utils/held-chatwoot";
import { outboundUrl } from "../utils/outbound";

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

// A test here can run sixty rounds of the pass, more than the default allows on a loaded machine.
setDefaultTimeout(120_000);

const INBOX = 310;
const OTHER_INBOX = 311;
const BOT_A = 3101;
const BOT_B = 3102;
const FOREIGN_BOT = 3199;

let turns = 0;
// What each call to the model was given to read.
let prompts: string[] = [];
let modelDown = false;
// What the model says on each call, before it goes back to the plain reply, and what happens meanwhile.
let script: AIMessage[] = [];
let duringModel: ((call: number) => Promise<void>) | null = null;
// What the new agent's contact gate answers.
let auth = { status: 200, authorized: true };
let duringAuth: (() => Promise<void>) | null = null;
const model = {
  invoke: async (input: unknown) => {
    turns += 1;
    prompts.push(JSON.stringify(input));
    await duringModel?.(turns);
    if (modelDown) throw new Error("the provider is down");
    return script.shift() ?? new AIMessage("Oi, sou a Bia.");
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
    // Where the passes of this test got to, ahead of the real time.
    let clock = new Date(0);
    // What the agents remember, kept between the turns of one test.
    let memory = new MemorySaver();
    // What the next look at the clock adds: the time a turn took.
    let took = 0;
    // The run's deadline, when a test has one.
    let deadline: AbortController | null = null;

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
      clock = new Date(0);
      took = 0;
      deadline = null;
      memory = new MemorySaver();
      turns = 0;
      prompts = [];
      auth = { status: 200, authorized: true };
      modelDown = false;
      script = [];
      duringModel = null;
      duringAuth = null;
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
    // this call. A row armed again during the run keeps what that wrote, and what the run returns is lost. `stepMs` is how much each look at the clock takes.
    async function runPass(id: bigint, stepMs = 0, atMost = 30) {
      let at = new Date(Math.max(Date.now(), clock.getTime()));
      const runs: Record<string, unknown>[] = [];
      for (let i = 0; i < atMost; i++) {
        const job = await jobOf(id);
        if (!job) throw new Error("no pass was armed");
        // Whether the row was still this run's to write.
        const write = async (data: Prisma.SchedulerJobUncheckedUpdateInput) =>
          (
            await suDb.schedulerJob.updateMany({
              where: { id: job.id, status: "CLAIMED" },
              data,
            })
          ).count > 0;
        runs.push(job.payload as Record<string, unknown>);
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "CLAIMED" },
        });
        const res = await heldConversationsHandler(
          job as unknown as ClaimedJob,
          appDb,
          deps(),
          () => {
            at = new Date(at.getTime() + stepMs + took);
            took = 0;
            clock = at;
            return at;
          },
          deadline?.signal,
        ).catch(async (err: unknown) => {
          await write({ status: "PENDING", attempts: job.attempts + 1 });
          throw err;
        });
        // Failed at its deadline, whatever it returns after it.
        if (deadline?.signal.aborted) {
          deadline = null;
          await write({ status: "PENDING", attempts: job.attempts + 1 });
          return runs;
        }
        if (res.outcome !== "reschedule") {
          if (await write({ status: "DONE" })) return runs;
          continue;
        }
        const kept = await write({
          status: "PENDING",
          attempts: 0,
          ...(res.payload
            ? { payload: res.payload as Prisma.InputJsonValue }
            : {}),
        });
        if (!kept) continue;
        at = res.runAt > at ? res.runAt : at;
        clock = at;
      }
      if (atMost < 30) return runs;
      throw new Error("the pass did not end");
    }

    const deps = () => ({
      makeModel: () => model,
      makeClient: cw.makeClient as never,
      checkpointer: memory,
      contactAuthFetch: (async () => {
        await duringAuth?.();
        return new Response(JSON.stringify({ authorized: auth.authorized }), {
          status: auth.status,
        });
      }) as unknown as typeof fetch,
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

    const opened = (id: number) =>
      cw.writes.filter((w) => w.id === id && w.call === "toggle");
    // Rounds enough to be well past the ten minutes, with something Chatwoot never lets through.
    const downForLong = () => runPass(inboxId, 0, 20);
    const alerts = () =>
      flowLogCount(suDb, {
        // flowlog-scope: tenant-wide — the subject is how many alerts an outage wrote.
        where: { tenantId, stage: "dead_letter", level: "error" },
      });
    const reply = (extra: Record<string, unknown> = {}) => ({
      id: 990_900 + ++conv,
      content: "Tem sim.",
      message_type: 1,
      private: false,
      sender: { id: BOT_A, type: "agent_bot" },
      ...extra,
    });
    // Posted with a person's token by a system that says so.
    const NOTICE = {
      sender: { id: 5, type: "user" },
      content_attributes: { fazer_ai_platform_sent: true },
    };
    const answered = (id: number, extra: Record<string, unknown> = {}) =>
      cw.messages.set(id, [...(cw.messages.get(id) ?? []), reply(extra)]);
    const factsOf = (id: number) =>
      suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: id },
        select: {
          cutAfterAction: true,
          openedForTeamMessageId: true,
          settledMessageId: true,
        },
      });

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
        answers: true,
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
        answers: true,
      });
    });

    test("a save that does not touch the switch arms nothing, and switching it on leaves what was waiting before as it was", async () => {
      await updateAgent(ctx, agentA, { name: "Ana 2" }, appDb);
      expect(await jobOf(inboxId)).toBeNull();
      const old = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: 499,
          lastInboundAt: new Date(Date.now() - 3 * 3_600_000),
        },
      });
      customerWrote(old, 499);
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: false },
      });
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      await runPass(inboxId);
      expect(cw.writes).toEqual([]);
      expect(cw.at(old).status).toBe("pending");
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
      await runPass(inboxId, 0, 1);
      expect(cw.at(fine).status).toBe("open");
      await downForLong();
      expect(cw.at(broken).status).toBe("pending");
      cw.failing.clear();
      await runPass(inboxId);
      expect(cw.at(broken).status).toBe("open");
    });

    test("one that never moves does not hold back the answers of the others", async () => {
      const broken = await held(bot(BOT_A));
      const caught = await waiting(504);
      await bind(agentB);
      cw.failing.add(broken);
      await downForLong();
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
      const before = Date.now();
      await off();
      // Only the switch's own: what it left in an inbox another agent has now, from now on.
      const payload = (await jobOf(inboxId))?.payload as
        | { answerSince: string }
        | undefined;
      expect(Date.parse(payload?.answerSince ?? "")).toBeGreaterThanOrEqual(
        before,
      );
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
        answers: true,
      });
      const mine = await held(bot(BOT_A));
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "team",
        toAgent: 1,
        answers: true,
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
        answers: true,
      });
    });

    test("a conversation Chatwoot refuses to move is said to be failing until it is moved", async () => {
      const broken = await held(bot(BOT_A));
      await held(bot(BOT_A));
      cw.failing.add(broken);
      await off();
      expect((await previewAgentStop(ctx, agentA, appDb)).failing).toBe(
        undefined,
      );
      await runPass(inboxId, 0, 1);
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "team",
        underway: true,
        failing: true,
        answers: true,
      });
      cw.failing.clear();
      await runPass(inboxId);
      expect(cw.at(broken).status).toBe("open");
      expect((await previewAgentStop(ctx, agentA, appDb)).failing).toBe(
        undefined,
      );
    });

    test("a pass whose run did not end is failing too", async () => {
      await held(bot(BOT_A));
      await off();
      await suDb.schedulerJob.updateMany({
        where: { kind: "HELD_CONVERSATIONS", tenantId: ctx.tenantId ?? 0n },
        data: { attempts: 1 },
      });
      expect((await previewAgentStop(ctx, agentA, appDb)).failing).toBe(true);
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

    test("a bind that commits while the deleted agent's bot is being taken off keeps its own", async () => {
      await deleteAgent(ctx, agentA, appDb);
      cw.onAttach(async () => {
        cw.onAttach(null);
        await bind(agentB);
      });
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBe(BOT_B);
    });

    test("a bind still open while the whole pass takes the bot off gets it back as it commits", async () => {
      await deleteAgent(ctx, agentA, appDb);
      const seen: Array<number | null | undefined> = [];
      cw.onAttach(async () => {
        cw.onAttach(null);
        await runPass(inboxId);
        seen.push(cw.attached.get(INBOX));
      });
      await bind(agentB);
      await runPass(inboxId);
      expect([...seen, cw.attached.get(INBOX)]).toEqual([null, BOT_B]);
    });

    test("another agent bound right after a deletion, before the bot is taken off: no question about a bot from outside", async () => {
      await deleteAgent(ctx, agentA, appDb);
      expect(cw.attached.get(INBOX)).toBe(BOT_A);
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.attached.get(INBOX)).toBe(BOT_B);
    });

    test("a bot deleted in Chatwoot and made again: what the copy has under the old number is counted and moved", async () => {
      const id = await held(bot(BOT_A));
      const again = BOT_A + 50;
      await ensureAgentBot(
        tenantId,
        instanceId,
        agentA,
        "Ana",
        {
          listAgentBots: async () => [],
          createAgentBot: async () => ({
            id: again,
            access_token: `BOT-${again}`,
            secret: "S",
          }),
        } as never,
        { base: appDb, webhookBaseUrl: "https://agents.heldjob.example" },
      );
      cw.move(id, { assigneeType: null, assigneeId: null });
      cw.attached.set(INBOX, again);
      expect((await previewAgentStop(ctx, agentA, appDb)).count).toBe(1);
      await off();
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    test("a message a change caught in a conversation nobody holds is answered by the new agent", async () => {
      const id = await held(
        { type: null, id: null },
        { extra: { lastInboundMessageId: 507, lastInboundAt: new Date() } },
      );
      customerWrote(id, 507);
      await bind(agentB);
      await runPass(inboxId);
      expect(sends().map((w) => [w.id, w.as])).toEqual([[id, `BOT-${BOT_B}`]]);
    });

    test("the new agent fails every time: after the last pass the team gets the conversation, told by the bot", async () => {
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 506, lastInboundAt: new Date() },
      });
      customerWrote(caught, 506);
      await bind(agentB);
      modelDown = true;
      await runPass(inboxId);
      // Within the ten minutes. The last look comes after them, and asks nobody but the team.
      expect(turns).toBe(4);
      expect(opened(caught)).toHaveLength(1);
      expect(cw.notes.map((n) => n.content)).toEqual([OVERDUE_NOTE]);
      expect(cw.at(caught)).toMatchObject({ status: "open", assigneeId: null });
      expect(cw.writes.at(-1)).toMatchObject({ as: `BOT-${BOT_B}` });
      expect(sends()).toEqual([]);
    });

    // The queue took longer than the ten minutes to get to the answer.
    const lateBy = async (minutes: number) => {
      await runPass(inboxId, 0, 1);
      clock = new Date(Date.now() + minutes * 60_000);
    };
    const waiting = async (messageId: number, holder = bot(BOT_A)) => {
      const id = await held(holder, {
        extra: { lastInboundMessageId: messageId, lastInboundAt: new Date() },
      });
      customerWrote(id, messageId);
      return id;
    };

    test("a queue that takes longer than the ten minutes does not stretch them: the team gets it, once, with a note", async () => {
      const id = await waiting(520);
      const other = await waiting(521);
      await bind(agentB);
      await lateBy(11);
      // Another one keeps the passes going.
      cw.failing.add(other);
      await downForLong();
      expect(turns).toBe(0);
      expect(cw.at(id).status).toBe("open");
      expect(opened(id)).toHaveLength(1);
      expect(cw.notes).toEqual([{ id, content: OVERDUE_NOTE }]);
    });

    test("the run's deadline ends the turn: nothing is sent or opened, the next conversation is not looked at, and the next run answers", async () => {
      const ids = [await waiting(531), await waiting(532)];
      await bind(agentB);
      deadline = new AbortController();
      const cut = deadline;
      // The provider ignores the signal and answers anyway.
      const readAfter: number[] = [];
      duringModel = async () => {
        cut.abort(new Error("deadline exceeded"));
        cw.onRead(async (id) => {
          readAfter.push(id);
        });
      };
      await runPass(inboxId);
      cw.onRead(null);
      expect(turns).toBe(1);
      expect(readAfter).not.toContain(ids[1]);
      expect(sends()).toEqual([]);
      expect(ids.flatMap(opened)).toEqual([]);
      duringModel = null;
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual(ids);
      expect(cw.notes).toEqual([]);
    });

    // The closed schedule silenced the message, which reads as handled, and promised it something.
    const promised = async (
      messageId: number,
      openForTeam: boolean,
      by: { holder: Holder; agent: bigint } = {
        holder: bot(BOT_A),
        agent: agentA,
      },
    ) => {
      const id = await held(by.holder, {
        extra: {
          lastInboundMessageId: messageId,
          lastHandledMessageId: messageId,
          lastInboundAt: new Date(Date.now() - 60 * 60_000),
        },
      });
      customerWrote(id, messageId);
      const threadId = `heldjob-${process.pid}-${id}`;
      await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "RESUME_AT_OPENING",
          dedupeKey: openForTeam
            ? openForTeamDedupeKey(threadId)
            : resumeDedupeKey(threadId),
          runAt: new Date(Date.now() + 60 * 60_000),
          payload: {
            threadId,
            agentId: String(by.agent),
            sinceMessageId: messageId,
            ...(openForTeam ? { openForTeam: true } : {}),
          },
        },
      });
      return id;
    };

    for (const openForTeam of [false, true])
      test(`a message from the closed hours, waiting for ${openForTeam ? "the retry of its opening" : "the answer at the opening"}: a change of agent opens it for the team, and the number says so`, async () => {
        const id = await promised(530, openForTeam);
        const settled = await held(bot(BOT_A), {
          extra: {
            lastInboundMessageId: 531,
            lastHandledMessageId: 531,
            lastInboundAt: new Date(Date.now() - 60 * 60_000),
          },
        });
        expect(
          await previewInboxChange(ctx, inboxId, agentB, appDb),
        ).toMatchObject({ count: 1, goesTo: "team", toAgent: 1 });
        await bind(agentB);
        await runPass(inboxId);
        expect(cw.at(id)).toMatchObject({ status: "open", assigneeId: null });
        expect(cw.at(settled)).toMatchObject({
          status: "pending",
          assigneeId: BOT_B,
        });
        expect(turns).toBe(0);
      });

    test("a promise in a conversation nobody holds is opened too; the new agent's own promise is kept", async () => {
      const nobody: Holder = { type: null, id: null };
      const id = await promised(532, false, { holder: nobody, agent: agentA });
      // Written again since, and not read yet: still one conversation in the number.
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastHandledMessageId: 531 },
      });
      const kept = await promised(533, false, {
        holder: nobody,
        agent: agentB,
      });
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(id)).toMatchObject({ status: "open", assigneeId: null });
      expect(cw.at(kept).status).toBe("pending");
      expect(turns).toBe(0);
    });

    test("a queue that is late, but not by ten minutes: the new agent answers", async () => {
      const id = await waiting(522);
      await bind(agentB);
      await lateBy(9);
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([id]);
      expect(cw.notes).toEqual([]);
    });

    test("another change does not give an old message ten minutes more", async () => {
      const id = await waiting(523);
      await bind(agentB);
      await runPass(inboxId, 0, 1);
      const job = await jobOf(inboxId);
      const ago = (m: number) => new Date(Date.now() - m * 60_000);
      await suDb.schedulerJob.update({
        where: { id: job?.id },
        data: {
          payload: {
            ...(job?.payload as Prisma.JsonObject),
            answerSince: ago(11).toISOString(),
          },
        },
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastInboundAt: ago(12) },
      });
      const recent = await waiting(524, bot(BOT_B));
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
      expect(sends().map((w) => w.id)).toEqual([recent]);
    });

    for (const [who, meanwhile, end] of [
      [
        "the agent answered",
        async (id: number) => answered(id),
        { status: "pending", assigneeId: BOT_B },
      ],
      [
        "a person took it",
        async (id: number) =>
          cw.move(id, { status: "open", assigneeType: "User", assigneeId: 5 }),
        { status: "open", assigneeId: 5 },
      ],
    ] as const)
      test(`out of time, and ${who} right before the opening: it is not opened, and there is no note`, async () => {
        const id = await waiting(525, bot(BOT_B));
        await bind(agentB);
        await lateBy(11);
        // The look reads it, the opening reads it twice, and then writes.
        let reads = 0;
        cw.onRead(async (read) => {
          if (read === id && ++reads === 3) await meanwhile(id);
        });
        await runPass(inboxId);
        expect(reads).toBeGreaterThan(3);
        expect(cw.at(id)).toMatchObject(end);
        expect(opened(id)).toEqual([]);
        expect(cw.notes).toEqual([]);
      });

    test("the answer that could not be sent leaves the message claimed: in the end the team gets it", async () => {
      const id = await waiting(526);
      await bind(agentB);
      cw.onSend(async () => {
        throw new Error("chatwoot is down");
      });
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
      expect(opened(id)).toHaveLength(1);
    });

    test("a cut turn whose answer could not be sent: the claim of the reply is not taken for one", async () => {
      const id = await caughtTurn(530);
      changeAt(1);
      await turnOfA(id, 530);
      cw.onSend(async () => {
        throw new Error("chatwoot is down");
      });
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
      expect(opened(id)).toHaveLength(1);
    });

    test("a cut turn whose message a gate marked as handled: the new agent answers it all the same", async () => {
      const id = await caughtTurn(533);
      changeAt(1);
      await turnOfA(id, 533);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastHandledMessageId: 533 },
      });
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([id]);
      expect(cw.at(id).status).toBe("pending");
    });

    test("a flush that ran while the agent was off, and the agent on again before the pass: it answers", async () => {
      const id = await caughtTurn(540);
      await off();
      await turnOfA(id, 540);
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      await runPass(inboxId);
      expect(sends().map((w) => [w.id, w.as])).toEqual([[id, `BOT-${BOT_A}`]]);
    });

    test("a message dropped with no record at all, marked as handled after the agent's turn to answer: the team gets it", async () => {
      await bind(agentB);
      await runPass(inboxId, 0, 2);
      const id = await held(bot(BOT_B), {
        extra: {
          lastInboundMessageId: 541,
          lastHandledMessageId: 541,
          // Before the change, by Chatwoot's clock.
          lastInboundAt: new Date(Date.now() - 60_000),
        },
      });
      customerWrote(id, 541);
      await runPass(inboxId);
      expect(turns).toBe(0);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes).toEqual([{ id, content: OVERDUE_NOTE }]);
    });

    test("opened for being out of time, and given back while the pass goes on: it is not opened again", async () => {
      const id = await waiting(531);
      const stuck = await held(bot(BOT_A));
      await bind(agentB);
      cw.failing.add(stuck);
      await lateBy(11);
      await downForLong();
      const back = {
        status: "pending",
        assigneeType: "AgentBot" as const,
        assigneeId: BOT_B,
      };
      cw.move(id, back);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: back,
      });
      await downForLong();
      expect(cw.at(id).status).toBe("pending");
      expect(cw.notes).toHaveLength(1);
    });

    test("no inbox of its own, or only watching another's: the switch is not said to open anything", async () => {
      await bind(agentB);
      await runPass(inboxId);
      expect((await previewAgentStop(ctx, agentB, appDb)).answers).toBe(true);
      const none = await previewAgentStop(ctx, agentA, appDb);
      expect(none.answers).toBeUndefined();
      await suDb.inboxObserver.create({
        data: { tenantId, inboxId, agentId: agentA, attachedAt: new Date() },
      });
      expect(await previewAgentStop(ctx, agentA, appDb)).toEqual(none);
      await off();
      expect((await jobOf(inboxId))?.status).toBe("DONE");
    });

    test("nobody's, with a customer waiting since long before the change: the team gets it, and the number says so", async () => {
      const id = await held(
        { type: null, id: null },
        {
          extra: {
            lastInboundMessageId: 527,
            lastInboundAt: new Date(Date.now() - 3 * 3_600_000),
          },
        },
      );
      customerWrote(id, 527);
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(turns).toBe(0);
      expect(cw.at(id).status).toBe("open");
    });

    test("the agent changed again before it answered: the one the inbox has now answers, once", async () => {
      const id = await waiting(528);
      await bind(agentB);
      await runPass(inboxId, 0, 1);
      cw.attached.set(INBOX + 90, BOT_A);
      await bind(agentA);
      await runPass(inboxId);
      expect(sends().map((w) => [w.id, w.as])).toEqual([[id, `BOT-${BOT_A}`]]);
    });

    test("the new agent switched off before it answered: the team gets it", async () => {
      const id = await waiting(529);
      await bind(agentB);
      await runPass(inboxId, 0, 1);
      await updateAgent(ctx, agentB, { enabled: false }, appDb);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
    });

    test("one that keeps changing while it is moved is left for the next pass, not forgotten", async () => {
      const id = await held(bot(BOT_A));
      await off();
      let flips = 0;
      cw.onRead(async (read) => {
        if (read === id && cw.at(id).status === "snoozed")
          cw.move(id, { status: "pending" });
      });
      cw.onBeforeWrite((written) => {
        if (written === id && flips++ < 2) cw.move(id, { status: "snoozed" });
      });
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    test("a change to an agent in test: it takes the conversations it was activated in, and the number says so", async () => {
      await suDb.agent.update({
        where: { id: agentB },
        data: { mode: "test" },
      });
      const active = await held(bot(BOT_A), {
        extra: { testActivatedAt: new Date() },
      });
      const other = await held(bot(BOT_A));
      const third = await held(bot(BOT_A));
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 2,
        goesTo: "team",
        toAgent: 1,
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(active)).toMatchObject({
        status: "pending",
        assigneeId: BOT_B,
      });
      for (const id of [other, third]) expect(cw.at(id).status).toBe("open");
    });

    // The late detach took the new agent's bot off, and putting it back failed.
    for (const how of ["Chatwoot down for hours", "the process gone"])
      test(`the bot taken off by a late detach, and ${how} before it is put back: it comes back`, async () => {
        await deleteAgent(ctx, agentA, appDb);
        cw.onAttach(async () => {
          cw.onAttach(null);
          await bind(agentB);
          cw.attached.set(INBOX, null);
          cw.failInboxRead(new Error("chatwoot is down"));
          throw new Error("chatwoot is down");
        });
        if (how === "the process gone") {
          // Nothing of that run is written: the row is claimed again as the bind left it.
          await heldConversationsHandler(
            (await jobOf(inboxId)) as unknown as ClaimedJob,
            appDb,
            deps(),
          );
          cw.failInboxRead(null);
        } else {
          await downForLong();
          expect(cw.attached.get(INBOX)).toBeNull();
          cw.failInboxRead(null);
        }
        await runPass(inboxId);
        expect(cw.attached.get(INBOX)).toBe(BOT_B);
      });

    test("the new agent fails once and the provider comes back: it answers, once", async () => {
      const caught = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 508, lastInboundAt: new Date() },
      });
      customerWrote(caught, 508);
      await bind(agentB);
      modelDown = true;
      await runPass(inboxId, 0, 2);
      expect(cw.at(caught).status).toBe("pending");
      modelDown = false;
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([caught]);
    });

    test("Chatwoot down while the new agent fails: the team gets the conversation once it is back", async () => {
      const caught = await held(bot(BOT_B), {
        extra: { lastInboundMessageId: 509, lastInboundAt: new Date() },
      });
      customerWrote(caught, 509);
      await bind(agentB);
      modelDown = true;
      cw.failing.add(caught);
      await downForLong();
      await downForLong();
      cw.failing.delete(caught);
      await runPass(inboxId);
      expect(cw.at(caught).status).toBe("open");
    });

    test("one that Chatwoot no longer has is not counted again", async () => {
      const gone = await held(bot(BOT_A));
      const broken = await held(bot(BOT_A));
      await off();
      cw.failing.add(gone);
      cw.failing.add(broken);
      await downForLong();
      cw.failing.delete(gone);
      cw.gone.add(gone);
      await downForLong();
      expect((await previewAgentStop(ctx, agentA, appDb)).count).toBe(1);
    });

    test("a change of agent, and one Chatwoot no longer has: it is let go, and the job ends", async () => {
      const id = await held(bot(BOT_A));
      cw.gone.add(id);
      await bind(agentB);
      const before = await alerts();
      await runPass(inboxId);
      expect((await jobOf(inboxId))?.status).toBe("DONE");
      expect(
        await suDb.conversation.findFirst({
          where: { tenantId, chatwootConversationId: id },
          select: { status: true },
        }),
      ).toEqual({ status: "resolved" });
      expect(await alerts()).toBe(before);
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

    test("refused by a gate set not to hand over: nobody answered, so the team gets it all the same", async () => {
      const caught = await caughtNow(602);
      await settingsOf({ handoffEnabled: false });
      auth = { status: 200, authorized: false };
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(caught).status).toBe("open");
    });

    test("a gate that does not answer is tried again", async () => {
      const caught = await caughtNow(603);
      await settingsOf({});
      auth = { status: 500, authorized: false };
      await bind(agentB);
      await runPass(inboxId, 0, 2);
      expect(cw.at(caught).status).toBe("pending");
      auth = { status: 200, authorized: true };
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([caught]);
    });

    test("a gate that never answers: after the last pass the team gets the conversation", async () => {
      const caught = await caughtNow(608);
      await settingsOf({});
      auth = { status: 500, authorized: false };
      await bind(agentB);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(caught).status).toBe("open");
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
      await downForLong();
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
        answers: true,
      });
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
    });

    // A count that fails, by a table the pass itself does not need.
    test("an agent already off: what it kept is opened though it cannot be counted", async () => {
      const mine = await held(bot(BOT_A));
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: false },
      });
      const broken = appDb.$extends({
        query: {
          conversation: {
            count: () => Promise.reject(new Error("the count timed out")),
          },
        },
      }) as unknown as PrismaClient;
      expect(await releaseStoppedAgent(ctx, agentA, broken)).toBeNull();
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
    });

    test("an inbox whose turn hangs: the other inbox's customer is answered meanwhile", async () => {
      const wrote = (messageId: number) => ({
        lastInboundMessageId: messageId,
        lastInboundAt: new Date(Date.now() - 60_000),
      });
      const slow = await held(bot(BOT_B), { extra: wrote(711) });
      const other = await held(bot(BOT_A), {
        inbox: otherInboxId,
        extra: wrote(712),
      });
      customerWrote(slow, 711);
      customerWrote(other, 712);
      await suDb.inbox.update({
        where: { id: inboxId },
        data: { agentId: agentB },
      });
      let freeTurn!: () => void;
      const hung = new Promise<void>((r) => {
        freeTurn = r;
      });
      duringModel = (call) => (call === 1 ? hung : Promise.resolve());
      // Straight to the look, in the arming's own transaction: a drain that saw the row between the two
      // would run the release and put the look thirty seconds away.
      const due = (id: bigint) =>
        runScopedOn(appDb, ctx, async (db) => {
          await armHeldConversations(db, { tenantId, inboxId: id });
          const job = await db.schedulerJob.findFirstOrThrow({
            where: { dedupeKey: heldConversationsKey(id) },
          });
          await db.schedulerJob.update({
            where: { id: job.id },
            data: { payload: { ...(job.payload as object), phase: "look" } },
          });
        });
      const until = async (holds: () => boolean, ms = 15_000) => {
        const end = Date.now() + ms;
        while (!holds() && Date.now() < end) await Bun.sleep(20);
      };
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: other },
        data: { assigneeId: BOT_B },
      });
      cw.move(other, { assigneeType: "AgentBot", assigneeId: BOT_B });
      const was = getJobHandler("HELD_CONVERSATIONS");
      registerJobHandler("HELD_CONVERSATIONS", (job, base) =>
        heldConversationsHandler(job, base, deps()),
      );
      const runs = () => inFlightWork().byKind.HELD_CONVERSATIONS ?? 0;
      try {
        await due(inboxId);
        startScheduler({
          base: appDb,
          intervalMs: 50,
          observeIntervalMs: 60_000,
          tenantId,
        });
        await until(() => turns === 1);
        await due(otherInboxId);
        await until(() => sends().length === 1);
        expect(sends().map((w) => w.id)).toEqual([other]);
        freeTurn();
        await until(() => sends().length === 2);
        expect(sends().map((w) => w.id)).toEqual([other, slow]);
      } finally {
        freeTurn();
        stopScheduler();
        await until(() => runs() === 0);
        if (was) registerJobHandler("HELD_CONVERSATIONS", was);
        else unregisterJobHandler("HELD_CONVERSATIONS");
      }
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

    test("a message already answered, or from long before the change, is not answered now: the old one goes to the team", async () => {
      const decided = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: 502,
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
      answered(decided);
      customerWrote(old, 503);
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "team",
        toAgent: 1,
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(cw.at(decided).assigneeId).toBe(BOT_B);
      // Nobody answered it, so it is the team's to look at, quietly like the rest of the pass.
      expect(cw.at(old)).toMatchObject({ status: "open", assigneeId: null });
      expect(cw.writes.filter((w) => w.id === old).map((w) => w.as)).toEqual([
        "admin",
      ]);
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

    test("the old agent's button: an old message goes to the team, a recent one is answered by the inbox's agent", async () => {
      const wrote = (messageId: number, minutesAgo: number) => ({
        inbox: otherInboxId,
        extra: {
          lastInboundMessageId: messageId,
          lastInboundAt: new Date(Date.now() - minutesAgo * 60_000),
        },
      });
      const old = await held(bot(BOT_A), wrote(701, 60));
      const recent = await held(bot(BOT_A), wrote(702, 1));
      customerWrote(old, 701);
      customerWrote(recent, 702);
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: false },
      });
      expect(await releaseStoppedAgent(ctx, agentA, appDb)).toEqual({
        count: 1,
        goesTo: "team",
        toAgent: 1,
        answers: true,
      });
      await runPass(otherInboxId);
      expect(cw.at(old).status).toBe("open");
      expect(cw.at(recent).assigneeId).toBe(BOT_B);
      expect(sends().map((w) => [w.id, w.as])).toEqual([
        [recent, `BOT-${BOT_B}`],
      ]);
    });

    test("an agent with no bot on the account yet: the number says what the bind will do", async () => {
      await held(bot(BOT_A));
      await suDb.chatwootAgentBot.deleteMany({ where: { agentId: agentB } });
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "agent",
      });
    });

    test("the new agent outside its hours: what the change caught goes to the team", async () => {
      const caught = await caughtNow(703);
      const hours = await suDb.businessHours.create({
        data: {
          tenantId,
          name: "Nunca agora",
          timezone: "UTC",
          windows: [
            {
              day: (new Date().getUTCDay() + 3) % 7,
              start: "09:00",
              end: "10:00",
            },
          ],
        },
      });
      await suDb.agent.update({
        where: { id: agentB },
        data: { businessHoursId: hours.id },
      });
      await bind(agentB);
      await runPass(inboxId);
      expect(turns).toBe(0);
      expect(cw.at(caught).status).toBe("open");
    });

    // Agent A's closed schedule settled the message: it answers nobody but A.
    async function settledByA(messageId: number) {
      const id = await caughtNow(messageId);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { outOfHoursMessageId: messageId, outOfHoursAgentId: agentA },
      });
      return id;
    }

    test("a message the previous agent's schedule had settled is answered by the new agent", async () => {
      const id = await settledByA(704);
      await bind(agentB);
      await runPass(inboxId);
      expect(sends().map((w) => [w.id, w.as])).toEqual([[id, `BOT-${BOT_B}`]]);
    });

    test("its own agent, now only watching, leaves it to the team", async () => {
      const id = await settledByA(705);
      await suDb.agent.update({
        where: { id: agentA },
        data: { mode: "monitoring" },
      });
      await suDb.$transaction((db) =>
        armHeldConversations(db as never, { tenantId, inboxId }),
      );
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    // The previous agent's turn, with the change landing while it runs.
    async function turnOfA(
      id: number,
      messageId: number,
      signal?: AbortSignal,
    ) {
      const threadId = `${tenantId}:${instanceId}:${id}`;
      const row = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "DEBOUNCE",
          dedupeKey: debounceDedupeKey(threadId),
          status: "CLAIMED",
          runAt: new Date(),
          payload: {
            threadId,
            agentBotId: BOT_A,
            burstStartedAt: 1,
            lastMessageId: messageId,
          },
        },
      });
      return flushDebounceJob({
        job: row as unknown as ClaimedJob,
        base: appDb,
        deps: deps(),
        signal,
      });
    }
    // The bind, and as much of its pass as fits in the turn: the release, and the first try at the
    // answers, which finds the thread busy.
    const changeAt = (call: number) => {
      duringModel = async (n) => {
        if (n !== call) return;
        duringModel = null;
        await bind(agentB);
        await runPass(inboxId, 0, 2);
      };
    };
    const handledOf = async (id: number) =>
      (
        await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: id },
          select: { lastHandledMessageId: true },
        })
      ).lastHandledMessageId;
    const calling = (name: string, args: Record<string, unknown>) =>
      new AIMessage({
        content: "",
        tool_calls: [{ id: crypto.randomUUID(), name, args }],
      });
    const NOTE = { content: "Cliente pediu desconto." };
    const caughtTurn = async (messageId: number, minutesAgo = 0) => {
      const id = await held(bot(BOT_A), {
        extra: {
          lastInboundMessageId: messageId,
          lastInboundAt: new Date(Date.now() - minutesAgo * 60_000),
        },
      });
      customerWrote(id, messageId);
      return id;
    };

    for (const [what, script_, call] of [
      ["with the reply ready", [], 1],
      [
        "after a tool that only reads",
        [calling("calculator", { expression: "2+2" })],
        2,
      ],
      ["before its tool runs", [calling("private_note", NOTE)], 1],
    ] as const) {
      test(`a change of agent in the middle of a turn, ${what}: the new one answers, once`, async () => {
        const id = await caughtTurn(711);
        script = [...script_];
        changeAt(call);
        await turnOfA(id, 711);
        expect(sends()).toEqual([]);
        expect(cw.notes).toEqual([]);
        expect(await handledOf(id)).toBeNull();
        await runPass(inboxId);
        expect(sends().map((w) => [w.id, w.as])).toEqual([
          [id, `BOT-${BOT_B}`],
        ]);
        expect(await handledOf(id)).toBe(711);
      });
    }

    // The lookup of a table (docs/data-tables.md) is the only tool a table gives an agent.
    test("a change of agent after a lookup in a data table: the new one answers, with no note", async () => {
      const table = await createDataTable(
        ctx,
        { name: "Preços", columns: [{ name: "Produto", type: "text" }] },
        appDb,
      );
      try {
        const tableId = BigInt(table.id);
        await createDataTableRows(ctx, tableId, [{ Produto: "Café" }], appDb);
        await suDb.agentToolSelection.create({
          data: {
            tenantId,
            agentId: agentA,
            source: "DATA_TABLE",
            dataTableId: tableId,
            enabledTools: [],
            knowledgeBaseIds: [],
          },
        });
        const id = await caughtTurn(712);
        script = [calling("query_precos", {})];
        changeAt(2);
        const before = turns;
        await turnOfA(id, 712);
        expect(turns - before).toBe(2);
        expect(sends()).toEqual([]);
        await runPass(inboxId);
        expect(sends().map((w) => [w.id, w.as])).toEqual([
          [id, `BOT-${BOT_B}`],
        ]);
        expect(cw.at(id).status).toBe("pending");
        expect(cw.notes).toEqual([]);
      } finally {
        await suDb.dataTable.deleteMany({ where: { tenantId } });
      }
    });

    test("a change while the reply is going out: all of it goes, and the new agent does not answer again", async () => {
      const id = await caughtTurn(719);
      script = [new AIMessage("Tem vaga sim.\n\nQuer que eu reserve?")];
      cw.onSend(async () => {
        cw.onSend(null);
        await bind(agentB);
        await runPass(inboxId, 0, 2);
      });
      await turnOfA(id, 719);
      const said = sends().map((w) => [w.content, w.as]);
      expect(said).toEqual([
        ["Tem vaga sim.", `BOT-${BOT_A}`],
        ["Quer que eu reserve?", `BOT-${BOT_A}`],
      ]);
      await runPass(inboxId);
      expect(sends()).toHaveLength(2);
      expect(cw.at(id).assigneeId).toBe(BOT_B);
    });

    test("the turn was on a message from long before: the team has it, and nobody answers over them", async () => {
      const id = await caughtTurn(712, 30);
      changeAt(1);
      await turnOfA(id, 712);
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
      expect(sends()).toEqual([]);
    });

    test("a cut turn on an old message, before the pass got to it: it waited too long, so the team gets it", async () => {
      const id = await caughtTurn(720, 30);
      duringModel = async () => {
        duringModel = null;
        await bind(agentB);
        cw.move(id, { assigneeId: BOT_B });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: id },
          data: { assigneeId: BOT_B },
        });
      };
      await turnOfA(id, 720);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
    });

    test("cut twice before the pass: one that acted stays the team's, and an agent on again answers its own", async () => {
      const id = await caughtTurn(721);
      const cut = (how: { acted: boolean; silenced: boolean }) =>
        runScopedOn(appDb, ctx, (db) =>
          passCutTurnOn(db, {
            tenantId,
            instanceId,
            conversationId: id,
            agentId: agentA,
            ...how,
          }),
        );
      const owed = async () => (await factsOf(id)).cutAfterAction;
      expect(await cut({ acted: false, silenced: false })).toBeNull();
      expect(await jobOf(inboxId)).toBeNull();
      // Its switch stopped the turn, and it is on by the time this is asked.
      expect(await cut({ acted: false, silenced: true })).toBeNull();
      expect(await jobOf(inboxId)).not.toBeNull();
      expect(await owed()).toBe(false);
      await bind(agentB);
      expect(await cut({ acted: true, silenced: false })).toBe("owed");
      expect(await cut({ acted: false, silenced: false })).toBe("owed");
      expect(await owed()).toBe(true);
    });

    test("switched off in the middle of a turn that had acted: the team is told in a note", async () => {
      const id = await caughtTurn(717);
      script = [calling("private_note", NOTE)];
      duringModel = async (n) => {
        if (n !== 2) return;
        await off();
        await runPass(inboxId);
      };
      await turnOfA(id, 717);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes.at(-1)?.content).toBe(CUT_TURN_NOTE);
    });

    test("deleted in the middle of a turn that had acted: the team is told in a note, with no bot left to sign it", async () => {
      const id = await caughtTurn(719);
      script = [calling("private_note", NOTE)];
      duringModel = async (n) => {
        if (n !== 2) return;
        await deleteAgent(ctx, agentA, appDb);
      };
      await turnOfA(id, 719);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes.map((n) => n.content)).toEqual([
        NOTE.content,
        CUT_TURN_NOTE,
      ]);
    });

    test("off and on again in the middle of a turn: the same agent answers", async () => {
      const id = await caughtTurn(718);
      duringModel = async () => {
        duringModel = null;
        await off();
      };
      await turnOfA(id, 718);
      expect(sends()).toEqual([]);
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      await runPass(inboxId);
      expect(sends().map((w) => w.as)).toEqual([`BOT-${BOT_A}`]);
    });

    for (const [what, failing] of [
      ["", false],
      [" and then failed", true],
    ] as const) {
      test(`a change in the middle of a turn that had already acted${what}: the team gets it, with a note, and nothing runs again`, async () => {
        const id = await caughtTurn(713);
        script = [calling("private_note", NOTE)];
        changeAt(2);
        const change = duringModel;
        duringModel = async (n) => {
          await change?.(n);
          modelDown = failing && n === 2;
        };
        const turn = turnOfA(id, 713);
        if (failing) await expect(turn).rejects.toThrow("provider error");
        else await turn;
        modelDown = false;
        const spent = turns;
        await runPass(inboxId);
        expect(turns).toBe(spent);
        expect(sends()).toEqual([]);
        expect(cw.at(id)).toMatchObject({ status: "open", assigneeId: null });
        // Opened as the bot of the agent that answers it now, so the team is told.
        expect(cw.writes.at(-1)).toMatchObject({
          call: "toggle",
          as: `BOT-${BOT_B}`,
        });
        // The tool's note, once, and the one that says the turn was cut.
        expect(cw.notes.map((n) => n.content)).toEqual([
          NOTE.content,
          CUT_TURN_NOTE,
        ]);
      });
    }

    for (const holder of [BOT_A, BOT_B])
      test(`a turn that had acted and failed, tried again before the pass (held by bot ${holder}): the team gets it, with one note`, async () => {
        const id = await caughtTurn(722);
        script = [calling("private_note", NOTE)];
        duringModel = async (n) => {
          if (n !== 2) return;
          await bind(agentB);
          modelDown = true;
        };
        await expect(turnOfA(id, 722)).rejects.toThrow("provider error");
        modelDown = false;
        const spent = turns;
        await suDb.schedulerJob.deleteMany({
          where: { tenantId, kind: "DEBOUNCE" },
        });
        cw.move(id, { assigneeId: holder });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: id },
          data: { assigneeId: holder },
        });
        await turnOfA(id, 722);
        // Opened here: given back before the pass, it is not opened for that turn again.
        expect((await factsOf(id)).cutAfterAction).toBe(false);
        await runPass(inboxId);
        expect(turns).toBe(spent);
        expect(sends()).toEqual([]);
        expect(cw.at(id).status).toBe("open");
        expect(cw.notes.map((n) => n.content)).toEqual([
          NOTE.content,
          CUT_TURN_NOTE,
        ]);
      });

    const guardrailTrips = async () => {
      await suDb.agent.update({
        where: { id: agentA },
        data: {
          settings: {
            guardrails: {
              enabled: true,
              provider: "openai-compatible",
              model: "m",
              baseURL: "https://llm.held.example/v1",
              input: {
                enabled: true,
                action: "handoff",
                checks: { toxicity: true },
              },
              output: { enabled: false },
            },
          },
        },
      });
      script = [
        new AIMessage(
          JSON.stringify({
            violated: true,
            categories: ["toxicity"],
            rationale: "fora da política",
          }),
        ),
      ];
    };
    test("a change while the previous agent's input guardrail sends the message to a person: the new one answers", async () => {
      const id = await caughtTurn(723);
      await guardrailTrips();
      changeAt(1);
      await turnOfA(id, 723);
      expect(cw.at(id).assigneeId).toBe(BOT_B);
      expect(sends()).toEqual([]);
      expect(await handledOf(id)).toBeNull();
      await runPass(inboxId);
      expect(sends().map((w) => w.as)).toEqual([`BOT-${BOT_B}`]);
    });

    test("off and on again while the input guardrail sends the message to a person: the same agent answers", async () => {
      const id = await caughtTurn(727);
      await guardrailTrips();
      duringModel = async () => {
        duringModel = null;
        await off();
      };
      await turnOfA(id, 727);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("pending");
      await suDb.agent.update({
        where: { id: agentA },
        data: { enabled: true, settings: {} },
      });
      await runPass(inboxId);
      expect(sends().map((w) => w.as)).toEqual([`BOT-${BOT_A}`]);
    });

    test("two turns of one inbox cut at once: neither is lost", async () => {
      const ids = [await caughtTurn(724), await caughtTurn(725)];
      await suDb.inbox.update({
        where: { id: inboxId },
        data: { agentId: agentB },
      });
      // Both hold their transaction open until the other has read, or is waiting for it.
      let arrived = 0;
      await Promise.all(
        ids.map((id) =>
          runScopedOn(appDb, ctx, async (db) => {
            await db.$queryRaw`SELECT 1`;
            arrived += 1;
            while (arrived < 2) await new Promise((r) => setImmediate(r));
            await passCutTurnOn(db, {
              tenantId,
              instanceId,
              conversationId: id,
              agentId: agentA,
              acted: true,
              silenced: false,
            });
            await db.$executeRaw`SELECT pg_sleep(0.2)`;
          }),
        ),
      );
      for (const id of ids)
        expect((await factsOf(id)).cutAfterAction).toBe(true);
      await runPass(inboxId);
      for (const id of ids) expect(cw.at(id).status).toBe("open");
    });

    for (const [what, minutesAgo, silenced, ends] of [
      ["answered by the new agent", 0, null, "answered"],
      ["too old, opened for the team", 30, null, "team"],
      ["the agent chose not to answer it, left alone", 0, 726, "kept"],
    ] as const) {
      test(`a message only the previous route got, after the pass ended: ${what}`, async () => {
        await bind(agentB);
        await runPass(inboxId);
        const id = await caughtTurn(726, minutesAgo);
        cw.move(id, { assigneeId: BOT_B });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: id },
          data: { assigneeId: BOT_B, settledMessageId: silenced },
        });
        await runScopedOn(appDb, ctx, (db) =>
          armHeldConversations(db, { tenantId, inboxId }),
        );
        await runPass(inboxId);
        expect(sends()).toHaveLength(ends === "answered" ? 1 : 0);
        expect(cw.at(id).status).toBe(ends === "team" ? "open" : "pending");
      });
    }

    test("a turn that had acted, and Chatwoot down at the opening: it is still the team's later, never the new agent's", async () => {
      const id = await caughtTurn(714);
      script = [calling("private_note", NOTE)];
      changeAt(2);
      await turnOfA(id, 714);
      const spent = turns;
      cw.failing.add(id);
      await downForLong();
      expect(turns).toBe(spent);
      cw.failing.delete(id);
      await runPass(inboxId);
      expect(turns).toBe(spent);
      expect(cw.at(id).status).toBe("open");
    });

    const SILENT = { reason: "acknowledged", detail: "agradeceu" };
    const nobody: Holder = { type: null, id: null };
    const caughtBy = async (holder: Holder, messageId: number) => {
      const id = await held(holder, {
        extra: { lastInboundMessageId: messageId, lastInboundAt: new Date() },
      });
      // Only our copy can lack the number: Chatwoot always knows which bot it is.
      if (holder.type !== null) cw.move(id, { assigneeId: BOT_A });
      customerWrote(id, messageId);
      return id;
    };
    for (const holder of [nobody, { type: "AgentBot", id: null } as Holder]) {
      const who = holder.type ?? "nobody";
      test(`a change of agent in the middle of a turn, in a conversation held by ${who} with no id: the new one answers`, async () => {
        const id = await caughtBy(holder, 731);
        duringModel = async () => {
          duringModel = null;
          await bind(agentB);
          await off();
        };
        await turnOfA(id, 731);
        expect(sends()).toEqual([]);
        await runPass(inboxId);
        expect(sends().map((w) => [w.id, w.as])).toEqual([
          [id, `BOT-${BOT_B}`],
        ]);
      });

      test(`off and on in the middle of a turn, in a conversation held by ${who} with no id: the same agent answers`, async () => {
        const id = await caughtBy(holder, 732);
        duringModel = async () => {
          duringModel = null;
          await off();
        };
        await turnOfA(id, 732);
        await updateAgent(ctx, agentA, { enabled: true }, appDb);
        await runPass(inboxId);
        expect(sends().map((w) => w.as)).toEqual([`BOT-${BOT_A}`]);
      });

      test(`a cut turn in a conversation held by ${who} with no id, and the new agent only watches by then: the team gets it`, async () => {
        const id = await caughtBy(holder, 733);
        duringModel = async () => {
          duringModel = null;
          await bind(agentB);
          await off();
        };
        await turnOfA(id, 733);
        await suDb.agent.update({
          where: { id: agentB },
          data: { mode: "monitoring" },
        });
        await runPass(inboxId);
        expect(sends()).toEqual([]);
        expect(cw.at(id).status).toBe("open");
      });
    }

    test("a cut turn whose new agent has a gate that does not answer is still owed, and in the end the team's", async () => {
      const id = await caughtNow(739);
      changeAt(1);
      await turnOfA(id, 739);
      await settingsOf({});
      auth = { status: 500, authorized: false };
      await runPass(inboxId, 0, 2);
      expect(cw.at(id).status).toBe("pending");
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    test("the new agent decides not to reply to a cut turn: it is not asked again by the passes another conversation keeps going", async () => {
      const id = await caughtTurn(734);
      // Answered before, or the silence itself opens the conversation.
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastRepliedMessageId: 700 },
      });
      changeAt(1);
      await turnOfA(id, 734);
      const stuck = await held(bot(BOT_A));
      cw.failing.add(stuck);
      const before = turns;
      script = [
        calling("private_note", NOTE),
        calling("skip_reply", SILENT),
        new AIMessage(""),
      ];
      await downForLong();
      expect(turns).toBe(before + 3);
      expect(cw.notes.map((n) => n.content)).toEqual([NOTE.content]);
      expect(sends()).toEqual([]);
    });

    test("a cut turn whose answer fails is still owed, and in the end the team's", async () => {
      const id = await caughtTurn(735);
      changeAt(1);
      await turnOfA(id, 735);
      modelDown = true;
      await runPass(inboxId, 0, 2);
      expect(cw.at(id).status).toBe("pending");
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    // The last look, over a message that every mark of ours says is settled.
    const settledInOurMarks = async (messageId: number) => {
      await bind(agentB);
      await runPass(inboxId, 0, 2);
      const id = await held(bot(BOT_B), {
        extra: {
          lastInboundMessageId: messageId,
          lastHandledMessageId: messageId,
          lastRepliedMessageId: messageId,
          lastInboundAt: new Date(),
        },
      });
      customerWrote(id, messageId);
      return id;
    };
    for (const [what, extra, ends] of [
      ["a delivered reply", {}, "pending"],
      ["a person's reply", { sender: { id: 5, type: "user" } }, "pending"],
      ["a notice a system posted as a user", NOTICE, "open"],
      ["a reply that was not delivered", { status: "failed" }, "open"],
      ["a private note", { private: true }, "open"],
      ["an activity line", { message_type: 2, sender: null }, "open"],
      ["Chatwoot's own greeting", { message_type: 3, sender: null }, "open"],
      ["a reaction", { content_attributes: { is_reaction: true } }, "open"],
    ] as const)
      test(`after the customer's message, only ${what}: the conversation ends ${ends}`, async () => {
        const id = await settledInOurMarks(801);
        answered(id, extra);
        await runPass(inboxId);
        expect(cw.at(id).status).toBe(ends);
        expect(cw.notes).toHaveLength(ends === "open" ? 1 : 0);
      });

    test("the agent chose not to answer: not opened for that message, and opened for the next one nobody answers", async () => {
      const id = await waiting(802);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastRepliedMessageId: 700 },
      });
      script = [calling("skip_reply", SILENT), new AIMessage("")];
      await bind(agentB);
      await runPass(inboxId);
      expect((await factsOf(id)).settledMessageId).toBe(802);
      expect(cw.at(id).status).toBe("pending");
      cw.messages.get(id)?.push({
        id: 803,
        content: "e amanhã?",
        message_type: 0,
        private: false,
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: {
          lastInboundMessageId: 803,
          lastHandledMessageId: 803,
          lastInboundAt: new Date(),
        },
      });
      modelDown = true;
      await runScopedOn(appDb, ctx, (db) =>
        armHeldConversations(db, { tenantId, inboxId }),
      );
      clock = new Date(0);
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
    });

    for (const apart of [false, true])
      test(`near a change, the customer writes and then reacts${apart ? ", in a turn of its own" : ""}, and the agent chooses not to answer: not asked again, not opened`, async () => {
        await off();
        await updateAgent(ctx, agentA, { enabled: true }, appDb);
        const id = await caughtTurn(806);
        await spokenBefore();
        const silence = () => [
          calling("skip_reply", SILENT),
          new AIMessage(""),
        ];
        if (apart) {
          script = silence();
          await turnOfA(id, 806);
          await suDb.schedulerJob.deleteMany({
            where: { tenantId, kind: "DEBOUNCE" },
          });
        }
        cw.messages.get(id)?.push({
          id: 807,
          content: "👍",
          message_type: 0,
          private: false,
          content_attributes: { is_reaction: true },
        });
        script = silence();
        const before = turns;
        await turnOfA(id, 807);
        expect(turns).toBe(before + 2);
        expect((await factsOf(id)).settledMessageId).toBe(806);
        await runPass(inboxId);
        expect(turns).toBe(before + 2);
        expect(cw.at(id).status).toBe("pending");
        expect(cw.notes).toEqual([]);
      });

    test("a claimed reply that never went out, and then only a reaction the agent chooses not to answer: the customer is still answered", async () => {
      await off();
      await updateAgent(ctx, agentA, { enabled: true }, appDb);
      const id = await caughtTurn(808);
      await spokenBefore();
      const { id: conversationDbId } = await suDb.conversation.findFirstOrThrow(
        {
          where: { tenantId, chatwootConversationId: id },
          select: { id: true },
        },
      );
      const claim = await claimReplyBurst({
        tenantId,
        conversationDbId,
        toMessageId: 808,
        messageIds: [808],
        initiatedBy: "automatic",
        maxHandledAllowed: 807,
        base: appDb,
      });
      expect(claim.won).toBe(true);
      cw.messages.get(id)?.push({
        id: 809,
        content: "👍",
        message_type: 0,
        private: false,
        content_attributes: { is_reaction: true },
      });
      script = [calling("skip_reply", SILENT), new AIMessage("")];
      const before = turns;
      await turnOfA(id, 809);
      expect(turns).toBe(before + 2);
      expect((await factsOf(id)).settledMessageId).toBeNull();
      expect(sends()).toEqual([]);
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([id]);
    });

    test("a turn still running at the ten minutes: it waits ten more, and then the team gets it", async () => {
      const id = await settledInOurMarks(804);
      const thread = resolveGraphThreadId(
        tenantId,
        instanceId,
        id,
        310_000 + id,
      );
      markFlushHold(thread);
      try {
        clock = new Date(Date.now() + 11 * 60_000);
        await runPass(inboxId, 0, 2);
        expect(cw.at(id).status).toBe("pending");
        await runPass(inboxId);
      } finally {
        clearFlushHold(thread);
      }
      expect(cw.at(id).status).toBe("open");
      expect(clock.getTime() - Date.now()).toBeGreaterThan(18 * 60_000);
    });

    test("the same message, with the pass armed again after the team gave the conversation back: no second opening, no second note", async () => {
      const id = await settledInOurMarks(805);
      await runPass(inboxId);
      expect(cw.notes).toHaveLength(1);
      const back = {
        status: "pending",
        assigneeType: "AgentBot" as const,
        assigneeId: BOT_B,
      };
      cw.move(id, back);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: back,
      });
      clock = new Date(0);
      cw.attached.set(INBOX + 90, BOT_A);
      await bind(agentA);
      await runPass(inboxId);
      expect(opened(id)).toHaveLength(1);
      expect(cw.notes).toHaveLength(1);
    });

    test("a message from right after the change has its own ten minutes, not the change's", async () => {
      await bind(agentB);
      const wrote = Date.now() + 4 * 60_000;
      const id = await held(bot(BOT_B), {
        extra: { lastInboundMessageId: 808, lastInboundAt: new Date(wrote) },
      });
      customerWrote(id, 808);
      modelDown = true;
      let at = 0;
      cw.onBeforeWrite(() => {
        at = clock.getTime();
      });
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
      expect(at).toBeGreaterThanOrEqual(wrote + 10 * 60_000);
      expect(at).toBeLessThan(wrote + 12 * 60_000);
    });

    // Conversations of the new agent with a message so many minutes after the change, a model that takes
    // `turnMin` to fail on each turn, and the minute each opening was asked for. `until` is a second
    // change, so many minutes later, written on the row.
    const failingTurns = async (
      messagesAt: number[],
      turnMin: number,
      until?: number,
    ) => {
      await bind(agentB);
      const job = await jobOf(inboxId);
      const payload = job?.payload as Record<string, string>;
      const start = Date.parse(payload.answerSince ?? "");
      const minutes = (at: number) => (at - start) / 60_000;
      if (until !== undefined)
        await suDb.schedulerJob.update({
          where: { id: job?.id },
          data: {
            payload: {
              ...payload,
              answerUntil: new Date(start + until * 60_000).toISOString(),
            },
          },
        });
      const ids: number[] = [];
      for (const [i, min] of messagesAt.entries()) {
        const id = await held(bot(BOT_B), {
          extra: {
            lastInboundMessageId: 820 + i,
            lastInboundAt: new Date(start + min * 60_000),
          },
        });
        customerWrote(id, 820 + i);
        ids.push(id);
      }
      modelDown = true;
      duringModel = async () => {
        took += turnMin * 60_000;
      };
      const asked = new Map<number, number[]>();
      cw.onBeforeWrite((id) => {
        asked.set(id, [
          ...(asked.get(id) ?? []),
          minutes(clock.getTime() + took),
        ]);
      });
      const before = await alerts();
      return {
        ids,
        asked: (id: number | undefined) => asked.get(id ?? 0) ?? [],
        told: async () => (await alerts()) - before,
        minute: () => minutes(clock.getTime()),
      };
    };

    for (const turnMin of [0, 0.3, 2, 2.5])
      for (const refused of [false, true])
        test(`a model that takes ${turnMin} min to fail every time${refused ? ", beside a conversation Chatwoot refuses" : ""}: opened as the ten minutes end`, async () => {
          // Written seconds after the change, so its ten minutes end after the pass's last look.
          const t = await failingTurns([0.05], turnMin);
          if (refused) {
            const other = await held(bot(BOT_B), {
              extra: { lastInboundMessageId: 830, lastInboundAt: new Date() },
            });
            cw.failing.add(other);
          }
          await runPass(inboxId, 0, 20);
          const [at] = t.asked(t.ids[0]);
          expect(at).toBeGreaterThanOrEqual(10);
          // The turn that was running when they ended, and one more round.
          expect(at).toBeLessThan(11.1 + turnMin);
          expect(cw.notes).toHaveLength(1);
        });

    for (const [how, messagesAt, turnMin, until] of [
      ["one change", [0, 2, 4.9], 0.3, undefined],
      ["two changes", [0, 14], 0.7, 9],
      ["two changes, slow turns", [0, 14], 2, 9],
    ] as const)
      test(`only the model fails, for longer than ten minutes (${how}): no alert says it was Chatwoot`, async () => {
        const t = await failingTurns([...messagesAt], turnMin, until);
        await runPass(inboxId, 0, 29);
        for (const id of t.ids) expect(cw.at(id).status).toBe("open");
        expect(await t.told()).toBe(0);
      });

    test("Chatwoot refuses one conversation while the model fails for another: still one alert", async () => {
      const t = await failingTurns([0, 0], 0.3);
      cw.failing.add(t.ids[0] ?? 0);
      await runPass(inboxId, 0, 20);
      expect(cw.at(t.ids[1] ?? 0).status).toBe("open");
      expect(await t.told()).toBe(1);
    });

    // Whether what the model was last given has the tool's result in it.
    const readsResult = () => prompts.at(-1)?.includes("HTTP 200") ?? false;
    // The inbox's agent calls an HTTP tool, and then the model fails every time, or goes on with `next`.
    // It asks for the tool only while the result is not in what it reads, as a real one does.
    const toolThenFailure = async (
      ackMessage: string | null,
      o: { method?: "GET" | "POST"; next?: AIMessage[] } = {},
    ) => {
      const tool = await suDb.toolDefinition.create({
        data: {
          tenantId,
          name: "reserva_lenta",
          label: "Reserva",
          method: o.method ?? "POST",
          urlTemplate: outboundUrl("/v1/reserva"),
          allowedHosts: [new URL(outboundUrl()).hostname],
          ackEnabled: ackMessage !== null,
          ackMessage,
        },
      });
      for (const agentId of [agentA, agentB])
        await suDb.agentToolSelection.create({
          data: {
            tenantId,
            agentId,
            source: "HTTP",
            toolDefinitionId: tool.id,
            enabledTools: [],
            knowledgeBaseIds: [],
          },
        });
      let requests = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        requests += 1;
        return Response.json({ ok: true });
      }) as unknown as typeof globalThis.fetch;
      let call = 0;
      duringModel = async () => {
        call += 1;
        modelDown = o.next === undefined && readsResult();
        if (!modelDown && (call === 1 || o.next === undefined))
          script = [
            calling(
              "reserva_lenta",
              ackMessage === null ? {} : { __wait_message: ackMessage },
            ),
            ...(o.next ?? []),
          ];
      };
      return {
        requests: () => requests,
        end: async () => {
          globalThis.fetch = realFetch;
          await suDb.toolDefinition.delete({ where: { id: tool.id } });
        },
      };
    };

    const WAIT = "Um momento, vou verificar.";
    const nothing = () => [new AIMessage(""), new AIMessage("")];
    // Our side spoke here before: a silence in a conversation where it never did is handed over already.
    const spokenBefore = () =>
      suDb.conversation.updateMany({
        where: { tenantId },
        data: { lastRepliedMessageId: 700 },
      });
    for (const [what, ack, how] of [
      ["says it will look, and fails", WAIT, {}],
      ["says it will look, only reads, and fails", WAIT, { method: "GET" }],
      ["says it will look, and says nothing", WAIT, { next: nothing() }],
      ["acts outside, and fails", null, {}],
      ["acts outside, and says nothing", null, { next: nothing() }],
    ] as const)
      test(`the new agent ${what}: the team gets it at once, with a note, and nobody asks again`, async () => {
        const t = await failingTurns([0], 0);
        await spokenBefore();
        const tool = await toolThenFailure(ack, how);
        try {
          await runPass(inboxId);
        } finally {
          await tool.end();
        }
        const id = t.ids[0] ?? 0;
        expect(sends().map((w) => w.content)).toEqual(ack ? [ack] : []);
        expect(tool.requests()).toBe(1);
        expect(cw.at(id).status).toBe("open");
        expect(t.asked(id)[0]).toBeLessThan(2);
        expect(cw.notes).toEqual([{ id, content: CUT_TURN_NOTE }]);
        expect(await t.told()).toBe(0);
      });

    for (const [what, swaps, ack] of [
      ["while a provider that ignores it answers", true, null],
      ["with the reply ready and not sent", true, null],
      ["with another tool asked for", true, null],
      ["with another tool asked for", false, null],
      ["while a provider that ignores it answers", true, WAIT],
      ["with the reply ready and not sent", true, WAIT],
      ["with another tool asked for", true, WAIT],
      ["with another tool asked for", false, WAIT],
    ] as const) {
      // The next agent reads the wait message as somebody's reply, so its retry would answer nothing.
      const team = swaps && ack !== null;
      test(`an agent acts outside${ack ? " and says it will look" : ""}${swaps ? ", the inbox changes agents" : ""}, and the deadline comes ${what}: ${team ? "the team gets it, with a note" : "the retry reads the result and answers, once"}`, async () => {
        const id = await caughtTurn(1901);
        const tool = await toolThenFailure(ack, {});
        const cut = new AbortController();
        const end = () => cut.abort(new Error("deadline exceeded"));
        const first = turns;
        duringModel = async (n) => {
          const acts =
            !readsResult() ||
            (n === first + 2 && what === "with another tool asked for");
          script = [
            acts
              ? calling("reserva_lenta", ack ? { __wait_message: ack } : {})
              : new AIMessage("Marcado."),
          ];
          if (n !== first + 2) return;
          if (ack) answered(id, { id: 1902, content: ack });
          if (swaps) await bind(agentB);
          // Zero milliseconds: after this answer reaches the turn, before the turn's next read ends.
          if (what.startsWith("while")) end();
          else setTimeout(end, 0);
        };
        const waits = ack ? [[id, `BOT-${BOT_A}`]] : [];
        try {
          await turnOfA(id, 1901, cut.signal);
          expect(cut.signal.aborted).toBe(true);
          expect(sends().map((w) => [w.id, w.as])).toEqual(waits);
          await suDb.schedulerJob.deleteMany({
            where: { tenantId, kind: "DEBOUNCE" },
          });
          await turnOfA(id, 1901);
          if (swaps) await runPass(inboxId);
        } finally {
          await tool.end();
        }
        expect(tool.requests()).toBe(1);
        expect(sends().map((w) => [w.id, w.as])).toEqual([
          ...waits,
          ...(team ? [] : [[id, `BOT-${swaps ? BOT_B : BOT_A}`]]),
        ]);
        expect(cw.at(id).status).toBe(team ? "open" : "pending");
        expect(cw.notes).toEqual(team ? [{ id, content: CUT_TURN_NOTE }] : []);
      });
    }

    test("the previous agent acts outside, the inbox changes agents, and /reset withdraws the turn: the team is not told of a cut turn", async () => {
      const id = await caughtTurn(1902);
      await spokenBefore();
      const tool = await toolThenFailure(null, {});
      let call = 0;
      duringModel = async () => {
        call += 1;
        script = [
          call === 1 ? calling("reserva_lenta", {}) : new AIMessage("Marcado."),
        ];
        if (call !== 2) return;
        await bind(agentB);
        await retireJobsByDedupeKey(
          tenantId,
          "DEBOUNCE",
          debounceDedupeKey(`${tenantId}:${instanceId}:${id}`),
          appDb,
        );
      };
      try {
        await turnOfA(id, 1902);
      } finally {
        await tool.end();
      }
      expect(tool.requests()).toBe(1);
      expect(sends()).toEqual([]);
      expect((await factsOf(id)).cutAfterAction).toBe(false);
    });

    for (const ending of ["fails", "says nothing"])
      test(`the new agent sends the customer a file from a tool, and then ${ending}: they were answered, so it is not opened`, async () => {
        registerToolpack({
          catalogType: "TEST_HELD_FILE_PACK",
          toolSpecs: [{ name: "pack_send_file", schema: z.object({}) }],
          build: (_sel, packCtx) => [
            tool(
              async () => {
                await packCtx.chatwoot?.client.sendMessage(
                  packCtx.chatwoot.conversationId,
                  "tabela.pdf",
                );
                packCtx.chatwoot?.onSent?.();
                return "sent";
              },
              {
                name: "pack_send_file",
                description: "delivers one file",
                schema: z.object({}),
              },
            ),
          ],
        });
        const t = await failingTurns([0], 0);
        await spokenBefore();
        const pack = await suDb.integrationInstance.create({
          data: {
            tenantId,
            catalogType: "TEST_HELD_FILE_PACK",
            name: `Arquivos ${ending}`,
            config: {},
          },
        });
        await suDb.agentToolSelection.create({
          data: {
            tenantId,
            agentId: agentB,
            source: "INTEGRATION",
            integrationInstanceId: pack.id,
            enabledTools: ["pack_send_file"],
            knowledgeBaseIds: [],
          },
        });
        const first = turns + 1;
        duringModel = async (n) => {
          modelDown = n > first && ending === "fails";
          script = [
            n === first ? calling("pack_send_file", {}) : new AIMessage(""),
          ];
        };
        await runPass(inboxId);
        expect(sends().map((w) => w.content)).toEqual(["tabela.pdf"]);
        expect(cw.at(t.ids[0] ?? 0).status).toBe("pending");
        expect(cw.notes).toEqual([]);
      });

    // The tool that is running ends, and what follows it does not start.
    for (const [when, call, ends] of [
      ["while the tool runs", 1, "the team gets it with a note"],
      ["while the model answers it", 2, "the next try answers"],
    ] as const)
      test(`the new agent acts outside and the run's deadline comes ${when}: ${ends}, and nobody acts again`, async () => {
        const t = await failingTurns([0], 0);
        await spokenBefore();
        let acted = 0;
        deadline = new AbortController();
        const cut = deadline;
        const end = () => cut.abort(new Error("deadline exceeded"));
        registerToolpack({
          catalogType: "TEST_HELD_ACT_PACK",
          toolSpecs: [{ name: "pack_book", schema: z.object({}) }],
          build: () => [
            tool(
              async () => {
                if (call === 1) end();
                acted += 1;
                return "booked";
              },
              {
                name: "pack_book",
                description: "books a time",
                schema: z.object({}),
              },
            ),
          ],
        });
        const pack = await suDb.integrationInstance.create({
          data: {
            tenantId,
            catalogType: "TEST_HELD_ACT_PACK",
            name: `Agenda ${call}`,
            config: {},
          },
        });
        await suDb.agentToolSelection.create({
          data: {
            tenantId,
            agentId: agentB,
            source: "INTEGRATION",
            integrationInstanceId: pack.id,
            enabledTools: ["pack_book"],
            knowledgeBaseIds: [],
          },
        });
        const first = turns + 1;
        duringModel = async (n) => {
          modelDown = false;
          if (call === 2 && n === first + 1) end();
          script = [
            prompts.at(-1)?.includes("booked")
              ? new AIMessage("Marcado.")
              : calling("pack_book", {}),
          ];
        };
        await runPass(inboxId);
        await runPass(inboxId);
        expect(cut.signal.aborted).toBe(true);
        expect(acted).toBe(1);
        // The call the deadline cut, and with it the one that answers.
        expect(turns - first + 1).toBe(call === 1 ? 1 : 3);
        expect(sends().map((w) => w.content)).toEqual(
          call === 1 ? [] : ["Marcado."],
        );
        expect(cw.at(t.ids[0] ?? 0).status).toBe(
          call === 1 ? "open" : "pending",
        );
        expect(cw.notes.map((n) => n.content)).toEqual(
          call === 1 ? [CUT_TURN_NOTE] : [],
        );
      });

    for (const [what, how] of [
      ["fails", {}],
      ["says nothing", { next: nothing() }],
    ] as const)
      test(`a message answered away from the pass, while it is open, and the turn acts and ${what}: nobody acts again`, async () => {
        const id = await caughtTurn(841);
        await spokenBefore();
        await runScopedOn(appDb, ctx, (db) =>
          armHeldConversations(db, { tenantId, inboxId }),
        );
        const tool = await toolThenFailure(null, how);
        try {
          await turnOfA(id, 841).catch(() => {});
          await runPass(inboxId);
        } finally {
          await tool.end();
        }
        expect(tool.requests()).toBe(1);
        expect(cw.at(id).status).toBe("open");
        expect(cw.notes).toEqual([{ id, content: CUT_TURN_NOTE }]);
      });

    test("the new agent says it will look, and its reply is blocked in silence: the team gets it", async () => {
      const t = await failingTurns([0], 0);
      await suDb.agent.update({
        where: { id: agentB },
        data: {
          settings: {
            guardrails: {
              enabled: true,
              provider: "openai-compatible",
              model: "m",
              baseURL: "https://llm.held.example/v1",
              input: { enabled: false },
              output: {
                enabled: true,
                action: "silent",
                checks: { toxicity: true },
              },
            },
          },
        },
      });
      const tool = await toolThenFailure(WAIT, {
        next: [
          new AIMessage("Tem vaga."),
          new AIMessage(
            JSON.stringify({
              violated: true,
              categories: ["toxicity"],
              rationale: "fora da política",
            }),
          ),
        ],
      });
      try {
        await runPass(inboxId);
      } finally {
        await tool.end();
      }
      const id = t.ids[0] ?? 0;
      expect(sends().map((w) => w.content)).toEqual([WAIT]);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes.at(-1)?.content).toBe(CUT_TURN_NOTE);
    });

    test("the new agent says it will look, and then chooses not to answer: not opened", async () => {
      const t = await failingTurns([0], 0);
      await spokenBefore();
      const tool = await toolThenFailure(WAIT, {
        next: [
          calling("skip_reply", { reason: "acknowledged", detail: "ok" }),
          new AIMessage(""),
        ],
      });
      try {
        await runPass(inboxId);
      } finally {
        await tool.end();
      }
      expect(cw.at(t.ids[0] ?? 0).status).toBe("pending");
      expect(cw.notes).toEqual([]);
    });

    test("the new agent only reads, and fails: it is asked again, until the ten minutes end", async () => {
      const t = await failingTurns([0], 0);
      const tool = await toolThenFailure(null, { method: "GET" });
      const before = turns;
      try {
        await runPass(inboxId);
      } finally {
        await tool.end();
      }
      // The tool's call, the failure after it, and at least one more try.
      expect(turns - before).toBeGreaterThan(2);
      expect(tool.requests()).toBe(1);
      expect(t.asked(t.ids[0])[0]).toBeGreaterThanOrEqual(10);
      expect(cw.notes.map((n) => n.content)).toEqual([OVERDUE_NOTE]);
    });

    test("the new agent fails twice before any tool, and then answers: one reply, nothing opened", async () => {
      const t = await failingTurns([0], 0);
      const before = turns;
      duringModel = async (n) => {
        modelDown = n - before < 3;
      };
      await runPass(inboxId);
      expect(sends()).toHaveLength(1);
      expect(cw.at(t.ids[0] ?? 0).status).toBe("pending");
      expect(cw.notes).toEqual([]);
    });

    test("a turn that acted and failed opens only while a pass is open, and does not move its last look", async () => {
      const id = await held(bot(BOT_A));
      const cut = (how: { silenced?: boolean; failed?: boolean }) =>
        runScopedOn(appDb, ctx, (db) =>
          passCutTurnOn(db, {
            tenantId,
            instanceId,
            conversationId: id,
            agentId: agentA,
            acted: true,
            silenced: false,
            ...how,
          }),
        );
      const owed = async () => (await factsOf(id)).cutAfterAction;
      await cut({ failed: true });
      expect(await owed()).toBe(false);
      expect(await jobOf(inboxId)).toBeNull();
      await runScopedOn(appDb, ctx, (db) =>
        armHeldConversations(db, { tenantId, inboxId, recentOnly: true }),
      );
      const setPass = (status: "DONE" | "PENDING") =>
        suDb.schedulerJob.updateMany({ where: { tenantId }, data: { status } });
      await setPass("DONE");
      await cut({ failed: true });
      expect(await owed()).toBe(false);
      await setPass("PENDING");
      const armed = (await jobOf(inboxId))?.payload;
      // Stood down for a person, who has it.
      await cut({ failed: false });
      expect(await owed()).toBe(false);
      await cut({ failed: true });
      expect(await owed()).toBe(true);
      expect((await jobOf(inboxId))?.payload).toEqual(armed ?? null);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { status: "open", cutAfterAction: false },
      });
      expect(await cut({ failed: true })).toBeNull();
      expect(await owed()).toBe(false);
    });

    for (const [what, extra, replies] of [
      ["Chatwoot's own greeting", { message_type: 3, sender: null }, 1],
      ["a notice a system posted as a user", NOTICE, 1],
      ["a reply the channel refused", { status: "failed" }, 0],
    ] as const)
      test(`after the customer's message, only ${what}: ${replies ? "the new agent answers it" : "the team gets it, with no turn run"}`, async () => {
        const t = await failingTurns([0], 0);
        modelDown = false;
        duringModel = null;
        const id = t.ids[0] ?? 0;
        answered(id, extra);
        const before = turns;
        await runPass(inboxId);
        expect(sends()).toHaveLength(replies);
        expect(turns - before).toBe(replies);
        expect(cw.at(id).status).toBe(replies ? "pending" : "open");
        expect(cw.notes).toHaveLength(1 - replies);
      });

    for (const [what, extra, replies] of [
      ["a notice a system posted as a user", NOTICE, 1],
      ["the same message typed by the person", { sender: NOTICE.sender }, 0],
    ] as const)
      test(`the agent is replaced, and the customer's message has only ${what} after it: ${replies} replies`, async () => {
        const id = await waiting(10);
        answered(id, { id: 11, ...extra });
        await bind(agentB);
        const before = turns;
        await runPass(inboxId);
        expect(turns - before).toBe(replies);
        expect(sends().map((w) => [w.id, w.as])).toEqual(
          replies ? [[id, `BOT-${BOT_B}`]] : [],
        );
        expect(cw.at(id).status).toBe("pending");
        expect(cw.notes).toHaveLength(0);
      });

    test("the customer writes again under such a notice while the new agent answers: one reply, to both messages", async () => {
      const id = await waiting(10);
      await bind(agentB);
      duringModel = async () => {
        duringModel = null;
        answered(id, {
          id: 12,
          content: "e no sábado?",
          message_type: 0,
          sender: null,
        });
        answered(id, { id: 13, ...NOTICE });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: id },
          data: { lastInboundMessageId: 12, lastInboundAt: new Date() },
        });
      };
      const before = turns;
      await runPass(inboxId);
      expect(turns - before).toBe(2);
      expect(sends().map((w) => w.id)).toEqual([id]);
      expect(cw.at(id).status).toBe("pending");
    });

    test("the change stops a turn that had only told the customer to wait: the team gets it", async () => {
      const id = await caughtTurn(840);
      const tool = await toolThenFailure(WAIT, {
        method: "GET",
        next: [new AIMessage("Tem vaga.")],
      });
      const calls = duringModel;
      let n = 0;
      duringModel = async (k) => {
        n += 1;
        await calls?.(k);
        if (n !== 2) return;
        await bind(agentB);
        await runPass(inboxId, 0, 2);
      };
      try {
        await turnOfA(id, 840);
        await runPass(inboxId);
      } finally {
        await tool.end();
      }
      expect(sends().map((w) => w.content)).toEqual([WAIT]);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes.map((x) => x.content)).toEqual([CUT_TURN_NOTE]);
    });

    test("changes in a row: the message of the first one is opened at its own ten minutes, not at the last look", async () => {
      const t = await failingTurns([0], 0, 3);
      await runPass(inboxId);
      const [at] = t.asked(t.ids[0]);
      expect(at).toBeGreaterThanOrEqual(10);
      expect(at).toBeLessThan(10.5);
    });

    test("changes in a row, and Chatwoot back right before the first message's ten minutes end: opened then", async () => {
      const t = await failingTurns([0], 0, 3);
      cw.onRead(async () => {
        if (t.minute() < 9.9) throw new ChatwootApiError(502, "conversation");
      });
      await runPass(inboxId);
      expect(t.asked(t.ids[0])[0]).toBeLessThan(10.5);
    });

    test("Chatwoot refuses the opening: it is asked less and less often, up to five minutes, with one alert", async () => {
      const t = await failingTurns([0], 0);
      const tries: number[] = [];
      cw.onBeforeWrite(() => {
        tries.push(t.minute());
        throw new ChatwootApiError(500, "toggle_status");
      });
      await runPass(inboxId, 0, 24);
      const gaps = tries.slice(1).map((m, i) => m - (tries[i] ?? 0));
      expect(gaps.length).toBeGreaterThan(4);
      expect(gaps.slice(1).every((g) => Math.abs(g - 5) < 0.01)).toBe(true);
      expect(await t.told()).toBe(1);
    });

    test("a turn that answers after the ten minutes ended: the customer has the reply, and nothing is opened or noted", async () => {
      const t = await failingTurns([0], 0);
      duringModel = async () => {
        if (t.minute() < 6) return;
        modelDown = false;
        took += 6 * 60_000;
      };
      await runPass(inboxId);
      expect(t.minute()).toBeGreaterThan(10);
      expect(sends()).toHaveLength(1);
      expect(cw.at(t.ids[0] ?? 0).status).toBe("pending");
      expect(cw.notes).toEqual([]);
    });

    test("changes in a row: one job, whose last look is ten minutes after the newest and reaches back to the first", async () => {
      const id = await settledInOurMarks(806);
      const payload = async () =>
        (await jobOf(inboxId))?.payload as {
          answerSince: string;
          answerUntil: string;
          settled?: boolean;
        };
      const first = await payload();
      cw.attached.set(INBOX + 90, BOT_A);
      await bind(agentA);
      const second = await payload();
      expect(second.answerSince).toBe(first.answerSince);
      expect(second.answerUntil > first.answerUntil).toBe(true);
      modelDown = true;
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
      expect(clock.getTime()).toBeGreaterThanOrEqual(
        Date.parse(second.answerUntil) + 10 * 60_000,
      );
      expect(
        await suDb.schedulerJob.count({
          where: { tenantId, kind: "HELD_CONVERSATIONS" },
        }),
      ).toBe(1);
    });

    test("Chatwoot down for hours, with the pass armed again meanwhile: one alert, and another one for the next outage", async () => {
      const id = await held(bot(BOT_A));
      const before = await alerts();
      const told = async () => (await alerts()) - before;
      await off();
      cw.failing.add(id);
      await downForLong();
      await runScopedOn(appDb, ctx, (db) =>
        armHeldConversations(db, { tenantId, inboxId }),
      );
      await downForLong();
      expect(await told()).toBe(1);
      cw.failing.delete(id);
      await runPass(inboxId);
      expect(cw.at(id).status).toBe("open");
      const next = await held(bot(BOT_A));
      cw.failing.add(next);
      await runScopedOn(appDb, ctx, (db) =>
        armHeldConversations(db, { tenantId, inboxId }),
      );
      await downForLong();
      expect(await told()).toBe(2);
    }, 30_000);

    for (const how of ["the inbox was deleted", "the account was disconnected"])
      test(`Chatwoot never comes back, and ${how}: the job ends`, async () => {
        const id = await held(bot(BOT_A));
        await off();
        cw.failing.add(id);
        await downForLong();
        const disconnected = (disconnectedAt: Date | null) =>
          suDb.chatwootInstance.update({
            where: { id: instanceId },
            data: { disconnectedAt },
          });
        if (how === "the inbox was deleted") {
          await suDb.conversation.deleteMany({ where: { inboxId } });
          await suDb.inbox.delete({ where: { id: inboxId } });
        } else await disconnected(new Date());
        try {
          expect(await runPass(inboxId)).toHaveLength(1);
        } finally {
          await disconnected(null);
        }
        expect((await jobOf(inboxId))?.status).toBe("DONE");
      });

    test("an agent that will not answer now: the number counts the recent ones it leaves waiting too", async () => {
      await waiting(807, { type: null, id: null });
      await suDb.agent.update({
        where: { id: agentB },
        data: { mode: "monitoring" },
      });
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 1,
        goesTo: "team",
      });
      await suDb.agent.update({
        where: { id: agentB },
        data: { mode: "production" },
      });
      expect(await previewInboxChange(ctx, inboxId, agentB, appDb)).toEqual({
        count: 0,
        goesTo: "team",
      });
    });

    test("a turn that had acted, and Chatwoot down for longer than any budget: opened with the note once it is back", async () => {
      const id = await caughtTurn(740);
      script = [calling("private_note", NOTE)];
      changeAt(2);
      await turnOfA(id, 740);
      const spent = turns;
      cw.failing.add(id);
      await downForLong();
      expect((await factsOf(id)).cutAfterAction).toBe(true);
      cw.failing.delete(id);
      await runPass(inboxId);
      expect(turns).toBe(spent);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
      expect(cw.notes.at(-1)?.content).toBe(CUT_TURN_NOTE);
    });

    test("a message a pass still owes hours later: another change leaves it to the team", async () => {
      const id = await caughtTurn(741);
      changeAt(1);
      await turnOfA(id, 741);
      const hoursAgo = (n: number) => new Date(Date.now() - n * 60 * 60_000);
      const own = await held(bot(BOT_A), {
        extra: { lastInboundMessageId: 742, lastInboundAt: hoursAgo(1) },
      });
      customerWrote(own, 742);
      const job = await jobOf(inboxId);
      await suDb.schedulerJob.update({
        where: { id: job?.id },
        data: {
          payload: {
            ...(job?.payload as Prisma.JsonObject),
            answerSince: hoursAgo(2).toISOString(),
          },
        },
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: { lastInboundAt: hoursAgo(1) },
      });
      // The fake lists the bots that are on some inbox.
      cw.attached.set(INBOX + 90, BOT_A);
      await bind(agentA);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).status).toBe("open");
    });

    test("opened by a retry after the passes ran out, and given back by the team: it is not opened again", async () => {
      const id = await caughtTurn(738);
      script = [calling("private_note", NOTE)];
      changeAt(2);
      await turnOfA(id, 738);
      const stuck = await held(bot(BOT_A));
      cw.failing.add(id);
      cw.failing.add(stuck);
      await downForLong();
      cw.failing.delete(id);
      await downForLong();
      expect(cw.at(id).status).toBe("open");
      const back = {
        status: "pending",
        assigneeType: "AgentBot" as const,
        assigneeId: BOT_B,
      };
      cw.move(id, back);
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: id },
        data: back,
      });
      const notes = cw.notes.length;
      await downForLong();
      expect(cw.at(id).status).toBe("pending");
      expect(cw.notes).toHaveLength(notes);
    });

    test("a person who takes it in the middle of a turn keeps it, and the new agent does not answer", async () => {
      const id = await caughtTurn(715);
      duringModel = async () => {
        duringModel = null;
        await bind(agentB);
        cw.move(id, { assigneeType: "User", assigneeId: 9 });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: id },
          data: { assigneeType: "User", assigneeId: 9 },
        });
      };
      await turnOfA(id, 715);
      await runPass(inboxId);
      expect(sends()).toEqual([]);
      expect(cw.at(id).assigneeId).toBe(9);
    });

    test("a change while the previous agent's contact gate answers: the flush runs again as the new one", async () => {
      const id = await caughtNow(716);
      await suDb.agent.update({
        where: { id: agentA },
        data: {
          settings: {
            contactAuth: {
              enabled: true,
              url: "https://203.0.113.9:9443/check",
            },
          },
        },
      });
      duringAuth = async () => {
        duringAuth = null;
        await bind(agentB);
        await runPass(inboxId, 0, 1);
      };
      expect(await turnOfA(id, 716)).toMatchObject({ outcome: "reschedule" });
      expect(await handledOf(id)).toBeNull();
      await runPass(inboxId);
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
      const stop = { ...team, answers: true };
      const agent_id = String(agentA);
      const heldOf = (r: WriteResult) => r.ok && r.data.heldConversations;
      expect(
        heldOf(await agentUpdate(as, { agent_id, enabled: false }, mcp)),
      ).toEqual(stop);
      expect(heldOf(await agentDelete(as, { agent_id }, mcp))).toEqual(stop);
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
      expect(heldOf(applied)).toEqual(stop);
      await runPass(inboxId);
      expect(cw.at(mine).status).toBe("open");
      // Said again of an agent already off, it opens what is still held.
      const kept = await held(bot(BOT_A));
      await agentUpdate(as, { agent_id, enabled: false, dry_run: false }, mcp);
      await runPass(inboxId);
      expect(cw.at(kept).status).toBe("open");
    });

    test("over MCP, a count that fails does not stop the change it is about, and still fails a preview", async () => {
      const as: VerifiedToken = {
        userId: 1n,
        tenantId,
        role: "TENANT_ADMIN",
        scopes: ["mcp:read", "mcp:write"],
        clientId: "c",
        jti: "j",
      };
      const uncounted = appDb.$extends({
        query: {
          conversation: {
            count: async () => {
              throw new Error("expired transaction");
            },
          },
        },
      }) as unknown as PrismaClient;
      const mcp = { base: uncounted, makeClient: cw.makeClient as never };
      const agent_id = String(agentA);
      const inbox_id = String(inboxId);
      const dry_run = false;
      const changes = {
        off: (o: object) =>
          agentUpdate(as, { agent_id, enabled: false, ...o }, mcp),
        delete: (o: object) => agentDelete(as, { agent_id, ...o }, mcp),
        bind: (o: object) =>
          inboxBind(as, { inbox_id, agent_id: String(agentB), ...o }, mcp),
      };
      for (const change of Object.values(changes))
        await expect(change({})).rejects.toThrow("expired transaction");
      for (const change of Object.values(changes)) {
        const applied = await change({ dry_run });
        expect(applied).toMatchObject({ ok: true, data: { applied: true } });
        expect(applied.ok && "heldConversations" in applied.data).toBe(false);
      }
      expect(await suDb.agent.count({ where: { id: agentA } })).toBe(0);
      expect(
        (await suDb.inbox.findUniqueOrThrow({ where: { id: inboxId } }))
          .agentId,
      ).toBe(agentB);
      expect(await jobOf(inboxId)).not.toBeNull();
    });

    // A customer who tapped an option of a proactive message of ours, with what its action (or the
    // agent) made of the tap so far.
    const tapped = async (behavior: "action" | "agent", outcome: string) => {
      const t = await failingTurns([0], 0);
      modelDown = false;
      duringModel = null;
      const id = t.ids[0] ?? 0;
      const sentId = 600_000 + id;
      cw.messages.set(id, [
        {
          id: 820,
          content: "Cancelar consulta",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
          content_attributes: {
            in_reply_to: sentId,
            button_reply: {
              type: "button",
              id: "x",
              title: "Cancelar consulta",
            },
          },
        },
      ]);
      await suDb.integrationInstance.deleteMany({ where: { tenantId } });
      const pack = await suDb.integrationInstance.create({
        data: {
          tenantId,
          catalogType: "GENERIC",
          name: "Agenda",
          config: {},
        },
      });
      const dispatch = await suDb.proactiveDispatch.create({
        data: {
          tenantId,
          integrationInstanceId: pack.id,
          definitionKey: "k",
          eventId: `e-${id}`,
          status: "sent",
          chatwootInstanceId: instanceId,
          chatwootConversationId: id,
          chatwootMessageId: sentId,
        },
      });
      await suDb.proactiveTap.deleteMany({ where: { tenantId } });
      await suDb.proactiveTap.create({
        data: {
          tenantId,
          dispatchId: dispatch.id,
          chatwootInstanceId: instanceId,
          chatwootMessageId: 820,
          optionIndex: 0,
          optionText: "Cancelar consulta",
          behavior,
          outcome,
          ...(outcome === "running" ? {} : { finishedAt: new Date() }),
        },
      });
      return id;
    };

    for (const outcome of ["running", "succeeded", "failed"])
      test(`a tap whose fixed action is ${outcome}, with no text sent: the agent stays out of it, and the team gets it at ten minutes`, async () => {
        const id = await tapped("action", outcome);
        await runPass(inboxId, 0, 3);
        expect(cw.at(id).status).toBe("pending");
        await runPass(inboxId);
        expect(turns).toBe(0);
        expect(sends()).toEqual([]);
        expect(cw.at(id).status).toBe("open");
        expect(cw.notes).toEqual([{ id, content: OVERDUE_NOTE }]);
      });

    test("a tap whose fixed action answers while the pass waits: nothing else is said, and nobody is called", async () => {
      const id = await tapped("action", "running");
      await runPass(inboxId, 0, 3);
      answered(id, { sender: { id: BOT_B, type: "agent_bot" } });
      await runPass(inboxId);
      expect(turns).toBe(0);
      expect(cw.at(id).status).toBe("pending");
      expect(cw.notes).toEqual([]);
    });

    test("a tap left to the agent is answered by the pass", async () => {
      const id = await tapped("agent", "agent");
      await runPass(inboxId);
      expect(turns).toBe(1);
      expect(prompts[0]).toContain("Cancelar consulta");
      expect(sends().map((w) => w.id)).toEqual([id]);
      expect(cw.at(id).status).toBe("pending");
    });

    test("the operator's button still answers over an action that ran", async () => {
      const id = await tapped("action", "failed");
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: id },
        select: { id: true },
      });
      const res = await reengageConversation(ctx, row.id, deps(), appDb);
      expect(res.outcome).toBe("posted");
      expect(turns).toBe(1);
    });

    // The importer writes old messages with new ids, and an answer typed on the phone carries no sender.
    test("history imported above the last reply is not asked again", async () => {
      const t = await failingTurns([0], 0);
      modelDown = false;
      duringModel = null;
      const id = t.ids[0] ?? 0;
      const imported = { imported: true };
      cw.messages.set(id, [
        {
          id: 818,
          content: "cancela a minha consulta",
          message_type: 0,
          private: false,
          created_at: 1_700_000_000,
          content_attributes: imported,
        },
        {
          id: 819,
          content: "Cancelada.",
          message_type: 1,
          private: false,
          created_at: 1_700_000_100,
          content_attributes: imported,
        },
        ...(cw.messages.get(id) ?? []),
      ]);
      await runPass(inboxId);
      expect(sends().map((w) => w.id)).toEqual([id]);
      expect(prompts[0]).toContain("ainda tem vaga");
      expect(prompts[0]).not.toContain("cancela a minha consulta");
    });

    for (const [where, entryInboxId, status] of [
      [
        "on the inbox that only sends customers to the web chat, the agent is not run: the team gets it",
        INBOX,
        "open",
      ],
      [
        "on another inbox of an agent that sends customers to the web chat, it answers",
        OTHER_INBOX,
        "pending",
      ],
    ] as const)
      test(where, async () => {
        const t = await failingTurns([0], 0);
        modelDown = false;
        duringModel = null;
        const id = t.ids[0] ?? 0;
        await suDb.agent.update({
          where: { id: agentB },
          data: {
            settings: {
              channelRedirect: {
                enabled: true,
                entryInboxId,
                widgetInboxId: 312,
              },
            },
          },
        });
        await runPass(inboxId);
        const answers = status === "pending" ? 1 : 0;
        expect(turns).toBe(answers);
        expect(sends()).toHaveLength(answers);
        expect(cw.at(id).status).toBe(status);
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
