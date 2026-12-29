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
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import { runScopedOn } from "@/lib/tenancy";
import { updateAgent } from "@/modules/agents/service";
import { outOfHoursNote } from "@/modules/availability/away";
import {
  armOpenForTeam,
  lostTurnDedupeKey,
  openForTeamDedupeKey,
  owedResumeAt,
  resumeDedupeKey,
  retimeResumesOfAgents,
  settleOpenForTeam,
} from "@/modules/availability/resume";
import {
  announceDeadResume,
  HAND_OVER_LIMIT_MS,
  nextHandOverAt,
  RESUME_NOT_AUTHORIZED_NOTE,
  registerResumeAtOpeningHandler,
} from "@/modules/availability/resume-job";
import { mediaFallbackDedupeKey } from "@/modules/chatwoot/channel-failure";
import { CHATWOOT_AUTH_HEADER, replyKeyOf } from "@/modules/chatwoot/constants";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { announceUnanswered } from "@/modules/chatwoot/recover-delivery";
import {
  processChatwootDelivery,
  recordAndProcessChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import {
  announceFailedTurn,
  FAILURE_NOTICE_COOLDOWN_MS,
  oweLostTurn,
} from "@/modules/conversations/failure-note";
import {
  armHeldConversations,
  heldConversationsKey,
} from "@/modules/conversations/held";
import { registerHeldConversationsHandler } from "@/modules/conversations/held-job";
import { reengageConversation } from "@/modules/conversations/reengage";
import { returnConversationToAgent } from "@/modules/conversations/service";
import {
  announceDeadDebounceFlush,
  flushDebounceJob,
} from "@/modules/debounce/handler";
import {
  type ClaimedJob,
  claimDueByKeyPrefix,
  reapStaleJobs,
  retireJobsByDedupeKey,
} from "@/modules/scheduler/service";
import { announceReaped, runClaimed } from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { flowLogRows } from "@/tests/utils/flowlog";
import { outboundUrl } from "@/tests/utils/outbound";
import { until } from "@/tests/utils/poll";
import {
  dropReengageWorld,
  type ReengageWorld,
  seedReengageConversation,
  seedReengageWorld,
} from "../utils/reengage";

import {
  FailingModel,
  guardrailModel,
  HandoffThenThrowModel,
  ScriptedSilenceModel,
} from "../utils/scripted-models";

// A Chatwoot that stays down past the job's tries, driven through the real claim, worker and
// dead-letter, with only the network faked.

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

const KIND = "RESUME_AT_OPENING" as const;
const MIN = 60_000;

describe("nextHandOverAt", () => {
  const since = new Date("2026-12-28T00:00:00Z");
  const waitAfter = (ms: number) => {
    const now = new Date(since.getTime() + ms);
    const at = nextHandOverAt(since, now);
    return at === null ? null : (at.getTime() - now.getTime()) / MIN;
  };
  test("grows with the outage between a minute and thirteen, then stops", () => {
    expect(waitAfter(0)).toBe(1);
    expect(waitAfter(20 * MIN)).toBe(5);
    expect(waitAfter(10 * 60 * MIN)).toBe(13);
    expect(waitAfter(HAND_OVER_LIMIT_MS - 1)).toBe(13);
    expect(waitAfter(HAND_OVER_LIMIT_MS)).toBeNull();
  });
});

describe.skipIf(!dbUp)("a conversation still owed to the team", () => {
  let world: ReengageWorld;
  let seq = 0;
  const real = globalThis.fetch;
  // One Chatwoot, one conversation at a time.
  let cw = {
    down: false,
    refuseToggle: false,
    loseToggleAnswer: false,
    refuseNotes: false,
    // What happens to each public message, in order: it lands, it is refused, or it lands and the answer
    // is lost. Chatwoot is down from the first that is not answered.
    // Turned down is Chatwoot up and refusing that message.
    sends: [] as ("lands" | "refused" | "lost" | "turned down")[],
    // What happens on our side while Chatwoot answers a message it turns down.
    meanwhile: null as (() => Promise<unknown>) | null,
    // The send id of each public message this app tried, whatever became of it.
    tried: [] as string[],
    status: "pending",
    // When the conversation last moved, for a change made while Chatwoot answered nobody.
    movedAt: null as Date | null,
    assignee: null as { id: number; type: string } | null,
    messages: [] as object[],
    notes: [] as string[],
    // The token each note was posted with.
    signedAs: [] as string[],
    calls: 0,
    // What the customer sees of a turn, in order, and whether Chatwoot goes down as it marks the read.
    seen: [] as ("read" | "typing" | "reply")[],
    dieAtRead: false,
  };
  const customer = (id: number) => ({
    id,
    content: "vocês entregam?",
    message_type: 0,
    private: false,
    created_at: Math.floor(Date.now() / 1000) - 3600,
  });
  // A public message of the agent's bot, as Chatwoot lists it.
  const ours = (id: number, over: object = {}) => ({
    id,
    content: "Entregamos sim.",
    message_type: 1,
    private: false,
    created_at: Math.floor(Date.now() / 1000),
    sender: { id: 9, type: "agent_bot" },
    ...over,
  });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  beforeAll(async () => {
    world = await seedReengageWorld(suDb, `owed-team-${process.pid}`);
    await suDb.chatwootDeployment.update({
      where: { tenantId: world.tenantId },
      data: { baseUrl: outboundUrl("").replace(/\/$/, "") },
    });
    registerResumeAtOpeningHandler();
    registerHeldConversationsHandler();
  });
  beforeEach(() => {
    seq += 1;
    cw = {
      down: false,
      refuseToggle: false,
      loseToggleAnswer: false,
      refuseNotes: false,
      sends: [],
      meanwhile: null,
      tried: [],
      status: "pending",
      movedAt: null,
      assignee: null,
      messages: [customer(10)],
      notes: [],
      signedAs: [],
      calls: 0,
      seen: [],
      dieAtRead: false,
    };
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      cw.calls += 1;
      if (url.includes("/messages") && method === "POST") {
        const form = init?.body instanceof FormData ? init.body : null;
        const body = form ? null : JSON.parse(String(init?.body));
        const attributes = form
          ? JSON.parse(String(form.get("content_attributes")))
          : body.content_attributes;
        if (!body?.private) {
          cw.tried.push(attributes?.fazer_ai_send_id ?? "");
          cw.seen.push("reply");
        }
      }
      if (url.includes("/read_receipt")) {
        cw.seen.push("read");
        if (cw.dieAtRead) cw.down = true;
      }
      if (url.includes("/toggle_typing_status")) cw.seen.push("typing");
      if (cw.down) return json({}, 503);
      if (url.includes("/toggle_status")) {
        if (cw.refuseToggle) return json({}, 500);
        cw.status = JSON.parse(String(init?.body)).status;
        if (cw.loseToggleAnswer) return json({}, 504);
        return json({});
      }
      if (
        url.includes("/assignments") &&
        String(init?.body).includes("AgentBot")
      ) {
        // The fork's bot assignment: names the bot and sets `pending` in one write.
        cw.status = "pending";
        cw.assignee = { id: 9, type: "AgentBot" };
        return json({ id: 9, bot_type: 0 });
      }
      if (url.includes("/messages") && method === "POST") {
        const form = init?.body instanceof FormData ? init.body : null;
        const body = form
          ? {
              content: "voz",
              content_attributes: JSON.parse(
                String(form.get("content_attributes")),
              ),
            }
          : JSON.parse(String(init?.body));
        const fate = body.private ? undefined : cw.sends.shift();
        if (fate) {
          if (fate === "turned down") {
            await cw.meanwhile?.();
            return json({}, 422);
          }
          const id = 20 + cw.messages.length;
          if (fate !== "refused") cw.messages.push(ours(id, body));
          if (fate === "lands") return json({ id });
          cw.down = true;
          return json({}, 503);
        }
        if (cw.refuseNotes) return json({}, 500);
        cw.notes.push(JSON.parse(String(init?.body)).content);
        cw.signedAs.push(
          new Headers(init?.headers).get(CHATWOOT_AUTH_HEADER) ?? "",
        );
        return json({ id: 9000 + cw.notes.length });
      }
      if (url.includes("/messages")) return json({ payload: cw.messages });
      return json({
        id: 1,
        status: cw.status,
        inbox_id: 7,
        updated_at: (cw.movedAt?.getTime() ?? Date.now()) / 1000,
        last_activity_at: Math.floor(
          (cw.movedAt?.getTime() ?? Date.now()) / 1000,
        ),
        meta: {
          assignee: cw.assignee ? { id: cw.assignee.id, name: "Ana" } : null,
          assignee_type: cw.assignee?.type ?? null,
        },
      });
    }) as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = real;
    await suDb.schedulerJob.deleteMany({ where: { tenantId: world.tenantId } });
  });
  afterAll(async () => {
    if (world) await dropReengageWorld(suDb, world.tenantId);
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  type Which = "open" | "resume";
  async function owed(which: Which, payload: object = {}, job: object = {}) {
    const convId = 7000 + seq;
    const id = await seedReengageConversation(suDb, world, convId, {});
    await suDb.conversation.update({
      where: { id },
      data: {
        lastInboundAt: new Date(Date.now() - 3_600_000),
        replyClaimFloorMessageId: 5,
      },
    });
    await suDb.agent.update({
      where: { id: world.agentId },
      data: {
        enabled: true,
        mode: "production",
        businessHoursId: null,
        settings: {
          availability: {
            outOfHoursAction:
              which === "open" ? "open_for_team" : "answer_at_opening",
          },
        },
      },
    });
    await suDb.inbox.update({
      where: { id: world.inboxDbId },
      data: { agentId: world.agentId },
    });
    const threadId = `${world.tenantId}:${world.instanceId}:${convId}`;
    const dedupeKey =
      which === "open"
        ? openForTeamDedupeKey(threadId)
        : resumeDedupeKey(threadId);
    const row = await suDb.schedulerJob.create({
      data: {
        tenantId: world.tenantId,
        kind: KIND,
        dedupeKey,
        runAt: new Date(),
        payload: {
          threadId,
          agentId: String(world.agentId),
          sinceMessageId: 10,
          ...(which === "open" ? { openForTeam: true } : {}),
          ...payload,
        },
        ...job,
      },
    });
    return { id, rowId: row.id, dedupeKey };
  }
  type Owed = Awaited<ReturnType<typeof owed>>;
  const since = (msAgo: number) => ({
    owesTeam: new Date(Date.now() - msAgo).toISOString(),
    owesTeamError: "Chatwoot API 503",
  });
  const rowOf = (o: Owed) =>
    suDb.schedulerJob.findUniqueOrThrow({ where: { id: o.rowId } });
  const deaths = () =>
    // flowlog-scope: tenant-wide, the subject is how many lines the end of the tries wrote.
    flowLogRows(suDb, {
      where: { tenantId: world.tenantId, stage: "dead_letter" },
      orderBy: { id: "asc" },
      select: { errorMessage: true },
    });

  // Runs the row as if its wait, and the status claim of the try before, had gone by.
  async function next(o: Owed): Promise<ClaimedJob | undefined> {
    await suDb.schedulerJob.updateMany({
      where: { id: o.rowId, status: "PENDING" },
      data: { runAt: new Date(0) },
    });
    await suDb.conversation.updateMany({
      where: { id: o.id, statusClaimUntil: { not: null } },
      data: { statusClaimUntil: new Date(0) },
    });
    const [job] = await claimDueByKeyPrefix(
      KIND,
      o.dedupeKey,
      1,
      appDb,
      world.tenantId,
    );
    if (job) await runClaimed(job, appDb);
    return job;
  }

  // The run comes back by itself, so its hand-over leaves no second row.
  const lostRows = () =>
    suDb.schedulerJob.count({
      where: {
        tenantId: world.tenantId,
        dedupeKey: { startsWith: lostTurnDedupeKey("") },
      },
    });

  test("the death of an answer's row leaves no second row", async () => {
    const o = await owed("resume", {}, { status: "DEAD" });
    cw.refuseToggle = true;
    const row = await rowOf(o);
    await announceDeadResume(
      { ...row, attempts: 5 } as unknown as ClaimedJob,
      "Chatwoot API 503",
      appDb,
    );
    // The hand-over was tried, and Chatwoot refused it.
    expect(cw.calls).toBeGreaterThan(0);
    expect(cw.status).toBe("pending");
    expect(await lostRows()).toBe(0);
  });

  for (const which of ["open", "resume"] as const)
    test(`${which}: an outage longer than the tries still ends with the team having it`, async () => {
      const o = await owed(which);
      cw.down = true;
      const before = (await deaths()).length;
      for (let i = 0; i < 5; i++) await next(o);
      const marked = await rowOf(o);
      expect(marked.status).toBe("PENDING");
      expect(marked.attempts).toBe(0);
      expect(marked.payload).toMatchObject({
        owesTeam: expect.any(String),
        owesTeamError: expect.stringContaining("503"),
      });
      for (let i = 0; i < 8; i++) await next(o);
      const waiting = await rowOf(o);
      expect(waiting.status).toBe("PENDING");
      expect(waiting.runAt.getTime()).toBeGreaterThan(Date.now() + MIN / 2);
      // While nothing answers, a try is one read, and neither the mirror nor the note's window is spent.
      cw.calls = 0;
      await next(o);
      expect(cw.calls).toBe(1);
      const conv = await suDb.conversation.findUniqueOrThrow({
        where: { id: o.id },
      });
      expect(conv.status).toBe("pending");
      expect(conv.failureNoticeSentAt).toBeNull();

      cw.down = false;
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      if (which === "open")
        expect(cw.notes[0]).toBe(outOfHoursNote("opened-for-team"));
      else expect(cw.notes[0]).toContain("503");
      expect((await rowOf(o)).status).toBe("DONE");
      expect((await deaths()).length).toBe(before + 1);
    });

  test("a claim that never finished, at its last try, goes on the same way", async () => {
    const o = await owed(
      "open",
      {},
      { status: "CLAIMED", attempts: 4, claimedAt: new Date(0) },
    );
    await announceReaped(
      await reapStaleJobs(MIN, appDb, new Date(), world.tenantId),
      appDb,
    );
    const row = await rowOf(o);
    expect(row.status).toBe("PENDING");
    expect(row.payload).toMatchObject({ owesTeam: expect.any(String) });
    await next(o);
    expect(cw.status).toBe("open");
  });

  test("a row already marked that runs out of tries again dies", async () => {
    const o = await owed("open", since(MIN), {
      status: "CLAIMED",
      attempts: 4,
      claimedAt: new Date(0),
    });
    await reapStaleJobs(MIN, appDb, new Date(), world.tenantId);
    expect((await rowOf(o)).status).toBe("DEAD");
  });

  for (const which of ["open", "resume"] as const)
    test(`${which}: only the opening refused, the team gets one note and the opening goes on`, async () => {
      const o = await owed(which, since(MIN));
      cw.refuseToggle = true;
      await next(o);
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("Alguém da equipe precisa assumir.");
      // Past the window that coalesces notes, still one.
      await suDb.conversation.update({
        where: { id: o.id },
        data: {
          failureNoticeSentAt: new Date(
            Date.now() - FAILURE_NOTICE_COOLDOWN_MS * 2,
          ),
        },
      });
      await next(o);
      expect(cw.notes).toHaveLength(1);
      expect((await rowOf(o)).status).toBe("PENDING");
      cw.refuseToggle = false;
      await next(o);
      expect(cw.status).toBe("open");
      expect((await rowOf(o)).status).toBe("DONE");
    });

  for (const which of ["open", "resume"] as const)
    test(`${which}: a refused note does not spend the note of the next try`, async () => {
      const o = await owed(which, since(MIN));
      cw.refuseToggle = true;
      cw.refuseNotes = true;
      await next(o);
      expect(cw.notes).toEqual([]);
      cw.refuseNotes = false;
      await next(o);
      expect(cw.notes).toHaveLength(1);
    });

  test("the status claim a refused hand-over left is waited out, not read as somebody having it", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.conversation.update({
      where: { id: o.id },
      data: {
        status: "open",
        statusClaimFrom: "pending",
        statusClaimUntil: new Date(Date.now() + 30_000),
      },
    });
    const [job] = await claimDueByKeyPrefix(
      KIND,
      o.dedupeKey,
      1,
      appDb,
      world.tenantId,
    );
    await runClaimed(job as ClaimedJob, appDb);
    expect((await rowOf(o)).status).toBe("PENDING");
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  for (const which of ["open", "resume"] as const) {
    test(`${which}: a person who took it, or answered, ends the tries`, async () => {
      for (const taken of [
        () => {
          cw.assignee = { id: 3, type: "User" };
        },
        () => {
          cw.assignee = null;
          cw.status = "resolved";
        },
        () => {
          cw.status = "pending";
          cw.messages.push({
            id: 11,
            content: "Entregamos sim.",
            message_type: 1,
            private: false,
            sender: { id: 3, type: "user" },
          });
        },
      ]) {
        const o = await owed(which, since(MIN));
        taken();
        const was = cw.status;
        await next(o);
        expect((await rowOf(o)).status).toBe("DONE");
        expect(cw.status).toBe(was);
        expect(cw.notes).toEqual([]);
        seq += 100;
      }
    });

    test(`${which}: a retired row, by /reset, hands nothing over`, async () => {
      const o = await owed(which, since(MIN));
      await retireJobsByDedupeKey(world.tenantId, KIND, o.dedupeKey, appDb);
      expect(await next(o)).toBeUndefined();
      expect(cw.calls).toBe(0);
    });

    test(`${which}: past the limit it stops, and says so once`, async () => {
      const o = await owed(which, since(HAND_OVER_LIMIT_MS + MIN));
      const before = (await deaths()).length;
      cw.down = true;
      await next(o);
      expect((await rowOf(o)).status).toBe("DONE");
      const lines = await deaths();
      expect(lines.length).toBe(before + 1);
      expect(lines.some((l) => l.errorMessage?.includes("72 hours"))).toBe(
        true,
      );
    });
  }

  test("an agent switched off, with no pass left to look at the conversation: the row opens it", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { enabled: false },
    });
    await next(o);
    expect((await rowOf(o)).status).toBe("DONE");
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  // The switch as the console makes it, which arms the pass over the inbox.
  const switchAgent = (enabled: boolean) =>
    updateAgent(
      { tenantId: world.tenantId, userId: null, role: "TENANT_ADMIN" },
      world.agentId,
      { enabled },
      appDb,
    );
  // The other tests' conversations, which the pass would look at too.
  const alone = (o: { id: bigint }) =>
    suDb.conversation.updateMany({
      where: { inboxId: world.inboxDbId, id: { not: o.id } },
      data: { status: "resolved" },
    });
  const heldPass = async () => {
    const dedupeKey = heldConversationsKey(world.inboxDbId);
    await suDb.schedulerJob.updateMany({
      where: { tenantId: world.tenantId, dedupeKey, status: "PENDING" },
      data: { runAt: new Date(0) },
    });
    const [job] = await claimDueByKeyPrefix(
      "HELD_CONVERSATIONS",
      dedupeKey,
      1,
      appDb,
      world.tenantId,
    );
    if (job) await runClaimed(job, appDb);
    return suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId: world.tenantId, dedupeKey },
    });
  };
  // The message as the webhook leaves it when the closed schedule settles it.
  const settledByHours = (o: Owed) =>
    suDb.conversation.update({
      where: { id: o.id },
      data: {
        lastInboundMessageId: 10,
        outOfHoursMessageId: 10,
        outOfHoursAgentId: world.agentId,
      },
    });

  test("an agent switched off and on during the outage still hands the conversation over", async () => {
    const o = await owed("resume");
    await settledByHours(o);
    cw.down = true;
    for (let i = 0; i < 5; i++) await next(o);
    expect((await rowOf(o)).payload).toHaveProperty("owesTeam");

    await switchAgent(false);
    await heldPass();
    await next(o);
    await switchAgent(true);
    await heldPass();
    cw.down = false;
    for (let i = 0; i < 4; i++) {
      await heldPass();
      await next(o);
    }
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  for (const tries of [0, 1, 4])
    test(`switched off and on during the outage after ${tries} tries, the answer is still owed`, async () => {
      const o = await owed("resume");
      await settledByHours(o);
      cw.down = true;
      for (let i = 0; i < tries; i++) await next(o);
      await switchAgent(false);
      await heldPass();
      await next(o);
      expect((await rowOf(o)).status).toBe("PENDING");
      await switchAgent(true);
      await heldPass();
      // A wait is not a failed try, and the count starts over after it.
      for (let i = 0; i < 5; i++) await next(o);
      expect((await rowOf(o)).payload).toHaveProperty("owesTeam");
      cw.down = false;
      for (let i = 0; i < 4; i++) {
        await heldPass();
        await next(o);
      }
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
    });

  test("an agent that stays off ends the answer it owed, once the pass opened the conversation", async () => {
    const o = await owed("resume");
    await settledByHours(o);
    await switchAgent(false);
    await next(o);
    expect((await rowOf(o)).status).toBe("PENDING");
    await heldPass();
    expect(cw.status).toBe("open");
    const notes = cw.notes.length;
    await next(o);
    expect((await rowOf(o)).status).toBe("DONE");
    expect(cw.notes).toHaveLength(notes);
  });

  // What an operator can do to the agent while Chatwoot is down, and undo before it is back.
  const setOf = (data: object) =>
    suDb.agent.update({ where: { id: world.agentId }, data });
  const bindTo = async (agentId: bigint | null) => {
    await suDb.inbox.update({
      where: { id: world.inboxDbId },
      data: { agentId },
    });
    await runScopedOn(
      appDb,
      { tenantId: world.tenantId, userId: null, role: "TENANT_ADMIN" },
      (db) =>
        armHeldConversations(db, {
          tenantId: world.tenantId,
          inboxId: world.inboxDbId,
        }),
    );
  };
  const neverOpen = async () => {
    const bh = await suDb.businessHours.create({
      data: {
        tenantId: world.tenantId,
        name: `never-${seq}`,
        timezone: "UTC",
        windows: [{ day: 1, start: "08:00", end: "18:00" }],
        exceptions: [
          {
            date: "2026-01-01",
            dateEnd: "2026-12-31",
            recurring: true,
            ranges: [],
          },
        ],
      },
    });
    await setOf({ businessHoursId: bh.id });
  };
  const CHANGES = {
    "switched off": async (on: boolean) => {
      await switchAgent(!on);
    },
    "set to only watch": async (on: boolean) => {
      await setOf({ mode: on ? "monitoring" : "production" });
    },
    "put in test mode": async (on: boolean) => {
      await setOf({ mode: on ? "test" : "production" });
    },
    "taken off the inbox": (on: boolean) => bindTo(on ? null : world.agentId),
    "replaced on the inbox": async (on: boolean) => {
      if (!on) return bindTo(world.agentId);
      const other = await suDb.agent.create({
        data: { tenantId: world.tenantId, name: "Outro", systemPrompt: "." },
      });
      await bindTo(other.id);
    },
    "set to another option": async (on: boolean, which: Which) => {
      const own = which === "open" ? "open_for_team" : "answer_at_opening";
      await setOf({
        settings: {
          availability: { outOfHoursAction: on ? "note_only" : own },
        },
      });
    },
    "given a schedule that never opens": async (on: boolean) => {
      if (on) await neverOpen();
      else await setOf({ businessHoursId: null });
    },
  } as const;

  for (const [what, change] of Object.entries(CHANGES))
    for (const which of ["open", "resume"] as const)
      for (const tries of [0, 5])
        test(`${which}: an agent ${what} and back during the outage, after ${tries} tries, loses nobody`, async () => {
          const o = await owed(which);
          await settledByHours(o);
          cw.down = true;
          for (let i = 0; i < tries; i++) await next(o);
          await change(true, which);
          // Only some of them arm the pass.
          await heldPass().catch(() => undefined);
          await next(o);
          expect((await rowOf(o)).status).toBe("PENDING");
          await change(false, which);
          await heldPass().catch(() => undefined);
          for (let i = 0; i < 6; i++) await next(o);
          cw.down = false;
          for (let i = 0; i < 3; i++) await next(o);
          expect(cw.status).toBe("open");
          expect(cw.notes).toHaveLength(1);
          expect((await rowOf(o)).status).toBe("DONE");
        });

  // The same changes, still standing when Chatwoot is back: who has the conversation then.
  const STANDING: Record<
    keyof typeof CHANGES,
    { status: string; notes: Record<Which, number> }
  > = {
    "switched off": { status: "open", notes: { open: 1, resume: 0 } },
    "taken off the inbox": { status: "open", notes: { open: 0, resume: 0 } },
    "replaced on the inbox": { status: "open", notes: { open: 0, resume: 0 } },
    // Nothing opens it: the operator's choice, which only the row of an opening says in a note.
    "set to only watch": { status: "pending", notes: { open: 1, resume: 0 } },
    "put in test mode": { status: "pending", notes: { open: 1, resume: 0 } },
    "set to another option": {
      status: "pending",
      notes: { open: 1, resume: 0 },
    },
    "given a schedule that never opens": {
      status: "open",
      notes: { open: 1, resume: 1 },
    },
  };
  for (const [what, left] of Object.entries(STANDING))
    for (const which of ["open", "resume"] as const)
      test(`${which}: an agent ${what} for good leaves the conversation ${left.status}`, async () => {
        const o = await owed(which);
        await settledByHours(o);
        cw.down = true;
        await next(o);
        await CHANGES[what as keyof typeof CHANGES](true, which);
        await heldPass().catch(() => undefined);
        await next(o);
        cw.down = false;
        for (let i = 0; i < 6; i++) {
          await next(o);
          await heldPass().catch(() => undefined);
        }
        expect(cw.status).toBe(left.status);
        expect(cw.notes).toHaveLength(left.notes[which]);
        // The one with no agent ends once it is open, with its pass still on the way.
        if (what === "taken off the inbox")
          expect((await rowOf(o)).status).toBe("DONE");
      });

  test("an agent that stays off leaves the conversation to the pass, and the row opens what the pass left", async () => {
    const o = await owed("resume", since(MIN));
    await settledByHours(o);
    cw.down = true;
    await switchAgent(false);
    await heldPass();
    await next(o);
    const waiting = await rowOf(o);
    expect(waiting.status).toBe("PENDING");
    expect(waiting.runAt.getTime()).toBeGreaterThan(Date.now() + MIN / 2);

    cw.down = false;
    // The row's own turn comes before the pass: it opens and says nothing.
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    await suDb.schedulerJob.updateMany({
      where: { dedupeKey: heldConversationsKey(world.inboxDbId) },
      data: { status: "DONE" },
    });
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("opened by the pass and given back by the team, with the agent still off: the row leaves it", async () => {
    const o = await owed("resume", since(MIN));
    await settledByHours(o);
    await alone(o);
    await switchAgent(false);
    await heldPass();
    expect(cw.status).toBe("open");
    cw.status = "pending";
    await suDb.schedulerJob.updateMany({
      where: { dedupeKey: heldConversationsKey(world.inboxDbId) },
      data: { status: "DONE" },
    });
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("an agent off for the whole 72 hours ends the row, with nothing opened or said to the customer", async () => {
    const o = await owed("resume", since(HAND_OVER_LIMIT_MS + MIN));
    const before = (await deaths()).length;
    await switchAgent(false);
    await next(o);
    expect((await rowOf(o)).status).toBe("DONE");
    expect((await deaths()).length).toBe(before + 1);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
  });

  // The row as the webhook arms it, when Chatwoot refuses the opening on arrival.
  async function armed(messageId = 10): Promise<Owed> {
    const o = await owed("open");
    await suDb.schedulerJob.delete({ where: { id: o.rowId } });
    return arm(o, messageId);
  }
  async function arm(o: Owed, messageId: number): Promise<Owed> {
    await armOpenForTeam({
      tenantId: world.tenantId,
      threadId: o.dedupeKey.slice("open:".length),
      agentId: world.agentId,
      messageId,
      now: new Date(),
      base: appDb,
    });
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId: world.tenantId, dedupeKey: o.dedupeKey },
    });
    return { ...o, rowId: row.id };
  }
  const giveBack = (o: Owed) =>
    returnConversationToAgent(
      { tenantId: world.tenantId, userId: null, role: "TENANT_ADMIN" },
      o.id,
      {},
      appDb,
    );

  test("an opening settles the row of its own message and of older ones, and no other", async () => {
    for (const [openedOnMessageId, status] of [
      [9, "PENDING"],
      [10, "DONE"],
      [11, "DONE"],
    ] as const) {
      seq += 1;
      const o = await armed(10);
      await settleOpenForTeam({
        tenantId: world.tenantId,
        threadId: o.dedupeKey.slice("open:".length),
        openedOnMessageId,
        base: appDb,
      });
      expect((await rowOf(o)).status).toBe(status);
    }
  });

  test("opened by the pass and given back before the opening, an answer that did not come still goes to the team", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.conversation.update({
      where: { id: o.id },
      data: { openedForTeamMessageId: 10 },
    });
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("another option chosen, and a schedule that never opens: nothing is sent", async () => {
    const o = await owed("resume");
    await setOf({
      settings: { availability: { outOfHoursAction: "note_only" } },
    });
    await neverOpen();
    await next(o);
    expect((await rowOf(o)).status).toBe("DONE");
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
  });

  // Chatwoot's webhooks in any order, through the receiver. Each happens at an instant of Chatwoot's
  // clock and carries the conversation as it was then.
  describe("events of Chatwoot around the birth of the row", () => {
    type Wire = Record<string, unknown>;
    const ANA = { id: 55, name: "Ana", type: "user" };
    let clock = 0;
    const setting = async (which: Which, takeover: boolean) => {
      const bh = await suDb.businessHours.create({
        data: {
          tenantId: world.tenantId,
          name: `closed-${seq}`,
          timezone: "UTC",
          windows: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
            day,
            start: "00:00",
            end: "23:59",
          })),
          exceptions: [
            {
              date: new Date(Date.now() - 86_400_000)
                .toISOString()
                .slice(0, 10),
              dateEnd: new Date(Date.now() + 86_400_000)
                .toISOString()
                .slice(0, 10),
              ranges: [],
            },
          ],
        },
      });
      await setOf({
        businessHoursId: bh.id,
        settings: {
          debounce: { enabled: false },
          takeover: { onHumanReply: takeover },
          availability: {
            outOfHoursAction:
              which === "open" ? "open_for_team" : "answer_at_opening",
          },
        },
      });
    };
    const convNow = (): Wire => {
      clock += 0.01;
      return {
        id: 7000 + seq,
        inbox_id: 7,
        status: cw.status,
        channel: "Channel::Api",
        contact_inbox: { id: 77_000 + seq },
        meta: {
          assignee: cw.assignee ? ANA : null,
          assignee_type: cw.assignee ? "User" : null,
          sender: { id: 701, name: "Cliente" },
        },
        last_activity_at: Math.floor(clock),
        updated_at: clock,
      };
    };
    const message = (id: number, person: boolean): Wire => {
      const conversation = convNow();
      const m = {
        id,
        content: person ? "já te ajudo" : "vocês entregam?",
        message_type: person ? 1 : 0,
        private: false,
        created_at: Math.floor(clock),
        sender: person ? ANA : { id: 701, name: "Cliente" },
      };
      cw.messages = [...cw.messages, m].toSorted(
        (x, y) => (x as { id: number }).id - (y as { id: number }).id,
      );
      return {
        event: "message_created",
        ...m,
        message_type: person ? "outgoing" : "incoming",
        conversation,
      };
    };
    const moved = (event: string, attribute: string): Wire => ({
      event,
      ...convNow(),
      changed_attributes: [
        { [attribute]: { previous_value: null, current_value: "x" } },
      ],
    });
    let deliveries = 0;
    const deliver = async (wire: Wire, base = appDb) => {
      const n = normalizeChatwootEvent(wire);
      if (!n) throw new Error("the event was not read");
      deliveries += 1;
      const row = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId: world.tenantId,
          chatwootInstanceId: world.instanceId,
          deliveryId: `late-${process.pid}-${deliveries}`,
          event: String(wire.event),
          status: "PENDING",
        },
      });
      await processChatwootDelivery({
        tenantId: world.tenantId,
        instanceId: world.instanceId,
        deliveryRowId: row.id,
        agentBotId: 9,
        normalized: n,
        base,
      });
    };
    // What happens in Chatwoot, as the webhooks it leaves.
    const EVENTS: Record<string, (id: number) => Wire[]> = {
      "a person's reply": (id) => [message(id, true)],
      "a customer's message": (id) => [message(id, false)],
      "opened and given back": () => {
        cw.status = "open";
        const open = moved("conversation_status_changed", "status");
        cw.status = "pending";
        return [open, moved("conversation_status_changed", "status")];
      },
      "assigned and unassigned": () => {
        cw.assignee = { id: 55, type: "User" };
        const taken = moved("conversation_updated", "assignee_id");
        cw.assignee = null;
        return [taken, moved("conversation_updated", "assignee_id")];
      },
    };

    // The conversation silenced on message 10, with Chatwoot refusing the opening, and the row it left.
    // `earlier` happened before it, and its webhooks are still on the way.
    async function born(
      which: Which,
      p: {
        takeover?: boolean;
        skew?: number;
        earlier?: (id: number) => Wire[];
      },
    ) {
      const o = await owed(which);
      await suDb.schedulerJob.delete({ where: { id: o.rowId } });
      await setting(which, p.takeover ?? true);
      const hourAgo = Date.now() / 1000 - 3600;
      await suDb.conversation.update({
        where: { id: o.id },
        data: {
          lastEventAt: new Date(hourAgo * 1000),
          lastInboundAt: new Date(hourAgo * 1000),
          chatwootStatusAt: hourAgo,
          chatwootAssigneeAt: hourAgo,
          chatwootOwnershipChangedAt: hourAgo,
        },
      });
      cw.messages = [];
      clock = Date.now() / 1000 + (p.skew ?? 0) - 5;
      const late = p.earlier?.(9) ?? [];
      clock = Date.now() / 1000 + (p.skew ?? 0);
      cw.refuseToggle = true;
      await deliver(message(10, false));
      cw.refuseToggle = false;
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: { tenantId: world.tenantId, dedupeKey: o.dedupeKey },
      });
      return { row: { ...o, rowId: row.id }, late };
    }
    async function outOfTries(row: Owed) {
      cw.down = true;
      for (let i = 0; i < 5; i++) await next(row);
      expect((await rowOf(row)).payload).toHaveProperty("owesTeam");
      cw.down = false;
    }

    // Whatever order they come in, the team ends with the conversation: we never opened it for them. The
    // one left pending is the one a person already answered.
    for (const skew of [0, 30, -30])
      for (const which of ["open", "resume"] as const)
        for (const takeover of [true, false])
          for (const [what, happen] of Object.entries(EVENTS))
            for (const when of ["before", "after"] as const)
              for (const order of ["in order", "reversed"] as const)
                test(`${which}: ${what} ${when} the row, told ${order}, takeover ${takeover}, Chatwoot's clock ${skew}s`, async () => {
                  const { row, late } = await born(which, {
                    takeover,
                    skew,
                    ...(when === "before" ? { earlier: happen } : {}),
                  });
                  if (which === "resume") {
                    await setOf({ businessHoursId: null });
                    await outOfTries(row);
                  }
                  const wires = when === "before" ? late : happen(11);
                  if (order === "reversed") wires.reverse();
                  for (const w of wires) await deliver(w);
                  for (let i = 0; i < 4; i++) await next(row);
                  const answered =
                    what === "a person's reply" &&
                    when === "after" &&
                    !takeover;
                  expect(cw.status).toBe(answered ? "pending" : "open");
                  expect((await rowOf(row)).status).toBe("DONE");
                });

    // How the team gives it back once we opened it.
    const BACK: Record<string, (row: Owed) => Promise<unknown>> = {
      // The console, REST and MCP call the same function.
      "from the console": giveBack,
      "in Chatwoot": async () => {
        cw.status = "pending";
        await deliver(moved("conversation_status_changed", "status"));
      },
      "in Chatwoot, with the webhook lost": async () => {
        cw.status = "pending";
      },
      "by the person who took it": async () => {
        cw.assignee = { id: 55, type: "User" };
        await deliver(moved("conversation_updated", "assignee_id"));
        cw.assignee = null;
        cw.status = "pending";
        await deliver(moved("conversation_updated", "assignee_id"));
      },
      "after they resolved it": async () => {
        cw.status = "resolved";
        await deliver(moved("conversation_status_changed", "status"));
        cw.status = "pending";
        await deliver(moved("conversation_status_changed", "status"));
      },
    };
    for (const [how, back] of Object.entries(BACK))
      for (const late of [false, true])
        test(`opened on a newer message and given back ${how}${late ? ", with the tries run out" : ""}: the older row opens nothing`, async () => {
          const { row } = await born("open", {});
          if (late) await outOfTries(row);
          await deliver(message(11, false));
          expect(cw.status).toBe("open");
          expect(cw.notes).toHaveLength(1);
          await back(row);
          expect(cw.status).toBe("pending");
          for (let i = 0; i < 3; i++) await next(row);
          expect(cw.status).toBe("pending");
          expect(cw.notes).toHaveLength(1);
          expect((await rowOf(row)).status).toBe("DONE");
        });

    // The old row's run is stopped at each of its requests, and meanwhile the newer message opens the
    // conversation and the team gives it back. `died`: Chatwoot is down for the rest of the run, which
    // reschedules itself at its end.
    async function overtaken(at: number, late: boolean, died: boolean) {
      const { row } = await born("open", {});
      if (late) await outOfTries(row);
      const faked = globalThis.fetch;
      let requests = 0;
      let on = "";
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        requests += 1;
        if (requests === at) {
          globalThis.fetch = faked;
          on = `${init?.method ?? "GET"} ${String(i instanceof Request ? i.url : i)}`;
          await deliver(message(11, false));
          expect(cw.status).toBe("open");
          await BACK["in Chatwoot"]?.(row);
          cw.down = died;
        }
        return faked(i, init);
      }) as typeof fetch;
      await next(row);
      globalThis.fetch = faked;
      cw.down = false;
      return { row, on };
    }
    for (const late of [false, true])
      for (const died of [false, true])
        test(`overtaken while it runs${late ? ", with the tries run out" : ""}${died ? ", and failing at the end" : ""}: the row stays ended, and does not open what was given back`, async () => {
          let at = 1;
          for (; ; at++) {
            seq += 1;
            cw = { ...cw, status: "pending", assignee: null, notes: [] };
            const { row, on } = await overtaken(at, late, died);
            expect((await rowOf(row)).status).toBe("DONE");
            for (let i = 0; i < 3; i++) await next(row);
            expect(cw.notes).toHaveLength(1);
            // The one window left: the opening was already on its way to Chatwoot. Opened once more.
            if (on.includes("toggle_status")) {
              expect(cw.status).toBe(died ? "pending" : "open");
              break;
            }
            expect(on).not.toBe("");
            expect(cw.status).toBe("pending");
          }
          expect(at).toBeGreaterThan(4);
        });

    test("the older row could not be ended after the opening: the opening stands, once, and the row still delivers", async () => {
      const { row } = await born("open", {});
      let refused = 0;
      const broken = appDb.$extends({
        query: {
          $executeRaw({ args, query }) {
            if (
              String((args as { sql?: string }).sql).includes("sinceMessageId")
            ) {
              refused += 1;
              throw new Error("the database went away");
            }
            return query(args);
          },
        },
      }) as unknown as typeof appDb;
      const faked = globalThis.fetch;
      let toggles = 0;
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        if (String(i instanceof Request ? i.url : i).includes("toggle_status"))
          toggles += 1;
        return faked(i, init);
      }) as typeof fetch;
      await deliver(message(11, false), broken);
      expect(refused).toBe(1);
      expect(toggles).toBe(1);
      expect(cw.status).toBe("open");
      expect(cw.notes).toEqual([outOfHoursNote("opened-for-team")]);
      expect((await rowOf(row)).status).toBe("PENDING");
      await BACK["in Chatwoot"]?.(row);
      await next(row);
      expect(toggles).toBe(2);
      expect(cw.status).toBe("open");
      expect((await rowOf(row)).status).toBe("DONE");
    });

    test("an answer out of tries, given back in Chatwoot with nobody having answered: the team gets it, with the note", async () => {
      const { row } = await born("resume", {});
      await setOf({ businessHoursId: null });
      await outOfTries(row);
      const before = cw.notes.length;
      for (const w of EVENTS["opened and given back"]?.(11) ?? [])
        await deliver(w);
      expect(cw.status).toBe("pending");
      await next(row);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(before + 1);
      expect(cw.notes.at(-1)).toContain("503");
      expect((await rowOf(row)).status).toBe("DONE");
    });

    test("opened on a newer message, with Chatwoot's answer lost, and given back: opened once more", async () => {
      const { row } = await born("open", {});
      cw.loseToggleAnswer = true;
      await deliver(message(11, false));
      cw.loseToggleAnswer = false;
      expect(cw.status).toBe("open");
      await BACK["in Chatwoot"]?.(row);
      await next(row);
      expect(cw.status).toBe("open");
    });

    test("opened on an older message told late, and given back: the newer one is still owed", async () => {
      const { row, late } = await born("open", {
        earlier: (id) => [message(id, false)],
      });
      for (const w of late) await deliver(w);
      expect(cw.status).toBe("open");
      await BACK["in Chatwoot"]?.(row);
      await next(row);
      expect(cw.status).toBe("open");
    });

    test("opened by the pass over a switched-off agent, and given back: the row opens nothing", async () => {
      for (const [opened, status] of [
        [10, "pending"],
        [11, "pending"],
        [9, "open"],
      ] as const) {
        seq += 1;
        cw.status = "pending";
        const { row } = await born("open", {});
        // What the pass writes once Chatwoot took its opening.
        await suDb.conversation.update({
          where: { id: row.id },
          data: { openedForTeamMessageId: opened },
        });
        await next(row);
        expect(cw.status).toBe(status);
      }
    });
  });

  test("a bot named on a conversation that never left it changes nothing", async () => {
    const o = await armed();
    cw.assignee = { id: 9, type: "AgentBot" };
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("switched off, the row waits for the pass instead of saying nobody opens it", async () => {
    const o = await armed();
    await switchAgent(false);
    await next(o);
    expect((await rowOf(o)).status).toBe("PENDING");
    expect(cw.notes).toEqual([]);
    await heldPass();
    expect(cw.status).toBe("open");
    await next(o);
    expect((await rowOf(o)).status).toBe("DONE");
    expect(cw.notes).toEqual([outOfHoursNote("opened-for-team")]);
  });

  test("a customer message that lands during the hand-over keeps the conversation with its turn", async () => {
    const o = await owed("resume", since(MIN));
    const faked = globalThis.fetch;
    // The ownership read is the first; the hand-over's own comes after the thread was read.
    let reads = 0;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const url = String(i instanceof Request ? i.url : i);
      if (/\/conversations\/\d+$/.test(url)) {
        reads += 1;
        if (reads === 2) cw.messages.push(customer(12));
      }
      return faked(i, init);
    }) as typeof fetch;
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("PENDING");
  });

  test("a schedule that is closed again does not hold the hand-over", async () => {
    const hours = await suDb.businessHours.create({
      data: {
        tenantId: world.tenantId,
        name: "Fechado agora",
        timezone: "UTC",
        // A minute of the day three days from now, so it is closed whatever the hour the test runs.
        windows: [
          {
            day: (new Date().getUTCDay() + 3) % 7,
            start: "10:00",
            end: "10:01",
          },
        ],
      },
    });
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { businessHoursId: hours.id },
    });
    try {
      await next(o);
      expect(cw.status).toBe("open");
      expect((await rowOf(o)).status).toBe("DONE");
    } finally {
      await suDb.agent.update({
        where: { id: world.agentId },
        data: { businessHoursId: null },
      });
      await suDb.businessHours.delete({ where: { id: hours.id } });
    }
  });

  test("a reply claimed and never sent before the outage is handed over too", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.messageReplyClaim.create({
      data: {
        tenantId: world.tenantId,
        conversationId: o.id,
        messageId: 10,
        reason: "CLAIMED",
        createdAt: new Date(Date.now() - 30 * MIN),
      },
    });
    cw.refuseToggle = true;
    // Its reply can still show up: a minute between the two reads that say it is not there.
    await next(o);
    expect(cw.tried).toEqual([]);
    expect((await rowOf(o)).runAt.getTime()).toBeGreaterThan(
      Date.now() + MIN / 2,
    );
    await aMinuteOn(o);
    await next(o);
    const conv = await suDb.conversation.findUniqueOrThrow({
      where: { id: o.id },
    });
    expect(conv.status).toBe("pending");
    expect(await lostRows()).toBe(0);
    cw.refuseToggle = false;
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("the same answer, never owed before, is tried again by its own row and leaves no other", async () => {
    const o = await owed("resume", { unsent: true });
    await suDb.messageReplyClaim.create({
      data: {
        tenantId: world.tenantId,
        conversationId: o.id,
        messageId: 10,
        reason: "CLAIMED",
        createdAt: new Date(Date.now() - 30 * MIN),
      },
    });
    cw.refuseToggle = true;
    await next(o);
    expect(cw.status).toBe("pending");
    expect((await rowOf(o)).status).toBe("PENDING");
    expect(await lostRows()).toBe(0);
  });

  test("a newer message left out of the answer does not keep the conversation from the team", async () => {
    const o = await owed("resume", { ...since(MIN), notOwed: [11] });
    cw.messages.push(customer(11));
    await suDb.conversation.update({
      where: { id: o.id },
      data: { lastInboundMessageId: 11 },
    });
    await next(o);
    expect(cw.status).toBe("open");
    expect((await rowOf(o)).status).toBe("DONE");
  });

  for (const which of ["open", "resume"] as const)
    test(`${which}: a turn already queued for a newer message goes first`, async () => {
      const o = await owed(which, since(MIN));
      const threadId = o.dedupeKey.slice(o.dedupeKey.indexOf(":") + 1);
      cw.messages.push(customer(12));
      const flush = await suDb.schedulerJob.create({
        data: {
          tenantId: world.tenantId,
          kind: "DEBOUNCE",
          dedupeKey: `debounce:${threadId}`,
          runAt: new Date(Date.now() + MIN),
          payload: { threadId },
        },
      });
      await next(o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect((await rowOf(o)).status).toBe("PENDING");
      await suDb.schedulerJob.update({
        where: { id: flush.id },
        data: { status: "DEAD" },
      });
      await next(o);
      expect(cw.status).toBe("open");
    });

  test("a contact the gate refuses stays out of the team's queue with that hand-off off", async () => {
    for (const [answer, status, note] of [
      [{ code: 200, authorized: false }, "pending", RESUME_NOT_AUTHORIZED_NOTE],
      [{ code: 503, authorized: false }, "open", null],
    ] as const) {
      seq += 100;
      cw.status = "pending";
      cw.notes = [];
      const o = await owed("resume", since(MIN));
      const contact = await suDb.contact.create({
        data: {
          tenantId: world.tenantId,
          chatwootInstanceId: world.instanceId,
          chatwootContactId: 700_000 + seq,
          phone: `+55119${String(80_000_000 + seq)}`,
        },
      });
      await suDb.conversation.update({
        where: { id: o.id },
        data: { contactId: contact.id },
      });
      await suDb.agent.update({
        where: { id: world.agentId },
        data: {
          settings: {
            availability: { outOfHoursAction: "answer_at_opening" },
            contactAuth: {
              enabled: true,
              mode: "always",
              handoffEnabled: false,
              url: outboundUrl("/check"),
            },
          },
        },
      });
      const faked = globalThis.fetch;
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) =>
        String(i instanceof Request ? i.url : i).endsWith("/check")
          ? json({ authorized: answer.authorized }, answer.code)
          : faked(i, init)) as typeof fetch;
      await next(o);
      expect(cw.status).toBe(status);
      if (note !== null) expect(cw.notes).toEqual([note]);
      expect((await rowOf(o)).status).toBe("DONE");
    }
  });

  for (const which of ["open", "resume"] as const)
    test(`${which}: a turn running for a newer message goes first`, async () => {
      const o = await owed(which, since(MIN));
      const threadId = o.dedupeKey.slice(o.dedupeKey.indexOf(":") + 1);
      markTurnInFlight(threadId);
      try {
        await next(o);
      } finally {
        clearTurnInFlight(threadId);
      }
      expect(cw.status).toBe("pending");
      expect((await rowOf(o)).status).toBe("PENDING");
      await next(o);
      expect(cw.status).toBe("open");
    });

  test("another option chosen during the outage does not leave the conversation behind", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { settings: { availability: { outOfHoursAction: "note_only" } } },
    });
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("an agent that only watches now opens nothing, and the team is told", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { mode: "monitoring" },
    });
    try {
      cw.refuseNotes = true;
      await next(o);
      expect((await rowOf(o)).status).toBe("PENDING");
      cw.refuseNotes = false;
      await next(o);
    } finally {
      await suDb.agent.update({
        where: { id: world.agentId },
        data: { mode: "production" },
      });
    }
    expect(cw.status).toBe("pending");
    expect(cw.notes).toHaveLength(1);
    expect(cw.notes[0]).toContain("Alguém da equipe precisa assumir.");
    expect((await rowOf(o)).status).toBe("DONE");
  });

  for (const mode of ["production", "monitoring"] as const)
    test(`${mode}: a note lost before the tries ran out does not silence the late one`, async () => {
      const o = await owed("resume", since(MIN));
      await suDb.conversation.update({
        where: { id: o.id },
        data: { failureNoticeSentAt: new Date(Date.now() - 5 * MIN) },
      });
      await suDb.agent.update({
        where: { id: world.agentId },
        data: { mode },
      });
      try {
        await next(o);
      } finally {
        await suDb.agent.update({
          where: { id: world.agentId },
          data: { mode: "production" },
        });
      }
      expect(cw.notes).toHaveLength(1);
      expect(cw.status).toBe(mode === "production" ? "open" : "pending");
    });

  for (const lost of ["the answer", "the note"] as const)
    test(`an opening that landed without ${lost} is finished by the next try`, async () => {
      const o = await owed("resume", since(MIN));
      cw.loseToggleAnswer = lost === "the answer";
      cw.refuseNotes = true;
      await next(o);
      expect(cw.status).toBe("open");
      expect((await rowOf(o)).status).toBe("PENDING");
      cw.refuseNotes = false;
      await next(o);
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("Ela foi aberta para a equipe assumir.");
      expect((await rowOf(o)).status).toBe("DONE");
    });

  test("a conversation somebody opened before any late try is left alone", async () => {
    const o = await owed("resume", since(MIN));
    cw.status = "open";
    await next(o);
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("an agent in test mode opens nothing, activated or not", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.conversation.update({
      where: { id: o.id },
      data: { testActivatedAt: new Date() },
    });
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { mode: "test" },
    });
    try {
      await next(o);
    } finally {
      await suDb.agent.update({
        where: { id: world.agentId },
        data: { mode: "production" },
      });
    }
    expect(cw.status).toBe("pending");
    expect(cw.notes).toHaveLength(1);
  });

  test("a turn in the way is waited for however often, with no failure note", async () => {
    const o = await owed("resume", { ...since(MIN), waits: 40 });
    const threadId = o.dedupeKey.slice(o.dedupeKey.indexOf(":") + 1);
    markTurnInFlight(threadId);
    try {
      await next(o);
    } finally {
      clearTurnInFlight(threadId);
    }
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("PENDING");
  });

  test("a refused opening announces no status change that Chatwoot never made", async () => {
    const o = await owed("resume", since(MIN));
    cw.refuseToggle = true;
    await next(o);
    const conv = await suDb.conversation.findUniqueOrThrow({
      where: { id: o.id },
    });
    expect(conv.status).toBe("pending");
    expect(conv.statusClaimUntil).toBeNull();
  });

  // A pinned person, and Chatwoot failing one more call right after it opened the conversation.
  for (const broken of ["the note", "the read"] as const)
    test(`${broken} refused right after the opening costs neither the note nor the pinned person`, async () => {
      const o = await owed("resume", since(MIN));
      await suDb.agent.update({
        where: { id: world.agentId },
        data: {
          settings: {
            availability: { outOfHoursAction: "answer_at_opening" },
            handoff: { mode: "pinned", targetAgentId: 44 },
          },
        },
      });
      const faked = globalThis.fetch;
      let assigned = 0;
      let readsLost = broken === "the read";
      cw.refuseNotes = broken === "the note";
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        const url = String(i instanceof Request ? i.url : i);
        if (url.includes("/assignments")) {
          assigned += 1;
          cw.assignee = { id: 44, type: "User" };
        }
        if (
          readsLost &&
          cw.status === "open" &&
          /conversations\/\d+$/.test(url)
        )
          return json({}, 503);
        return faked(i, init);
      }) as typeof fetch;
      await next(o);
      if (broken === "the read") expect(assigned).toBe(1);
      readsLost = false;
      cw.refuseNotes = false;
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(assigned).toBe(1);
      expect((await rowOf(o)).status).toBe("DONE");
    });

  test("a person who takes it as it opens is not replaced by the pinned team", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: {
        settings: {
          availability: { outOfHoursAction: "answer_at_opening" },
          handoff: { mode: "pinned", targetTeamId: 55 },
        },
      },
    });
    const faked = globalThis.fetch;
    let assigned = 0;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const url = String(i instanceof Request ? i.url : i);
      if (url.includes("/assignments")) assigned += 1;
      const res = await faked(i, init);
      if (url.includes("/toggle_status")) cw.assignee = { id: 3, type: "User" };
      return res;
    }) as typeof fetch;
    await next(o);
    expect(cw.status).toBe("open");
    expect(assigned).toBe(0);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("the hand-over lands on the agent's pinned team", async () => {
    const o = await owed("resume", since(MIN));
    await suDb.agent.update({
      where: { id: world.agentId },
      data: {
        settings: {
          availability: { outOfHoursAction: "answer_at_opening" },
          handoff: { mode: "pinned", targetTeamId: 55 },
        },
      },
    });
    const faked = globalThis.fetch;
    const assigned: string[] = [];
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i instanceof Request ? i.url : i).includes("/assignments"))
        assigned.push(String(init?.body));
      return faked(i, init);
    }) as typeof fetch;
    await next(o);
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toContain("55");
  });

  // Every other turn that ends in the same hand-over, lost while Chatwoot is down.
  const LOST = [
    "a debounced burst",
    "a direct turn",
    "a recovery that gave up",
    "a recovery that died",
  ] as const;
  let nobodyAnswers = false;
  async function lose(how: (typeof LOST)[number]) {
    const night = await owed("resume", {});
    if (nobodyAnswers)
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { agentId: null },
      });
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    const threadId = night.dedupeKey.slice(night.dedupeKey.indexOf(":") + 1);
    const conversationId = Number(threadId.split(":")[2]);
    let deliveryRowId: bigint | null = null;
    if (how === "a debounced burst") {
      cw.down = true;
      const row = await suDb.schedulerJob.create({
        data: {
          tenantId: world.tenantId,
          kind: "DEBOUNCE",
          dedupeKey: `debounce:${threadId}`,
          runAt: new Date(),
          status: "DEAD",
          attempts: 5,
          payload: { threadId, lastMessageId: 10 },
        },
      });
      await announceDeadDebounceFlush(
        { ...row, payload: row.payload } as unknown as ClaimedJob,
        "model provider returned 503",
        appDb,
      );
    } else if (how === "a direct turn") {
      await suDb.agent.update({
        where: { id: world.agentId },
        data: { settings: { debounce: { enabled: false } } },
      });
      const normalized = normalizeChatwootEvent({
        event: "message_created",
        id: 10,
        content: "vocês entregam?",
        message_type: "incoming",
        private: false,
        conversation: {
          id: conversationId,
          inbox_id: 7,
          status: "pending",
          contact_inbox: { id: 88_000 + conversationId },
          meta: {
            assignee_type: null,
            assignee: null,
            sender: { id: 700, name: "Cliente" },
          },
          channel: "Channel::WebWidget",
          last_activity_at: Math.floor(Date.now() / 1000),
        },
      });
      if (!normalized) throw new Error("unreachable");
      let modelAsked = false;
      await recordAndProcessChatwootDelivery({
        tenantId: world.tenantId,
        instanceId: world.instanceId,
        deliveryId: `lost-${process.pid}-${conversationId}`,
        agentBotId: 9,
        normalized,
        base: appDb,
        deps: {
          makeModel: () => {
            modelAsked = true;
            cw.down = true;
            return new FailingModel(new Error("model provider returned 400"));
          },
          sleep: async () => {},
        },
      });
      expect(modelAsked).toBe(true);
    } else {
      cw.down = true;
      const row = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId: world.tenantId,
          chatwootInstanceId: world.instanceId,
          deliveryId: `lost-${process.pid}-${conversationId}`,
          event: "message_created",
          status: "DEAD",
          conversationId,
          inboundMessageId: 10,
          routeObserved: false,
        },
      });
      deliveryRowId = row.id;
      await announceUnanswered(world.tenantId, row.id, appDb, {
        readConversation: how === "a recovery that gave up",
      });
    }
    const dedupeKey = lostTurnDedupeKey(threadId);
    const armed = await suDb.schedulerJob.findFirst({
      where: { tenantId: world.tenantId, dedupeKey },
      select: { id: true },
    });
    return { id: night.id, rowId: armed?.id ?? 0n, dedupeKey, deliveryRowId };
  }

  for (const how of LOST)
    test(`${how}, lost while Chatwoot is down, reaches the team when it is back`, async () => {
      const o = await lose(how);
      expect((await rowOf(o)).status).toBe("PENDING");
      await next(o);
      expect((await rowOf(o)).status).toBe("PENDING");
      expect(cw.status).toBe("pending");
      cw.down = false;
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("Ela foi aberta para a equipe assumir.");
      // The turn's own error, not the words for a row that knows none.
      expect(cw.notes[0]).toMatch(/Motivo:\*\* `.+`/);
      expect(cw.notes[0]).not.toContain("could not be opened for the team");
      expect((await rowOf(o)).status).toBe("DONE");
    });

  test("a burst whose newest message has nothing in it is lost with the question before it", async () => {
    const lost = await lose("a debounced burst");
    cw.down = false;
    cw.messages = [customer(9), { ...customer(10), content: "" }];
    await next(lost);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  // A tap whose action the process died in: the recovery that would have ended it gave up.
  test("a lost tap on a fixed action's button reaches the team", async () => {
    const lost = await lose("a recovery that died");
    const convId = Number(lost.dedupeKey.split(":").at(-1));
    const { tenantId } = world;
    const unique = `${process.pid}-${seq}`;
    const integration = await suDb.integrationInstance.create({
      data: { tenantId, catalogType: "GENERIC", name: `erp-${unique}` },
    });
    const definition = await suDb.proactiveMessageDefinition.create({
      data: {
        tenantId,
        agentId: world.agentId,
        key: `lembrete-${unique}`,
        name: "Lembrete",
        template: {},
        options: [],
      },
    });
    const delivery = await suDb.inboundDelivery.create({
      data: {
        tenantId,
        integrationInstanceId: integration.id,
        dedupeKey: `tap-${unique}`,
        payload: {},
      },
    });
    const dispatch = await suDb.proactiveDispatch.create({
      data: {
        tenantId,
        integrationInstanceId: integration.id,
        definitionId: definition.id,
        definitionKey: definition.key,
        eventId: `ev-${unique}`,
        inboundDeliveryId: delivery.id,
        status: "sent",
        chatwootInstanceId: world.instanceId,
        chatwootConversationId: convId,
        chatwootMessageId: 9,
        conversationId: lost.id,
      },
    });
    await suDb.proactiveTap.create({
      data: {
        tenantId,
        dispatchId: dispatch.id,
        chatwootInstanceId: world.instanceId,
        chatwootMessageId: 10,
        optionIndex: 0,
        optionText: "Confirmar",
        behavior: "action",
        outcome: "running",
      },
    });
    cw.down = false;
    cw.messages = [
      {
        ...customer(10),
        content: "Confirmar",
        content_attributes: {
          in_reply_to: 9,
          button_reply: { type: "button_reply", id: "0", title: "Confirmar" },
        },
      },
    ];
    await next(lost);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("a failure that waits for the doubt's row to be written reads it", async () => {
    const o = await doubt(["lost"]);
    const threadId = o.dedupeKey.slice(o.dedupeKey.indexOf(":") + 1);
    await suDb.schedulerJob.deleteMany({ where: { id: o.rowId } });
    let written = () => {};
    const holding = new Promise<void>((resolve) => {
      written = resolve;
    });
    let held = () => {};
    const locked = new Promise<void>((resolve) => {
      held = resolve;
    });
    const doubting = suDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`resume-arm:${threadId}`})::bigint)`;
      held();
      await holding;
      const { id: _, ...row } = o.armed as NonNullable<typeof o.armed>;
      await tx.schedulerJob.create({
        data: { ...row, payload: row.payload as object },
      });
    });
    await locked;
    const failing = oweLostTurn({
      tenantId: world.tenantId,
      instanceId: world.instanceId,
      chatwootConversationId: Number(threadId.split(":")[2]),
      messageId: 10,
      error: new Error("boom"),
      base: appDb,
    });
    // The failure stands behind the doubt's lock.
    await until("the failure to wait for the lock", async () => {
      const [row] = await suDb.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND objid::bigint = (hashtext(${`resume-arm:${threadId}`})::bigint & 4294967295)`;
      return row?.n === 1;
    });
    written();
    await Promise.all([doubting, failing]);
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId: world.tenantId, dedupeKey: o.dedupeKey },
    });
    expect(row.payload).toEqual(o.armed?.payload ?? null);
  });

  for (const [what, over, status] of [
    ["the agent's reply", {}, "pending"],
    ["a person's reply", { sender: { id: 3, type: "user" } }, "pending"],
    ["a private note", { private: true }, "open"],
    [
      "a slow tool's word",
      { content_attributes: { fazer_ai_send_id: "engine:a" } },
      "open",
    ],
    [
      "a named reply",
      { content_attributes: { fazer_ai_send_id: "reply:k:a" } },
      "pending",
    ],
  ] as const)
    test(`a blank message followed by ${what} is ${status === "open" ? "still owed" : "answered"}`, async () => {
      const lost = await lose("a debounced burst");
      cw.down = false;
      cw.messages = [
        customer(9),
        { ...customer(10), content: "" },
        ours(11, over),
      ];
      await next(lost);
      expect(cw.status).toBe(status);
      expect(cw.notes).toHaveLength(status === "open" ? 1 : 0);
    });

  test("a recovery that gave up with Chatwoot up leaves nothing owed", async () => {
    const night = await owed("resume", {});
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    const threadId = night.dedupeKey.slice(night.dedupeKey.indexOf(":") + 1);
    const conversationId = Number(threadId.split(":")[2]);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId: world.tenantId,
        chatwootInstanceId: world.instanceId,
        deliveryId: `up-${process.pid}-${conversationId}`,
        event: "message_created",
        status: "DEAD",
        conversationId,
        inboundMessageId: 10,
        routeObserved: false,
      },
    });
    await announceUnanswered(world.tenantId, row.id, appDb, {
      readConversation: true,
    });
    expect(cw.status).toBe("open");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId: world.tenantId,
          dedupeKey: lostTurnDedupeKey(threadId),
        },
      }),
    ).toBe(0);
  });

  test("an observer's delivery that died leaves the team nothing: no reply was owed", async () => {
    const night = await owed("resume", {});
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    const conversationId = Number(night.dedupeKey.split(":").at(-1));
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId: world.tenantId,
        chatwootInstanceId: world.instanceId,
        deliveryId: `observed-${process.pid}-${conversationId}`,
        event: "message_created",
        status: "DEAD",
        conversationId,
        inboundMessageId: 10,
        routeObserved: true,
      },
    });
    await announceUnanswered(world.tenantId, row.id, appDb, {
      readConversation: false,
    });
    expect(await lostRows()).toBe(0);
  });

  test("a lost turn's row is one of those the customer waits on", async () => {
    const lost = await lose("a debounced burst");
    const threadId = lost.dedupeKey.slice(lost.dedupeKey.indexOf(":") + 1);
    expect(await owedResumeAt(world.tenantId, threadId, appDb)).toEqual(
      (await rowOf(lost)).runAt,
    );
  });

  for (const how of ["a debounced burst", "a recovery that died"] as const)
    test(`${how} on an inbox no agent answers arms nothing`, async () => {
      nobodyAnswers = true;
      try {
        expect((await lose(how)).rowId).toBe(0n);
      } finally {
        nobodyAnswers = false;
        await suDb.inbox.update({
          where: { id: world.inboxDbId },
          data: { agentId: world.agentId },
        });
      }
    });

  for (const how of LOST)
    test(`${how}: a person who answered meanwhile keeps the conversation`, async () => {
      const o = await lose(how);
      cw.down = false;
      cw.messages.push({
        id: 11,
        content: "Oi, entregamos sim.",
        message_type: 1,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
        sender: { id: 3, type: "user" },
      } as never);
      await next(o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect((await rowOf(o)).status).toBe("DONE");
    });

  // Nothing proves that an opening covered the lost turn, so a give-back does not end its row.
  for (const how of LOST)
    test(`${how}: taken by hand and given back before the next try, the team still gets it, once`, async () => {
      const o = await lose(how);
      cw.down = false;
      await suDb.conversation.updateMany({
        where: { id: o.id },
        data: { silenceResetAt: new Date() },
      });
      for (let i = 0; i < 3; i++) await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect((await rowOf(o)).status).toBe("DONE");
      cw.status = "pending";
      await next(o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toHaveLength(1);
    });

  // A reply that was written and whose send Chatwoot neither confirmed nor denied, by a real turn.
  let channel = "Channel::WebWidget";
  async function doubt(
    sends: (typeof cw)["sends"],
    reply = "Entregamos sim.",
    settings: object = {},
    ttsFetch?: typeof fetch,
  ) {
    const night = await owed("resume", {});
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { settings: { debounce: { enabled: false }, ...settings } },
    });
    const threadId = night.dedupeKey.slice(night.dedupeKey.indexOf(":") + 1);
    const conversationId = Number(threadId.split(":")[2]);
    const normalized = normalizeChatwootEvent({
      event: "message_created",
      id: 10,
      content: "vocês entregam?",
      message_type: "incoming",
      private: false,
      conversation: {
        id: conversationId,
        inbox_id: 7,
        status: "pending",
        contact_inbox: { id: 88_000 + conversationId },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 700, name: "Cliente" },
        },
        channel,
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!normalized) throw new Error("unreachable");
    cw.sends = sends;
    let models = 0;
    await recordAndProcessChatwootDelivery({
      tenantId: world.tenantId,
      instanceId: world.instanceId,
      deliveryId: `doubt-${process.pid}-${conversationId}`,
      agentBotId: 9,
      normalized,
      base: appDb,
      deps: {
        makeModel: () => {
          models += 1;
          return new FakeListChatModel({ responses: [reply] });
        },
        sleep: async () => {},
        ...(ttsFetch ? { ttsFetch } : {}),
      },
    });
    expect(models).toBeGreaterThan(0);
    cw.down = false;
    const dedupeKey = lostTurnDedupeKey(threadId);
    const armed = await suDb.schedulerJob.findFirst({
      where: { tenantId: world.tenantId, dedupeKey },
    });
    return { id: night.id, rowId: armed?.id ?? 0n, dedupeKey, armed };
  }
  const replyOf = (o: { armed: { payload: unknown } | null }) =>
    (o.armed as { payload: { reply: { keys: string[]; parts: string[][] } } })
      .payload.reply;
  // As if the read that found no reply had been a minute ago.
  const aMinuteOn = (o: Owed) =>
    suDb.$executeRaw`UPDATE scheduler_jobs SET payload = payload || jsonb_build_object('absentSince', now() - interval '2 minutes') WHERE id = ${o.rowId} AND payload->>'absentSince' IS NOT NULL`;
  // As if the outage had lasted ten minutes more.
  async function tenMinutesOn(o: Owed, readBefore = true) {
    const row = await rowOf(o);
    const payload = row.payload as { owesTeam: string };
    await suDb.schedulerJob.update({
      where: { id: o.rowId },
      data: {
        payload: {
          ...payload,
          owesTeam: new Date(
            Date.parse(payload.owesTeam) - 10 * MIN,
          ).toISOString(),
          ...(readBefore
            ? { absentSince: new Date(Date.now() - 2 * MIN).toISOString() }
            : {}),
        },
      },
    });
    await suDb.$executeRaw`UPDATE message_reply_claims SET created_at = created_at - interval '10 minutes' WHERE conversation_id = ${o.id}`;
  }

  test("a reply Chatwoot never got: the team has the conversation when it is back, and nothing is sent again", async () => {
    const o = await doubt(["refused"]);
    expect(o.armed?.status).toBe("PENDING");
    // A write that commits late has a minute before the first read.
    expect(o.armed?.runAt.getTime()).toBeGreaterThan(Date.now() + MIN / 2);
    // Armed before the mark, which keeps every recovery away: a process that dies between the two must
    // leave the row.
    const delivery = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
      where: { tenantId: world.tenantId, sendUnconfirmedAt: { not: null } },
      orderBy: { id: "desc" },
    });
    expect(o.armed?.createdAt.getTime()).toBeLessThanOrEqual(
      delivery.sendUnconfirmedAt?.getTime() ?? 0,
    );
    cw.down = true;
    await next(o);
    cw.down = false;
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect(cw.notes[0]).toContain("Ela foi aberta para a equipe assumir.");
    expect(cw.messages).toHaveLength(1);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("a reply that landed with its answer lost: the conversation stays with the agent", async () => {
    const o = await doubt(["lost"]);
    expect(o.armed?.status).toBe("PENDING");
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("a reply written late, between the first read and the opening, opens nothing", async () => {
    const o = await doubt(["refused"]);
    await tenMinutesOn(o);
    const sendId = (
      o.armed?.payload as { reply: { parts: string[][] } } | undefined
    )?.reply.parts[0]?.[0];
    const faked = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const read =
        (init?.method ?? "GET") === "GET" &&
        String(i instanceof Request ? i.url : i).includes("/messages");
      const answer = await faked(i, init);
      // The first tail is two reads: the page and its catch-up.
      if (read && ++reads === 2)
        cw.messages.push(
          ours(30, {
            content_attributes: { fazer_ai_send_id: sendId },
          }),
        );
      return answer;
    }) as typeof fetch;
    await next(o);
    globalThis.fetch = faked;
    expect(reads).toBeGreaterThan(2);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  const NOT_THE_REPLY: Record<string, object> = {
    "a private note": { private: true },
    "an activity line": { message_type: 2, sender: null },
    "another turn's reply": {
      content_attributes: { fazer_ai_send_id: "reply:outra:a" },
    },
    "a proactive message": {
      content_attributes: { fazer_ai_send_id: "proactive:1:a" },
    },
    "a slow tool's word": {
      content_attributes: { fazer_ai_send_id: "engine-1" },
    },
  };
  for (const [what, over] of Object.entries(NOT_THE_REPLY))
    test(`${what} is not the reply: the team has the conversation`, async () => {
      const o = await doubt(["refused"]);
      cw.messages.push(ours(30, over));
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
    });

  test("a Chatwoot that stores no send id: the bot's message after the customer's is the reply", async () => {
    const o = await doubt(["refused"]);
    cw.messages.push(ours(30));
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  // One row of each kind Chatwoot can list after the customer's message, against the three rows that ask
  // whether it was answered: a lost message with nothing in it for a model, a claim with no reply, and a
  // reply in doubt, which only its own id or a nameless message of the bot settles.
  const named = (id: string) => ({
    content_attributes: { fazer_ai_send_id: id },
  });
  const KINDS: [string, object, { answers: boolean; settlesDoubt: boolean }][] =
    [
      ["a private note", { private: true }, no()],
      ["an activity line", { message_type: 2, sender: null }, no()],
      ["an automation's message", { sender: null }, no()],
      [
        "an automation's message, stamped once it was sent",
        { sender: null, content_attributes: { external_created_at: 1 } },
        no(),
      ],
      ["a greeting or a survey", { sender: null, message_type: 3 }, no()],
      [
        "a reply typed on the paired phone",
        {
          sender: null,
          content_attributes: { external_sender_name: "WhatsApp" },
        },
        { answers: true, settlesDoubt: true },
      ],
      [
        "a person's reply",
        { sender: { id: 3, type: "user" } },
        { answers: true, settlesDoubt: true },
      ],
      ["a slow tool's word", named("engine:a"), no()],
      [
        "a message the platform posted for the team",
        {
          sender: { id: 3, type: "user" },
          content_attributes: { fazer_ai_platform_sent: true },
        },
        no(),
      ],
      [
        "a reaction",
        { content: "👍", content_attributes: { is_reaction: true } },
        no(),
      ],
      ["a proactive message", named("proactive:1:a"), no()],
      [
        "a reply of the agent's, by name",
        named("reply:outra:a"),
        { answers: true, settlesDoubt: false },
      ],
      [
        "a file of the agent's",
        {
          ...named("engine:a"),
          attachments: [
            { id: 1, file_type: "image", data_url: "https://x/y.png" },
          ],
        },
        { answers: true, settlesDoubt: false },
      ],
    ];
  function no() {
    return { answers: false, settlesDoubt: false };
  }
  const ASKED = {
    "a blank message lost": async () => {
      const o = await lose("a debounced burst");
      cw.down = false;
      Object.assign(cw.messages[0] ?? {}, { content: "" });
      return o;
    },
    "a claim with no reply": async () => {
      const o = await lose("a recovery that gave up");
      cw.down = false;
      await suDb.messageReplyClaim.create({
        data: {
          tenantId: world.tenantId,
          conversationId: o.id,
          messageId: 10,
          reason: "CLAIMED",
          createdAt: new Date(Date.now() - 10 * MIN),
        },
      });
      await next(o);
      await aMinuteOn(o);
      return o;
    },
    "a reply in doubt": async () => {
      const o = await doubt(["refused"]);
      await tenMinutesOn(o);
      return o;
    },
  };
  for (const [asked, arrange] of Object.entries(ASKED))
    for (const [what, over, how] of KINDS) {
      const ends =
        asked === "a reply in doubt" ? how.settlesDoubt : how.answers;
      test(`${asked}, then ${what}: ${ends ? "answered" : "the team has it"}`, async () => {
        await suDb.inbox.update({
          where: { id: world.inboxDbId },
          data: { provider: "baileys" },
        });
        const o = await arrange();
        cw.messages.push(ours(30, over));
        await next(o);
        await suDb.inbox.update({
          where: { id: world.inboxDbId },
          data: { provider: null },
        });
        expect(cw.status).toBe(ends ? "pending" : "open");
        expect(cw.notes).toHaveLength(ends ? 0 : 1);
        expect((await rowOf(o)).status).toBe("DONE");
      });
    }

  for (const [what, over, late] of [
    ["a person's reply", { sender: { id: 3, type: "user" } }, true],
    ["an automation's message", { sender: null }, false],
  ] as const)
    test(`${what} written between the first read and the opening of a blank message ${late ? "keeps it with the agent" : "stops nothing"}`, async () => {
      const o = await ASKED["a blank message lost"]();
      const faked = globalThis.fetch;
      let reads = 0;
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        const read =
          (init?.method ?? "GET") === "GET" &&
          String(i instanceof Request ? i.url : i).includes("/messages");
        const answer = await faked(i, init);
        if (read && ++reads === 2) cw.messages.push(ours(30, over));
        return answer;
      }) as typeof fetch;
      await next(o);
      globalThis.fetch = faked;
      expect(reads).toBeGreaterThan(2);
      expect(cw.status).toBe(late ? "pending" : "open");
      await next(o);
      expect(cw.status).toBe(late ? "pending" : "open");
      expect(cw.notes).toHaveLength(late ? 0 : 1);
    });

  // What people did in Chatwoot during the outage, with no webhook told.
  const TAKEN = {
    "a person has it": () => {
      cw.status = "open";
      cw.assignee = { id: 55, type: "User" };
    },
    "it was resolved": () => {
      cw.status = "resolved";
    },
    "somebody opened it": () => {
      cw.status = "open";
    },
  };
  for (const how of LOST)
    for (const [what, take] of Object.entries(TAKEN))
      for (const seen of ["ahead of", "behind"] as const)
        test(`${how} lost, and ${what} when Chatwoot is back, its version ${seen} the mirror's: no note`, async () => {
          const o = await lose(how);
          await next(o);
          take();
          cw.movedAt = new Date(
            Date.now() + (seen === "behind" ? -30 : 30) * MIN,
          );
          if (seen === "behind")
            await suDb.conversation.update({
              where: { id: o.id },
              data: {
                lastEventAt: new Date(),
                chatwootStatusAt: Date.now(),
                chatwootAssigneeAt: Date.now(),
              },
            });
          cw.down = false;
          for (let i = 0; i < 3; i++) await next(o);
          expect(cw.notes).toEqual([]);
          expect(cw.status).toBe(
            what === "it was resolved" ? "resolved" : "open",
          );
          expect((await rowOf(o)).status).toBe("DONE");
        });

  // Told by an operator while Chatwoot is down, and still so when it is back.
  for (const how of LOST)
    for (const what of [
      "switched off",
      "taken off the inbox",
      "replaced on the inbox",
      "deleted",
    ] as const)
      test(`${how} lost, and an agent ${what} for the rest of the outage: the conversation is opened`, async () => {
        const o = await lose(how);
        const bots = await suDb.chatwootAgentBot.findMany({
          where: { agentId: world.agentId },
        });
        await suDb.conversation.update({
          where: { id: o.id },
          data: { lastInboundMessageId: 10 },
        });
        await next(o);
        if (what === "deleted") {
          // What a delete leaves: no agent and no bot of its own.
          await bindTo(null);
          await suDb.chatwootAgentBot.deleteMany({
            where: { agentId: world.agentId },
          });
        } else await CHANGES[what](true);
        await alone(o);
        // The pass to its end, each look past its ten minutes, and the row after it.
        const rounds = async (n: number) => {
          for (let i = 0; i < n; i++) {
            await suDb.$executeRaw`UPDATE scheduler_jobs SET payload = payload || jsonb_build_object('answerSince', now() - interval '20 minutes', 'answerUntil', now() - interval '20 minutes') WHERE dedupe_key = ${heldConversationsKey(world.inboxDbId)}`;
            await suDb.conversation.updateMany({
              where: { id: o.id, statusClaimUntil: { not: null } },
              data: { statusClaimUntil: new Date(0) },
            });
            await heldPass();
            await next(o);
          }
        };
        await rounds(4);
        expect(cw.status).toBe("pending");
        cw.down = false;
        await rounds(4);
        await suDb.chatwootAgentBot.createMany({
          data: bots,
          skipDuplicates: true,
        });
        expect(cw.status).toBe("open");
        // The pass opens in silence, and the row says why.
        expect(cw.notes).toHaveLength(how === "a debounced burst" ? 1 : 0);
        expect((await rowOf(o)).status).toBe("DONE");
      });

  describe("the inbox given to an agent with a bot of its own during the outage", () => {
    const handTo = async (settings: object = {}) => {
      const other = await suDb.agent.create({
        data: {
          tenantId: world.tenantId,
          name: "Outro",
          systemPrompt: ".",
          settings,
        },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId: world.tenantId,
          chatwootInstanceId: world.instanceId,
          agentId: other.id,
          chatwootAgentBotId: 12,
          accessToken: encryptJson("OTHER"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `other-${process.pid}-${seq}`,
          name: "Outro",
        },
      });
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { agentId: other.id },
      });
    };
    afterEach(async () => {
      await suDb.chatwootAgentBot.deleteMany({
        where: { chatwootAgentBotId: 12 },
      });
    });
    const opens = async (o: Owed) => {
      cw.down = false;
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect((await rowOf(o)).status).toBe("DONE");
    };

    test("still held by the bot of the one that left: opened", async () => {
      const o = await lose("a debounced burst");
      await handTo();
      cw.assignee = { id: 9, type: "AgentBot" };
      await opens(o);
    });

    test("half a reply of the one that left is no answer", async () => {
      const o = await doubt(["lands", "refused"], TWO_PARTS, inParts);
      await handTo();
      await tenMinutesOn(o);
      await opens(o);
    });

    test("nor is the word its slow tool had left", async () => {
      const o = await lose("a debounced burst");
      await handTo();
      cw.messages.push(
        ours(30, { content_attributes: { fazer_ai_send_id: "engine:a" } }),
      );
      await opens(o);
    });

    test("the new one's contact gate and pinned team are not asked", async () => {
      const o = await owed("resume", since(MIN));
      const contact = await suDb.contact.create({
        data: {
          tenantId: world.tenantId,
          chatwootInstanceId: world.instanceId,
          chatwootContactId: 800_000 + seq,
          phone: `+55119${String(90_000_000 + seq)}`,
        },
      });
      await suDb.conversation.update({
        where: { id: o.id },
        data: { contactId: contact.id },
      });
      await handTo({
        contactAuth: {
          enabled: true,
          mode: "always",
          handoffEnabled: false,
          url: outboundUrl("/check"),
        },
        handoff: { mode: "pinned", targetTeamId: 55 },
      });
      const faked = globalThis.fetch;
      const asked: string[] = [];
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        const url = String(i instanceof Request ? i.url : i);
        if (url.endsWith("/check") || url.includes("/assignments"))
          asked.push(url);
        return url.endsWith("/check")
          ? json({ authorized: false })
          : faked(i, init);
      }) as typeof fetch;
      await opens(o);
      expect(asked).toEqual([]);
    });

    test("the pass still to run holds back no row the mirror calls open", async () => {
      const o = await lose("a debounced burst");
      await CHANGES["replaced on the inbox"](true);
      await opens(o);
      // An agent with no bot yet: the note is signed by the one that left, not by the account's admin.
      expect(cw.signedAs).toEqual(["BOT"]);
    });
  });

  test("an opening owed by an agent deleted since, with no pass left to look: opened, with the note", async () => {
    const o = await owed("open");
    const bots = await suDb.chatwootAgentBot.findMany({
      where: { agentId: world.agentId },
    });
    cw.down = true;
    for (let i = 0; i < 6; i++) await next(o);
    await bindTo(null);
    await suDb.chatwootAgentBot.deleteMany({
      where: { agentId: world.agentId },
    });
    await suDb.schedulerJob.deleteMany({
      where: { dedupeKey: heldConversationsKey(world.inboxDbId) },
    });
    cw.down = false;
    await next(o);
    await suDb.chatwootAgentBot.createMany({ data: bots });
    expect(cw.status).toBe("open");
    expect(cw.notes).toEqual([outOfHoursNote("opened-for-team")]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  // The agent deleted, the inbox with no other, and the conversation `pending` on a bot when Chatwoot is back.
  // The deletion keeps the id of its own bot in `retiredBotIds`.
  for (const which of ["open", "resume", "lost"] as const)
    for (const [who, when, opened] of [
      ["the deleted agent's bot", "at the first read", true],
      ["another vendor's bot", "at the first read", false],
      ["another vendor's bot", "right before the opening", false],
    ] as const)
      test(`${which}: the agent deleted, and ${who} holds the conversation ${when}: ${opened ? "the team has it" : "it is left with that bot"}`, async () => {
        const o =
          which === "lost"
            ? await lose("a debounced burst")
            : await owed(which, since(MIN));
        const bots = await suDb.chatwootAgentBot.findMany({
          where: { agentId: world.agentId },
        });
        await suDb.chatwootInstance.update({
          where: { id: world.instanceId },
          data: { retiredBotIds: [9] },
        });
        await suDb.inbox.update({
          where: { id: world.inboxDbId },
          data: { agentId: null },
        });
        await suDb.chatwootAgentBot.deleteMany({
          where: { agentId: world.agentId },
        });
        cw.down = false;
        const holder = { id: opened ? 9 : 77, type: "AgentBot" };
        if (when === "at the first read") cw.assignee = holder;
        else {
          const faked = globalThis.fetch;
          let reads = 0;
          globalThis.fetch = (async (
            i: RequestInfo | URL,
            init?: RequestInit,
          ) => {
            const url = String(i instanceof Request ? i.url : i);
            if (/\/conversations\/\d+$/.test(url) && ++reads === 2)
              cw.assignee = holder;
            return faked(i, init);
          }) as typeof fetch;
        }
        for (let i = 0; i < 3; i++) await next(o);
        await suDb.chatwootAgentBot.createMany({ data: bots });
        await suDb.chatwootInstance.update({
          where: { id: world.instanceId },
          data: { retiredBotIds: [] },
        });
        expect(cw.status).toBe(opened ? "open" : "pending");
        expect(cw.notes).toHaveLength(opened ? 1 : 0);
        expect((await rowOf(o)).status).toBe("DONE");
      });

  // The customer's next message, as Chatwoot delivers it, and how many times a model was asked.
  async function writesAgain(
    o: Owed,
    id: number,
    settings: object = {},
    model: BaseChatModel = new FakeListChatModel({
      responses: ["Entregamos sim."],
    }),
  ): Promise<number> {
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { settings: { debounce: { enabled: false }, ...settings } },
    });
    cw.messages.push({
      ...customer(id),
      created_at: Math.floor(Date.now() / 1000),
    });
    const conversationId = Number(o.dedupeKey.split(":").at(-1));
    const normalized = normalizeChatwootEvent({
      event: "message_created",
      id,
      content: "oi?",
      message_type: "incoming",
      private: false,
      created_at: Math.floor(Date.now() / 1000),
      conversation: {
        id: conversationId,
        inbox_id: 7,
        status: "pending",
        contact_inbox: { id: 88_000 + conversationId },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 700, name: "Cliente" },
        },
        channel: "Channel::WebWidget",
        last_activity_at: Math.floor(Date.now() / 1000) + 1,
      },
    });
    if (!normalized) throw new Error("unreachable");
    cw.sends = ["lands"];
    let asked = 0;
    await recordAndProcessChatwootDelivery({
      tenantId: world.tenantId,
      instanceId: world.instanceId,
      deliveryId: `again-${process.pid}-${conversationId}-${id}`,
      agentBotId: 9,
      normalized,
      base: appDb,
      deps: {
        makeModel: () => {
          asked += 1;
          return model;
        },
        sleep: async () => {},
      },
    });
    return asked;
  }
  // The row at its time, with the hand-over that failed `minutes` ago and what the gate wrote since kept
  // where they stood from each other.
  async function laterOn(o: Owed, minutes: number) {
    await suDb.$executeRaw`UPDATE conversations SET status_claim_until = status_claim_until - make_interval(mins => ${minutes}::int) WHERE id = ${o.id}`;
    await suDb.$executeRaw`UPDATE message_reply_claims SET created_at = created_at - make_interval(mins => ${minutes}::int) WHERE conversation_id = ${o.id}`;
    await suDb.$executeRaw`UPDATE reply_dispensals SET created_at = created_at - make_interval(mins => ${minutes}::int) WHERE conversation_id = ${o.id}`;
    await suDb.schedulerJob.update({
      where: { id: o.rowId },
      data: { runAt: new Date(0) },
    });
    const [job] = await claimDueByKeyPrefix(
      KIND,
      o.dedupeKey,
      1,
      appDb,
      world.tenantId,
    );
    if (job) await runClaimed(job, appDb);
  }

  test("the customer wrote again while the mirror held the hand-over that failed: the team has it", async () => {
    const o = await lose("a debounced burst");
    cw.down = false;
    expect(await writesAgain(o, 11)).toBe(0);
    await laterOn(o, 1);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("the customer wrote again once the hand-over's claim ran out: the agent answers, and nothing is opened", async () => {
    const o = await lose("a debounced burst");
    cw.down = false;
    await suDb.conversation.update({
      where: { id: o.id },
      data: { statusClaimUntil: new Date(Date.now() - 1000) },
    });
    expect(await writesAgain(o, 11)).toBe(1);
    await laterOn(o, 1);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  // The input guardrail answers in the agent's place, before the model runs.
  for (const action of ["template", "handoff"] as const)
    test(`the customer wrote again and the input guardrail answered (${action}): the row tells the team nothing`, async () => {
      const o = await lose("a debounced burst");
      cw.down = false;
      await suDb.conversation.update({
        where: { id: o.id },
        data: { statusClaimUntil: new Date(Date.now() - 1000) },
      });
      const { credentialRef } = (
        await suDb.agent.findUniqueOrThrow({ where: { id: world.agentId } })
      ).modelConfig as { credentialRef: string };
      await writesAgain(
        o,
        11,
        {
          guardrails: {
            enabled: true,
            provider: "openai",
            model: "guard",
            credentialRef,
            input: {
              enabled: true,
              action,
              checks: { toxicity: true },
              templateMessage: "Não posso ajudar com isso.",
              handoffMessage: "Vou chamar uma pessoa.",
            },
            output: { enabled: false },
          },
        },
        guardrailModel(async () => ({
          content: JSON.stringify({
            violated: true,
            categories: ["toxicity"],
            rationale: "r",
          }),
        })),
      );
      expect(cw.tried).toHaveLength(1);
      const before = [...cw.notes];
      // An earlier try of the row had asked for the opening.
      const { payload } = await rowOf(o);
      await suDb.schedulerJob.update({
        where: { id: o.rowId },
        data: { payload: { ...(payload as object), teamOpening: true } },
      });
      await laterOn(o, 10);
      await laterOn(o, 10);
      expect(cw.notes).toEqual(before);
      expect(cw.status).toBe(action === "handoff" ? "open" : "pending");
      expect((await rowOf(o)).status).toBe("DONE");
      expect(replyKeyOf(cw.tried[0])).not.toBeNull();
    });

  // The mirror holds the hand-over for 45 seconds, and the gate records the message once it is in memory.
  for (const [when, seconds, as, opened] of [
    ["before the hand-over's claim", -60, "a message", false],
    ["as it began", -44, "a message", true],
    ["during it", -20, "a range", true],
    ["seconds after it", 30, "a message", true],
    ["well after it", 120, "a message", false],
  ] as const)
    test(`a newer message recorded as settled ${when}, as ${as}: ${opened ? "the team has it" : "the agent chose silence"}`, async () => {
      const o = await lose("a debounced burst");
      cw.down = false;
      cw.messages.push(customer(11));
      const { statusClaimUntil } = await suDb.conversation.findUniqueOrThrow({
        where: { id: o.id },
      });
      const of = {
        tenantId: world.tenantId,
        conversationId: o.id,
        createdAt: new Date(
          (statusClaimUntil as Date).getTime() + seconds * 1000,
        ),
      };
      if (as === "a range")
        await suDb.replyDispensal.create({
          data: { ...of, fromMessageId: 10, toMessageId: 11 },
        });
      else
        await suDb.messageReplyClaim.create({
          data: { ...of, messageId: 11, reason: "DISPENSED" },
        });
      await laterOn(o, 5);
      expect(cw.status).toBe(opened ? "open" : "pending");
      expect(cw.notes).toHaveLength(opened ? 1 : 0);
      expect((await rowOf(o)).status).toBe("DONE");
    });

  test("our own claim on the mirror is not read as an opening when another bot has the conversation", async () => {
    const o = await owed("resume", { ...since(MIN), teamOpening: true });
    await suDb.conversation.update({
      where: { id: o.id },
      data: {
        status: "open",
        statusClaimFrom: "pending",
        statusClaimUntil: new Date(Date.now() + 30_000),
      },
    });
    cw.assignee = { id: 77, type: "AgentBot" };
    await laterOn(o, 0);
    expect(cw.notes).toEqual([]);
    expect(cw.status).toBe("pending");
    expect((await rowOf(o)).status).toBe("DONE");
  });

  // The option that opens every message for the team, whose tries ran out with Chatwoot down.
  for (const what of ["switched off", "replaced on the inbox"] as const)
    test(`an opening owed, and an agent ${what} for the rest of the outage: the conversation is opened`, async () => {
      const o = await owed("open");
      await settledByHours(o);
      await alone(o);
      cw.down = true;
      for (let i = 0; i < 6; i++) await next(o);
      await CHANGES[what](true);
      for (let i = 0; i < 4; i++) {
        await suDb.$executeRaw`UPDATE scheduler_jobs SET payload = payload || jsonb_build_object('answerSince', now() - interval '20 minutes', 'answerUntil', now() - interval '20 minutes') WHERE dedupe_key = ${heldConversationsKey(world.inboxDbId)}`;
        await heldPass();
        await next(o);
      }
      expect(cw.status).toBe("pending");
      cw.down = false;
      await suDb.conversation.updateMany({
        where: { id: o.id, statusClaimUntil: { not: null } },
        data: { statusClaimUntil: new Date(0) },
      });
      for (let i = 0; i < 4; i++) {
        await heldPass();
        await next(o);
      }
      expect(cw.status).toBe("open");
      expect((await rowOf(o)).status).toBe("DONE");
    });

  for (const [what, take] of Object.entries(TAKEN).slice(0, 2))
    test(`an opening owed, and ${what} when Chatwoot is back, with the mirror behind: no note`, async () => {
      const o = await owed("open");
      cw.down = true;
      for (let i = 0; i < 6; i++) await next(o);
      take();
      cw.movedAt = new Date(Date.now() - 30 * MIN);
      await suDb.conversation.update({
        where: { id: o.id },
        data: {
          lastEventAt: new Date(),
          chatwootStatusAt: Date.now(),
          chatwootAssigneeAt: Date.now(),
          statusClaimUntil: new Date(0),
        },
      });
      cw.down = false;
      await next(o);
      expect(cw.notes).toEqual([]);
      expect((await rowOf(o)).status).toBe("DONE");
    });

  describe("a reply the channel refused", () => {
    const refuse = (error = "131026: Message undeliverable") => {
      const m = cw.messages.at(-1) as {
        id: number;
        content_attributes: object;
      };
      Object.assign(m, {
        status: "failed",
        content_attributes: { ...m.content_attributes, external_error: error },
      });
      return m.id;
    };
    const resend = (id: number, status: "PENDING" | "DONE") =>
      suDb.schedulerJob.create({
        data: {
          tenantId: world.tenantId,
          kind: "MEDIA_TEXT_FALLBACK",
          dedupeKey: mediaFallbackDedupeKey(world.instanceId, id),
          status,
          runAt: new Date(Date.now() + MIN),
          payload: {},
        },
      });

    test("for good: the team has it, once", async () => {
      const o = await doubt(["lost"]);
      refuse();
      await tenMinutesOn(o);
      for (let i = 0; i < 3; i++) await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("131026");
      expect((await rowOf(o)).status).toBe("DONE");
    });

    test("one part of two: the team has it, told the reply is incomplete", async () => {
      const o = await doubt(["lands", "lost"], TWO_PARTS, inParts);
      refuse();
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain(INCOMPLETE);
    });

    for (const lands of [true, false])
      test(`with its resend on the way, which ${lands ? "lands: answered" : "is refused too: the team has it"}`, async () => {
        const o = await doubt(["lost"]);
        const id = refuse("130472: try again");
        const job = await resend(id, "PENDING");
        await tenMinutesOn(o);
        await next(o);
        await next(o);
        expect(cw.status).toBe("pending");
        const row = await rowOf(o);
        expect(row.status).toBe("PENDING");
        expect(row.runAt.getTime()).toBeGreaterThan(Date.now() + MIN);
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "DONE" },
        });
        const key = String(replyOf(o).keys[0]);
        cw.messages.push(
          ours(40, {
            content_attributes: {
              fazer_ai_send_id: `reply:${key}:channel-resend:${id}`,
              ...(lands ? {} : { external_error: "130472: try again" }),
            },
            ...(lands ? {} : { status: "failed" }),
          }),
        );
        await next(o);
        expect(cw.status).toBe(lands ? "pending" : "open");
        expect(cw.notes).toHaveLength(lands ? 0 : 1);
        expect((await rowOf(o)).status).toBe("DONE");
      });

    test("just now, with its webhook still to come: waits for the resend it arms", async () => {
      const o = await doubt(["lost"]);
      refuse("130472: try again");
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("pending");
      expect((await rowOf(o)).status).toBe("PENDING");
      Object.assign(cw.messages.at(-1) ?? {}, {
        created_at: Math.floor((Date.now() - 11 * MIN) / 1000),
      });
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
    });

    test("with the error alone, before its status says so: the team has it", async () => {
      const o = await doubt(["lost"]);
      refuse();
      Object.assign(cw.messages.at(-1) ?? {}, { status: "sent" });
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes[0]).toContain("131026");
    });

    test("on a Chatwoot that stores no send id: the note gives the channel's error", async () => {
      const o = await doubt(["lost"]);
      refuse();
      const m = cw.messages.at(-1) as {
        content_attributes: Record<string, unknown>;
      };
      delete m.content_attributes.fazer_ai_send_id;
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes[0]).toContain("131026");
    });

    for (const blank of [false, true])
      test(`beside a message with no send id${blank ? ", over a blank message" : ""}: that one is not the reply`, async () => {
        const o = await doubt(["lost"]);
        refuse();
        cw.messages.push(ours(31));
        if (blank) Object.assign(cw.messages[0] ?? {}, { content: "" });
        await tenMinutesOn(o);
        await next(o);
        expect(cw.status).toBe("open");
        expect(cw.notes).toHaveLength(1);
      });

    // A refused message of the agent, just now, whose resend can still be armed.
    const refusedOurs = (id: number, over: object = {}) =>
      ours(id, {
        status: "failed",
        content_attributes: { external_error: "130472: try again" },
        ...over,
      });
    for (const [when, id, waits] of [
      ["after the lost message", 30, true],
      ["before it", 5, false],
    ] as const)
      test(`another message of the agent, ${when}: ${waits ? "its resend is waited for" : "it is not this turn's"}`, async () => {
        const o = await lose("a debounced burst");
        cw.down = false;
        cw.messages.push(refusedOurs(id));
        await next(o);
        expect(cw.status).toBe(waits ? "pending" : "open");
        if (waits) {
          expect((await rowOf(o)).status).toBe("PENDING");
          Object.assign(cw.messages.at(-1) ?? {}, {
            created_at: Math.floor((Date.now() - 11 * MIN) / 1000),
          });
          await next(o);
          await aMinuteOn(o);
          await next(o);
          expect(cw.status).toBe("open");
        }
        expect(cw.notes).toHaveLength(1);
        expect(cw.notes[0]?.includes("130472")).toBe(waits);
      });

    test("another turn's message, refused beside a reply in doubt: neither waited for nor given as the reason", async () => {
      const o = await doubt(["refused"]);
      cw.messages.push(
        refusedOurs(30, {
          content_attributes: {
            external_error: "130472: try again",
            fazer_ai_send_id: "reply:another",
          },
        }),
      );
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).not.toContain("130472");
    });

    test("a customer's message with an error on it is still the customer's", async () => {
      const o = await owed("resume", since(MIN));
      cw.messages = [
        { ...customer(10), content_attributes: { external_error: "131051" } },
      ];
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
    });

    test("in a row that owes the team nothing yet: the channel's own path, and nothing opened", async () => {
      const o = await owed("open");
      cw.messages.push(refusedOurs(30, { sender: { id: 3, type: "user" } }));
      await next(o);
      expect(cw.status).toBe("pending");
      expect(cw.tried).toEqual([]);
      expect((await rowOf(o)).status).toBe("DONE");
    });

    test("by a person who wrote meanwhile: nobody was answered", async () => {
      const o = await lose("a direct turn");
      cw.down = false;
      cw.messages.push(
        ours(30, { sender: { id: 3, type: "user" }, status: "failed" }),
      );
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
    });
  });

  test("the customer wrote again after a reply in doubt: it is looked for twice all the same", async () => {
    const o = await doubt(["refused"]);
    cw.messages.push(customer(11));
    await tenMinutesOn(o, false);
    await next(o);
    expect(cw.status).toBe("pending");
    await aMinuteOn(o);
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("a reply that shows up ten seconds after Chatwoot is back: the first read waits a minute, and nobody is told", async () => {
    const o = await doubt(["refused"]);
    const sendId = replyOf(o).parts[0]?.[0];
    // The five minutes from the send went by during the outage.
    await tenMinutesOn(o, false);
    cw.down = true;
    await next(o);
    cw.down = false;
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    const row = await rowOf(o);
    expect(row.status).toBe("PENDING");
    expect(row.runAt.getTime()).toBeGreaterThan(Date.now() + 55_000);
    cw.messages.push(
      ours(30, { content_attributes: { fazer_ai_send_id: sendId } }),
    );
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  test("Chatwoot back right after a try of a long outage: the team has the conversation within fifteen minutes", async () => {
    const o = await doubt(["refused"]);
    const row = await rowOf(o);
    await suDb.schedulerJob.update({
      where: { id: o.rowId },
      data: {
        payload: {
          ...(row.payload as object),
          owesTeam: since(10 * 60 * MIN).owesTeam,
        },
      },
    });
    await suDb.$executeRaw`UPDATE message_reply_claims SET created_at = created_at - interval '10 hours' WHERE conversation_id = ${o.id}`;
    // How long the row waits after each try, plus the scheduler's own tick.
    let waited = 0;
    const tryNow = async () => {
      await next(o);
      const after = await rowOf(o);
      if (after.status === "PENDING")
        waited +=
          after.runAt.getTime() -
          Date.now() +
          config.schedulerWorker.intervalMs;
    };
    cw.down = true;
    await tryNow();
    cw.down = false;
    await tryNow();
    expect(cw.status).toBe("pending");
    await aMinuteOn(o);
    await tryNow();
    expect(cw.status).toBe("open");
    // Past an hour of outage the pace is at its slowest.
    expect(waited).toBeGreaterThan(13 * MIN);
    expect(waited).toBeLessThan(15 * MIN);
  });

  test("a second outage starts the minute over", async () => {
    const o = await doubt(["refused"]);
    await tenMinutesOn(o, false);
    await next(o);
    cw.down = true;
    await aMinuteOn(o);
    await next(o);
    cw.down = false;
    await next(o);
    expect(cw.status).toBe("pending");
    await aMinuteOn(o);
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  // A burst flushed once, as the scheduler runs it.
  async function burst(
    sends: (typeof cw)["sends"],
    model: () => unknown,
    settings: object = {},
  ) {
    const night = await owed("resume", {});
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    await suDb.agent.update({
      where: { id: world.agentId },
      data: {
        settings: {
          debounce: { enabled: true },
          ...inParts,
          sendImage: { allowedHosts: ["cdn.loja.com.br"] },
          ...settings,
        },
      },
    });
    const threadId = night.dedupeKey.slice(night.dedupeKey.indexOf(":") + 1);
    const job = await suDb.schedulerJob.create({
      data: {
        tenantId: world.tenantId,
        kind: "DEBOUNCE",
        dedupeKey: `debounce:${threadId}`,
        runAt: new Date(),
        status: "CLAIMED",
        attempts: 1,
        payload: { threadId, lastMessageId: 10 },
      },
    });
    cw.sends = sends;
    const flush = () =>
      flushDebounceJob({
        job: job as unknown as ClaimedJob,
        base: appDb,
        deps: {
          makeModel: model as never,
          sleep: async () => {},
          imageDeps: {
            fetchImpl: (async () =>
              new Response(
                Buffer.from(
                  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
                  "base64",
                ),
                { headers: { "content-type": "image/png" } },
              )) as unknown as typeof fetch,
            assertSafe: async (u: string) => new URL(u),
          },
        },
      }).then(
        () => "done",
        () => "threw",
      );
    const first = await flush();
    const dedupeKey = lostTurnDedupeKey(threadId);
    const armed = await suDb.schedulerJob.findFirst({
      where: { tenantId: world.tenantId, dedupeKey },
    });
    return {
      id: night.id,
      rowId: armed?.id ?? 0n,
      dedupeKey,
      armed,
      first,
      job,
      flush,
    };
  }
  const says = (text: string) => () =>
    new FakeListChatModel({ responses: [text] });
  const REFUSED: Record<string, () => unknown> = {
    "a text": says("Entregamos sim."),
    "only a file": () =>
      new ScriptedSilenceModel([
        {
          text: "",
          calls: [
            {
              name: "send_image",
              args: { url: "https://cdn.loja.com.br/mapa.png" },
            },
          ],
        },
        { text: "" },
      ]),
  };
  for (const [what, model] of Object.entries(REFUSED))
    test(`a burst whose answer, ${what}, was refused reaches the team once, and is not answered again`, async () => {
      const o = await burst(["turned down"], model);
      expect(o.first).toBe("threw");
      expect(cw.tried).toHaveLength(1);
      expect(o.armed?.status).toBe("PENDING");
      // The flush still has a try: the row waits for it.
      await suDb.schedulerJob.update({
        where: { id: o.job.id },
        data: { status: "PENDING" },
      });
      await next(o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect(await o.flush()).toBe("done");
      expect(cw.tried).toHaveLength(1);
      await suDb.schedulerJob.update({
        where: { id: o.job.id },
        data: { status: "DONE" },
      });
      await next(o);
      await aMinuteOn(o);
      await next(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("não conseguiu responder");
      expect((await rowOf(o)).status).toBe("DONE");
      expect(cw.tried).toHaveLength(1);
    });

  for (const [what, sends] of [
    ["refused for certain", ["turned down"]],
    ["in doubt", ["refused"]],
  ] as const)
    test(`a burst of two messages, its answer ${what}, owes both`, async () => {
      cw.messages.unshift(customer(9));
      const o = await burst([...sends], says("Entregamos sim."));
      expect(o.armed?.payload).toMatchObject({
        sinceMessageId: 9,
        lastSilencedId: 10,
      });
    });

  describe("a burst whose process died after claiming the reply", () => {
    // What the death leaves: the messages claimed, nothing in doubt and no error, and the job back in line.
    async function died(
      over: {
        settings?: object;
        last?: number;
        claimed?: number[];
        reason?: "CLAIMED" | "DISPENSED";
        minutesAgo?: number;
        conv?: object;
      } = {},
    ) {
      const night = await owed("resume", {});
      await suDb.schedulerJob.delete({ where: { id: night.rowId } });
      await suDb.agent.update({
        where: { id: world.agentId },
        data: {
          settings: { debounce: { enabled: true }, ...over.settings },
        },
      });
      const claimed = over.claimed ?? [10];
      const claimedAt = new Date(Date.now() - (over.minutesAgo ?? 10) * MIN);
      await suDb.messageReplyClaim.createMany({
        data: claimed.map((messageId) => ({
          tenantId: world.tenantId,
          conversationId: night.id,
          messageId,
          reason: over.reason ?? ("CLAIMED" as const),
          createdAt: claimedAt,
        })),
      });
      await suDb.conversation.update({
        where: { id: night.id },
        data: {
          lastRepliedMessageId: Math.max(...claimed),
          lastRepliedAt: claimedAt,
          ...over.conv,
        },
      });
      const threadId = night.dedupeKey.slice(night.dedupeKey.indexOf(":") + 1);
      const job = await suDb.schedulerJob.create({
        data: {
          tenantId: world.tenantId,
          kind: "DEBOUNCE",
          dedupeKey: `debounce:${threadId}`,
          runAt: new Date(),
          status: "CLAIMED",
          attempts: 1,
          payload: { threadId, lastMessageId: over.last ?? 10 },
        },
      });
      let asked = 0;
      const dedupeKey = lostTurnDedupeKey(threadId);
      const o = { id: night.id, rowId: 0n, dedupeKey };
      const flush = async () => {
        const result = await flushDebounceJob({
          job: job as unknown as ClaimedJob,
          base: appDb,
          deps: {
            makeModel: () => {
              asked += 1;
              return new FakeListChatModel({ responses: ["Entregamos sim."] });
            },
            sleep: async () => {},
          },
        });
        const row = await suDb.schedulerJob.findFirst({
          where: { tenantId: world.tenantId, dedupeKey },
        });
        o.rowId = row?.id ?? 0n;
        return { result: result as { outcome: string }, row };
      };
      const jobEnds = () =>
        suDb.schedulerJob.update({
          where: { id: job.id },
          data: { status: "DONE" },
        });
      return { o, flush, jobEnds, job, threadId, asked: () => asked };
    }
    // The row to its end, each look past the wait before it.
    const settle = async (o: Owed) => {
      for (let i = 0; i < 3; i++) {
        await next(o);
        await aMinuteOn(o);
      }
    };
    const reachesTeam = async (o: Owed) => {
      await settle(o);
      expect(cw.status).toBe("open");
      expect(cw.notes).toHaveLength(1);
      expect(cw.notes[0]).toContain("não conseguiu responder");
      expect(cw.tried).toEqual([]);
      expect((await rowOf(o)).status).toBe("DONE");
    };
    const staysWithAgent = async (o: Owed) => {
      await settle(o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect((await rowOf(o)).status).toBe("DONE");
    };

    test("the next flush leaves the row, and the team has it once", async () => {
      const d = await died();
      const { result, row } = await d.flush();
      expect(result.outcome).toBe("done");
      expect(row?.payload).toMatchObject({
        sinceMessageId: 10,
        lastSilencedId: 10,
      });
      await d.jobEnds();
      await reachesTeam(d.o);
      expect(d.asked()).toBe(0);
    });

    test("a row an older message left, ended since, does not settle this one", async () => {
      const d = await died();
      await suDb.schedulerJob.create({
        data: {
          tenantId: world.tenantId,
          kind: KIND,
          dedupeKey: d.o.dedupeKey,
          runAt: new Date(),
          status: "DONE",
          payload: {
            threadId: d.threadId,
            agentId: String(world.agentId),
            sinceMessageId: 8,
            lastSilencedId: 8,
          },
        },
      });
      const { row } = await d.flush();
      expect(row?.status).toBe("PENDING");
      expect(row?.payload).toMatchObject({ sinceMessageId: 10 });
    });

    test("every message of the burst is owed", async () => {
      cw.messages.unshift(customer(9));
      const d = await died({ claimed: [9, 10] });
      expect((await d.flush()).row?.payload).toMatchObject({
        sinceMessageId: 9,
        lastSilencedId: 10,
      });
    });

    test("the customer wrote only something blank since: still owed, and nobody judges it as nothing to answer", async () => {
      cw.messages.push({ ...customer(11), content: "" });
      const d = await died({ last: 11 });
      expect((await d.flush()).row?.payload).toMatchObject({
        sinceMessageId: 10,
        lastSilencedId: 10,
      });
      expect(
        await suDb.schedulerJob.count({
          where: { tenantId: world.tenantId, kind: "NOTHING_TO_ANSWER" },
        }),
      ).toBe(0);
      await d.jobEnds();
      await reachesTeam(d.o);
    });

    test("the account went over its spend ceiling since: still owed", async () => {
      const monthStart = new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
      );
      const { settings } = await suDb.tenant.findUniqueOrThrow({
        where: { id: world.tenantId },
      });
      await suDb.tenant.update({
        where: { id: world.tenantId },
        data: {
          settings: { spendCeiling: { enabled: true, monthlyInboxUsd: 10 } },
        },
      });
      await suDb.spendCostSnapshot.create({
        data: {
          tenantId: world.tenantId,
          source: "inbox",
          monthStart,
          costUsd: 99,
          polledAt: new Date(),
        },
      });
      try {
        const d = await died();
        expect((await d.flush()).row?.status).toBe("PENDING");
        await d.jobEnds();
        await reachesTeam(d.o);
      } finally {
        await suDb.spendCostSnapshot.deleteMany({
          where: { tenantId: world.tenantId },
        });
        await suDb.tenant.update({
          where: { id: world.tenantId },
          data: { settings: settings as object },
        });
      }
    });

    test("the same job back twice more: one row, one note, also once the team gave it back", async () => {
      const d = await died();
      const first = (await d.flush()).row;
      const again = (await d.flush()).row;
      expect(again).toEqual(first);
      await d.jobEnds();
      await reachesTeam(d.o);
      cw.status = "pending";
      await suDb.conversation.update({
        where: { id: d.o.id },
        data: { status: "pending", statusClaimUntil: null },
      });
      expect((await d.flush()).row?.status).toBe("DONE");
      expect(await lostRows()).toBe(1);
      await settle(d.o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toHaveLength(1);
    });

    for (const [what, reply] of [
      ["the whole reply left", { fazer_ai_send_id: "reply:k:a" }],
      ["on a Chatwoot that stores no send id, the reply left", {}],
    ] as const)
      test(`${what} just before the death: the conversation stays with the agent`, async () => {
        cw.messages.push(ours(20, { content_attributes: reply }));
        const d = await died();
        await d.flush();
        await d.jobEnds();
        await staysWithAgent(d.o);
      });

    test("part of the reply left and the death took the rest: the conversation stays with the agent", async () => {
      cw.messages.push(
        ours(20, { content_attributes: { fazer_ai_send_id: "reply:k:a" } }),
      );
      const d = await died({ settings: inParts });
      await d.flush();
      await d.jobEnds();
      await staysWithAgent(d.o);
    });

    test("the customer wrote again and the agent answered before the row ran: the conversation stays with the agent", async () => {
      const d = await died();
      await d.flush();
      await d.jobEnds();
      expect(await writesAgain(d.o, 11)).toBe(1);
      await settle(d.o);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect(cw.tried).toHaveLength(1);
      expect((await rowOf(d.o)).status).toBe("DONE");
    });

    test("only the word of a slow tool had left: the team has it", async () => {
      cw.messages.push(
        ours(20, { content_attributes: { fazer_ai_send_id: "engine:a" } }),
      );
      const d = await died();
      await d.flush();
      await d.jobEnds();
      await reachesTeam(d.o);
    });

    test("another turn is still sending: the row waits for it, and its reply ends it", async () => {
      const d = await died({ minutesAgo: 0 });
      await d.flush();
      await d.jobEnds();
      // Past the first wait with the claim seconds old, and then with that turn still running.
      await next(d.o);
      expect((await rowOf(d.o)).status).toBe("PENDING");
      await suDb.messageReplyClaim.updateMany({
        where: { conversationId: d.o.id },
        data: { createdAt: new Date(Date.now() - 20 * MIN) },
      });
      markTurnInFlight(d.threadId);
      try {
        for (let i = 0; i < 3; i++) {
          await next(d.o);
          await aMinuteOn(d.o);
        }
        expect(cw.status).toBe("pending");
        expect(cw.notes).toEqual([]);
        expect((await rowOf(d.o)).status).toBe("PENDING");
      } finally {
        clearTurnInFlight(d.threadId);
      }
      cw.messages.push(
        ours(20, { content_attributes: { fazer_ai_send_id: "reply:k:a" } }),
      );
      await staysWithAgent(d.o);
    });

    test("the run that holds the claim is alive in this process: the next flush waits and leaves no row", async () => {
      const d = await died({ minutesAgo: 0 });
      markTurnInFlight(d.threadId);
      try {
        const { result, row } = await d.flush();
        expect(result.outcome).toBe("reschedule");
        expect(row).toBeNull();
      } finally {
        clearTurnInFlight(d.threadId);
      }
    });

    test("a message the agent chose not to answer leaves no row", async () => {
      const d = await died({ reason: "DISPENSED" });
      expect((await d.flush()).row).toBeNull();
    });

    test("a claim a finished turn left below the handled mark leaves no row", async () => {
      const d = await died({ conv: { lastHandledMessageId: 10 } });
      expect((await d.flush()).row).toBeNull();
    });

    test("a message newer than the job's own is not this flush's to judge", async () => {
      cw.messages.push(customer(11));
      const d = await died({ claimed: [11], reason: "CLAIMED" });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId: world.tenantId,
          conversationId: d.o.id,
          messageId: 10,
          reason: "DISPENSED",
        },
      });
      expect((await d.flush()).row).toBeNull();
    });

    for (const [what, after] of [
      ["a /reset since", { resetAtMessageId: 12 }],
      [
        "a person holds the conversation",
        { status: "open", assigneeType: "User", assigneeId: 55 },
      ],
    ] as const)
      test(`${what}: no row`, async () => {
        const d = await died({ conv: after });
        expect((await d.flush()).row).toBeNull();
      });

    test("a /reset that called the job off: no row", async () => {
      const d = await died();
      await retireJobsByDedupeKey(
        world.tenantId,
        "DEBOUNCE",
        d.job.dedupeKey,
        appDb,
      );
      expect((await d.flush()).row).toBeNull();
    });

    for (const what of ["switched off", "set to only watch"] as const)
      test(`an agent ${what} since: the row opens nothing by itself`, async () => {
        const d = await died();
        await CHANGES[what](true);
        await d.flush().catch(() => null);
        expect(cw.status).toBe("pending");
        expect(await lostRows()).toBe(0);
      });
  });

  describe("whenever the agent marks the messages as read", () => {
    beforeAll(async () => {
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { channelType: "Channel::Whatsapp" },
      });
      channel = "Channel::Whatsapp";
    });
    afterAll(async () => {
      channel = "Channel::WebWidget";
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { channelType: "Channel::WebWidget" },
      });
    });
    const reads = () => cw.seen.filter((e) => e === "read").length;
    for (const mode of ["on_read", "on_typing", "never"] as const) {
      const settings = { readReceipt: { mode } };
      const marks = mode === "never" ? 0 : 1;
      test(`${mode}: a reply Chatwoot never got goes to the team`, async () => {
        const o = await doubt(["refused"], undefined, settings);
        expect(reads()).toBe(marks);
        if (mode === "on_typing") expect(cw.seen.slice(0, 1)).toEqual(["read"]);
        expect(replyOf(o).parts).toHaveLength(1);
        await tenMinutesOn(o);
        await next(o);
        expect(cw.status).toBe("open");
        expect(cw.notes).toHaveLength(1);
        expect(cw.tried).toHaveLength(1);
        expect(reads()).toBe(marks);
      });
      test(`${mode}: a reply that landed with its answer lost stays with the agent`, async () => {
        const o = await doubt(["lost"], undefined, settings);
        expect(reads()).toBe(marks);
        await tenMinutesOn(o);
        await next(o);
        expect(cw.status).toBe("pending");
        expect(cw.notes).toEqual([]);
        expect((await rowOf(o)).status).toBe("DONE");
      });
      test(`${mode}: half a reply goes to the team as incomplete`, async () => {
        const o = await doubt(
          ["lands", "refused"],
          "Entregamos sim.\n\nQual o CEP?",
          {
            ...settings,
            ...inParts,
          },
        );
        expect(reads()).toBe(marks);
        await tenMinutesOn(o);
        await next(o);
        expect(cw.status).toBe("open");
        expect(cw.notes).toHaveLength(1);
        expect(cw.notes[0]).toContain(INCOMPLETE);
      });
      test(`${mode}: a burst refused for certain goes to the team`, async () => {
        const o = await burst(
          ["turned down"],
          says("Entregamos sim."),
          settings,
        );
        expect(o.first).toBe("threw");
        expect(reads()).toBe(marks);
        expect(o.armed?.status).toBe("PENDING");
        await suDb.schedulerJob.update({
          where: { id: o.job.id },
          data: { status: "DONE" },
        });
        await next(o);
        await aMinuteOn(o);
        await next(o);
        expect(cw.status).toBe("open");
        expect(cw.notes).toHaveLength(1);
      });
      if (mode !== "never")
        test(`${mode}: Chatwoot gone as the messages are marked, and the reply with it: the team has it`, async () => {
          cw.dieAtRead = true;
          const o = await doubt([], undefined, settings);
          expect(o.armed?.status).toBe("PENDING");
          expect(cw.messages).toHaveLength(1);
          cw.dieAtRead = false;
          await tenMinutesOn(o);
          for (let i = 0; i < 2; i++) await next(o);
          expect(cw.status).toBe("open");
          expect(cw.notes).toHaveLength(1);
          expect(cw.tried.length).toBeLessThanOrEqual(1);
        });
    }
  });

  test("an answer a person asked for, refused, is that person's to see", async () => {
    const night = await owed("resume", {});
    await suDb.schedulerJob.delete({ where: { id: night.rowId } });
    cw.sends = ["turned down"];
    await reengageConversation(
      { tenantId: world.tenantId, userId: null, role: "TENANT_ADMIN" },
      night.id,
      { makeModel: says("Entregamos sim."), sleep: async () => {} },
      appDb,
    ).catch(() => {});
    expect(cw.tried).toHaveLength(1);
    expect(await lostRows()).toBe(0);
  });

  test("a second reply in doubt over the same message takes the first one's place", async () => {
    const o = await owed("resume", {});
    const conversationId = Number(o.dedupeKey.split(":").at(-1));
    const doubtOver = (id: string) =>
      oweLostTurn({
        tenantId: world.tenantId,
        instanceId: world.instanceId,
        chatwootConversationId: conversationId,
        messageId: 10,
        error: new Error("Chatwoot API 503"),
        reply: { keys: [id], parts: [[id]], partial: false },
        base: appDb,
      });
    await doubtOver("reply:first");
    await doubtOver("reply:second");
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: {
        tenantId: world.tenantId,
        dedupeKey: { startsWith: lostTurnDedupeKey("") },
      },
    });
    expect(row.payload).toMatchObject({ reply: { keys: ["reply:second"] } });
  });

  test("a lost turn over a message a /reset took away is not handed over", async () => {
    const o = await owed("resume", { ...since(MIN), lastSilencedId: 10 });
    await suDb.conversation.update({
      where: { id: o.id },
      data: { resetAtMessageId: 10 },
    });
    await suDb.schedulerJob.update({
      where: { id: o.rowId },
      data: {
        dedupeKey: lostTurnDedupeKey(o.dedupeKey.slice("resume:".length)),
      },
    });
    await next({
      ...o,
      dedupeKey: lostTurnDedupeKey(o.dedupeKey.slice("resume:".length)),
    });
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
  });

  test("a burst retired by a /reset while Chatwoot refused its answer leaves nothing owed", async () => {
    cw.meanwhile = () =>
      suDb.schedulerJob.updateMany({
        where: { tenantId: world.tenantId, kind: "DEBOUNCE" },
        data: { claimSeq: { increment: 1 } },
      });
    const o = await burst(["turned down"], says("Entregamos sim."));
    expect(cw.tried).toHaveLength(1);
    expect(o.armed).toBeNull();
  });

  test("a burst whose tries all fail afterwards tells the team once", async () => {
    const o = await burst(["turned down"], says("Entregamos sim."));
    await suDb.schedulerJob.update({
      where: { id: o.job.id },
      data: { status: "DEAD", attempts: 5 },
    });
    await announceDeadDebounceFlush(
      o.job as unknown as ClaimedJob,
      "Chatwoot API 503",
      appDb,
    );
    expect(cw.status).toBe("open");
    await next(o);
    expect(cw.notes).toHaveLength(1);
  });

  test("a burst with part of its answer delivered and Chatwoot up leaves nothing owed", async () => {
    const o = await burst(["lands", "turned down"], says(TWO_PARTS));
    expect(o.first).toBe("done");
    expect(said()).toHaveLength(1);
    expect(o.armed).toBeNull();
  });

  for (const fate of ["lands", "lost"] as const)
    test(`a burst that failed after a transfer whose line ${fate === "lands" ? "landed owes nothing" : "is in doubt owes that line, by its key"}`, async () => {
      const o = await burst(
        [fate],
        () => new HandoffThenThrowModel("Vou te encaminhar para o time."),
      );
      expect(o.first).toBe("threw");
      expect(cw.tried).toHaveLength(1);
      if (fate === "lands") return expect(o.armed).toBeNull();
      const [sent] = cw.tried;
      expect(o.armed?.payload).toMatchObject({
        reply: { keys: [sent?.split(":")[1]], parts: [[sent]] },
      });
    });

  test("a burst whose model failed is left to its own tries", async () => {
    const o = await burst(
      [],
      () => new FailingModel(new Error("model provider returned 503")),
    );
    expect(o.first).toBe("threw");
    expect(o.armed).toBeNull();
  });

  const TWO_PARTS =
    "Entregamos sim, todos os dias da semana.\n\nQual é o seu bairro, por favor?";
  const inParts = { split: { enabled: true, minDelayMs: 0, maxDelayMs: 0 } };
  const said = () =>
    (cw.messages as { message_type: number; content: string }[])
      .filter((m) => m.message_type !== 0)
      .map((m) => m.content);
  const INCOMPLETE = "A resposta do agente chegou incompleta.";
  // Told once that half of a reply is missing, and nothing more said to the customer.
  async function expectIncomplete(o: Owed) {
    const before = said();
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect(cw.notes[0]).toContain(INCOMPLETE);
    expect(cw.notes[0]).toContain("Ela foi aberta para a equipe assumir.");
    expect(cw.notes[0]).not.toContain("não conseguiu responder");
    expect(said()).toEqual(before);
    expect((await rowOf(o)).status).toBe("DONE");
  }
  async function expectAnswered(o: Awaited<ReturnType<typeof doubt>>) {
    expect(o.armed?.status).toBe("PENDING");
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  }

  // Sent by the tool while the model still works, so it is no part of the reply the runtime sends.
  test("a file a tool sent landed, and the closing text did not: the team is told the reply is incomplete", async () => {
    const credential = await suDb.vaultEntry.create({
      data: {
        tenantId: world.tenantId,
        name: `drive-${seq}`,
        kind: "google_oauth",
        secret: encryptJson({
          clientId: "c",
          clientSecret: "s",
          accessToken: "a",
          refreshToken: "r",
          expiresAt: Date.now() + 60 * MIN,
        }),
      },
    });
    const drive = await suDb.integrationInstance.create({
      data: {
        tenantId: world.tenantId,
        catalogType: "GOOGLE_DRIVE",
        name: "Drive",
        credentialRef: `vault:${credential.id}`,
        config: {},
      },
    });
    const granted = await suDb.agentToolSelection.create({
      data: {
        tenantId: world.tenantId,
        agentId: world.agentId,
        source: "INTEGRATION",
        integrationInstanceId: drive.id,
        enabledTools: ["drive_send_file"],
        knowledgeBaseIds: [],
      },
    });
    const faked = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const url = String(i instanceof Request ? i.url : i);
      if (!url.includes("googleapis.com")) return faked(i, init);
      return url.includes("alt=media")
        ? new Response("%PDF-1.4")
        : json({ name: "tabela.pdf", mimeType: "application/pdf", size: "8" });
    }) as typeof fetch;
    try {
      const o = await burst(
        ["lands", "refused"],
        () =>
          new ScriptedSilenceModel([
            {
              text: "",
              calls: [{ name: "drive_send_file", args: { fileId: "f1" } }],
            },
            { text: "Segue a tabela." },
          ]),
      );
      expect(cw.tried).toHaveLength(2);
      await suDb.schedulerJob.update({
        where: { id: o.job.id },
        data: { status: "DONE" },
      });
      cw.down = false;
      await expectIncomplete(o);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: granted.id } });
      await suDb.integrationInstance.delete({ where: { id: drive.id } });
      await suDb.vaultEntry.delete({ where: { id: credential.id } });
    }
  });

  for (const [sends, first] of [
    [["lands", "refused"], "confirmed"],
    [["lost", "refused"], "with its answer lost"],
  ] as const)
    test(`the first part landed, ${first}, and the next did not: the team is told the reply is incomplete`, async () => {
      const o = await doubt([...sends], TWO_PARTS, inParts);
      expect(said()).toHaveLength(1);
      await expectIncomplete(o);
    });

  test("every part landed, the last with its answer lost: the conversation stays with the agent", async () => {
    const o = await doubt(["lands", "lost"], TWO_PARTS, inParts);
    expect(said()).toHaveLength(2);
    await expectAnswered(o);
  });

  test("the missing part written late, before the opening, completes the reply", async () => {
    const o = await doubt(["lands", "refused"], TWO_PARTS, inParts);
    // Under the id it was tried with.
    cw.messages.push(
      ours(30, { content_attributes: { fazer_ai_send_id: cw.tried.at(-1) } }),
    );
    await expectAnswered(o);
  });

  test("a part Chatwoot turned down while it was up stays with the agent, as before", async () => {
    const o = await doubt(["lands", "turned down"], TWO_PARTS, inParts);
    expect(said()).toHaveLength(1);
    expect(o.armed).toBeNull();
    expect(cw.notes).toEqual([]);
  });

  test("a Chatwoot that stores no send id does not prove that the parts are all there", async () => {
    const o = await doubt(["lands", "refused"], TWO_PARTS, inParts);
    for (const m of cw.messages)
      delete (m as { content_attributes?: object }).content_attributes;
    await expectIncomplete(o);
  });

  for (const [sends, reply, how] of [
    [["refused"], "Entregamos sim.", "of one message"],
    [["lost", "refused"], TWO_PARTS, "in parts"],
  ] as const)
    test(`a Chatwoot that stores no send id, a reply ${how}, over a blank message: ${how === "in parts" ? "the team has it" : "answered"}`, async () => {
      const o = await doubt([...sends], reply, inParts);
      Object.assign(cw.messages[0] ?? {}, { content: "" });
      for (const m of cw.messages)
        delete (m as { content_attributes?: object }).content_attributes;
      if (how === "of one message") cw.messages.push(ours(30));
      await tenMinutesOn(o);
      await next(o);
      expect(cw.status).toBe(how === "in parts" ? "open" : "pending");
    });

  test("the parts of a reply with no names, over a message a model reads, go to the team too", async () => {
    const o = await doubt(["lost", "refused"], TWO_PARTS, inParts);
    for (const m of cw.messages)
      delete (m as { content_attributes?: object }).content_attributes;
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("a claim younger than five minutes is given its time before the team gets the conversation", async () => {
    const o = await doubt(["refused"]);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    const row = await rowOf(o);
    expect(row.status).toBe("PENDING");
    expect(row.runAt.getTime()).toBeGreaterThan(Date.now() + 4 * MIN);
  });

  test("half a reply does not answer the message even when nothing in it is for a model", async () => {
    const o = await doubt(["lands", "refused"], TWO_PARTS, inParts);
    Object.assign(cw.messages[0] ?? {}, { content: "" });
    await expectIncomplete(o);
  });

  test("the file of a reply whose text is missing does not answer a blank message", async () => {
    const o = await doubt(["refused"]);
    const row = await rowOf(o);
    const payload = row.payload as { reply: object };
    await suDb.schedulerJob.update({
      where: { id: o.rowId },
      data: {
        payload: { ...payload, reply: { ...payload.reply, partial: true } },
      },
    });
    Object.assign(cw.messages[0] ?? {}, { content: "" });
    cw.messages.push(
      ours(30, {
        ...named("engine:a"),
        attachments: [
          { id: 1, file_type: "image", data_url: "https://x/y.png" },
        ],
      }),
    );
    await expectIncomplete(o);
  });

  test("the customer wrote again after half a reply and the agent answered: nothing is opened", async () => {
    const o = await doubt(["lands", "refused"], TWO_PARTS, inParts);
    await tenMinutesOn(o);
    cw.messages.push(
      {
        ...customer(31),
        created_at: Math.floor(Date.now() / 1000),
      },
      ours(32, { content_attributes: { fazer_ai_send_id: "reply:nova:a" } }),
    );
    await suDb.messageReplyClaim.create({
      data: {
        tenantId: world.tenantId,
        conversationId: o.id,
        messageId: 31,
        reason: "CLAIMED",
      },
    });
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
  });

  // A turn that answers in audio, through the contact's preference.
  async function spoken(
    sends: (typeof cw)["sends"],
    reply: string,
    messages = 1,
  ) {
    const key = await suDb.vaultEntry.findFirstOrThrow({
      where: { tenantId: world.tenantId },
      select: { id: true },
    });
    // The turns above may have mirrored this contact already.
    const contact = {
      tenantId: world.tenantId,
      chatwootInstanceId: world.instanceId,
      chatwootContactId: 700,
    };
    await suDb.contact.upsert({
      where: { tenantId_chatwootInstanceId_chatwootContactId: contact },
      create: { ...contact, voiceReply: true },
      update: { voiceReply: true },
    });
    const o = await doubt(
      sends,
      reply,
      {
        split: { enabled: false },
        tts: {
          mode: "preference",
          provider: "openai",
          credentialRef: `vault:${key.id}`,
        },
      },
      (async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "audio/mpeg" },
        })) as unknown as typeof fetch,
    );
    await suDb.contact.updateMany({
      where: contact,
      data: { voiceReply: null },
    });
    expect(said()).toHaveLength(messages);
    expect(said()[0]).toBe("voz");
    return o;
  }

  test("a voice note that landed with its answer lost is the reply, though the text after it did not", async () => {
    const o = await spoken(["lost"], "Entregamos sim.");
    // Two replies to whoever reads the keys: a refused voice note is superseded by the text sent after it.
    const keys = new Set(cw.tried.map(replyKeyOf));
    expect(keys.size).toBe(2);
    expect(
      new Set(
        (o.armed?.payload as { reply: { keys: string[] } } | undefined)?.reply
          .keys,
      ),
    ).toEqual(keys as Set<string>);
    await expectAnswered(o);
  });

  for (const audio of ["lands", "lost"] as const)
    test(`a voice note that ${audio === "lands" ? "landed" : "landed with its answer lost"}, whose link in writing did not: incomplete`, async () => {
      const o = await spoken(
        audio === "lands" ? ["lands", "refused"] : ["lost"],
        "Claro, o cardápio completo com todos os preços está em https://exemplo.com.br/cardapio e a entrega é grátis no seu bairro.",
      );
      await expectIncomplete(o);
    });

  test("a voice note and its link that both landed are the whole reply", async () => {
    const o = await spoken(
      ["lands", "lost"],
      "Claro, o cardápio completo com todos os preços está em https://exemplo.com.br/cardapio e a entrega é grátis no seu bairro.",
      2,
    );
    await expectAnswered(o);
  });

  test("a nameless message beside a voice note whose link is missing is not the rest of the reply", async () => {
    const o = await spoken(
      ["lost"],
      "Claro, o cardápio completo com todos os preços está em https://exemplo.com.br/cardapio e a entrega é grátis no seu bairro.",
    );
    cw.messages.push(ours(30));
    await expectIncomplete(o);
  });

  test("the turn that failed after the doubt does not take the reply's key away", async () => {
    const o = await doubt(["lost"]);
    cw.down = true;
    for (const aboutMessageId of [10, 9])
      await announceFailedTurn({
        tenantId: world.tenantId,
        instanceId: world.instanceId,
        chatwootConversationId: Number(o.dedupeKey.split(":").at(-1)),
        assess: async () => ({ path: "direct", fence: "unknown" }),
        aboutMessageId,
        error: new Error("boom"),
        base: appDb,
      });
    cw.down = false;
    expect((await rowOf(o)).payload).toEqual(o.armed?.payload ?? null);
    await tenMinutesOn(o);
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
  });

  test("a newer turn lost after the doubt is owed on its own", async () => {
    const o = await doubt(["lost"]);
    cw.down = true;
    cw.messages.push(customer(31));
    await announceFailedTurn({
      tenantId: world.tenantId,
      instanceId: world.instanceId,
      chatwootConversationId: Number(o.dedupeKey.split(":").at(-1)),
      assess: async () => ({ path: "direct", fence: "unknown" }),
      aboutMessageId: 31,
      error: new Error("boom"),
      base: appDb,
    });
    cw.down = false;
    await next(o);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  for (const how of LOST)
    test(`${how}: a later turn that chose silence keeps the conversation with the agent`, async () => {
      const lost = await lose(how);
      cw.down = false;
      cw.messages.push(customer(12));
      await suDb.messageReplyClaim.createMany({
        data: [10, 12].map((messageId) => ({
          tenantId: world.tenantId,
          conversationId: lost.id,
          messageId,
          reason: "DISPENSED" as const,
        })),
      });
      await next(lost);
      expect(cw.status).toBe("pending");
      expect(cw.notes).toEqual([]);
      expect((await rowOf(lost)).status).toBe("DONE");
    });

  test("a turn lost in the day opens the conversation without asking the contact gate, as with Chatwoot up", async () => {
    const lost = await lose("a debounced burst");
    cw.down = false;
    await suDb.agent.update({
      where: { id: world.agentId },
      data: {
        settings: {
          contactAuth: {
            enabled: true,
            mode: "always",
            handoffEnabled: false,
            url: outboundUrl("/check"),
          },
        },
      },
    });
    const faked = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (!String(i instanceof Request ? i.url : i).endsWith("/check"))
        return faked(i, init);
      asked += 1;
      return json({ authorized: false });
    }) as typeof fetch;
    await next(lost);
    globalThis.fetch = faked;
    expect(asked).toBe(0);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
    expect(cw.notes[0]).toContain("Ela foi aberta para a equipe assumir.");
  });

  test("the customer wrote again and the agent answered: the conversation stays with it", async () => {
    const o = await doubt(["refused"]);
    await tenMinutesOn(o);
    cw.messages.push({
      ...customer(31),
      created_at: Math.floor(Date.now() / 1000),
    });
    cw.messages.push(
      ours(32, { content_attributes: { fazer_ai_send_id: "reply:nova:a" } }),
    );
    await suDb.messageReplyClaim.create({
      data: {
        tenantId: world.tenantId,
        conversationId: o.id,
        messageId: 31,
        reason: "CLAIMED",
      },
    });
    await next(o);
    expect(cw.status).toBe("pending");
    expect(cw.notes).toEqual([]);
    expect((await rowOf(o)).status).toBe("DONE");
  });

  // The same step with Chatwoot answering: what it does at once, and what is left for the row.
  const announce = async (
    o: Owed,
    fence: "clear" | "superseded",
    retriesItself = false,
  ) => {
    await suDb.schedulerJob.deleteMany({ where: { id: o.rowId } });
    const threadId = o.dedupeKey.slice(o.dedupeKey.indexOf(":") + 1);
    await announceFailedTurn({
      tenantId: world.tenantId,
      instanceId: world.instanceId,
      chatwootConversationId: Number(threadId.split(":")[2]),
      assess: async () => ({ path: "direct", fence }),
      aboutMessageId: 10,
      retriesItself,
      error: new Error("boom"),
      base: appDb,
    });
    const dedupeKey = lostTurnDedupeKey(threadId);
    const row = await suDb.schedulerJob.findFirst({
      where: { tenantId: world.tenantId, dedupeKey },
      select: { id: true },
    });
    return row && { id: o.id, rowId: row.id, dedupeKey };
  };

  test("only the opening refused: the note is not repeated and the opening goes on", async () => {
    cw.refuseToggle = true;
    const lost = await announce(await owed("resume"), "clear");
    expect(cw.notes).toHaveLength(1);
    cw.refuseToggle = false;
    if (!lost) throw new Error("nothing was armed");
    await next(lost);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("a second failure while the opening is refused does not repeat the note", async () => {
    cw.refuseToggle = true;
    const o = await owed("resume");
    const lost = await announce(o, "clear");
    // The customer writes again past the claim the refused opening left on the mirror.
    await suDb.conversation.update({
      where: { id: o.id },
      data: { status: "pending", statusClaimUntil: null },
    });
    await announce(o, "clear");
    expect(cw.notes).toHaveLength(1);
    cw.refuseToggle = false;
    if (!lost) throw new Error("nothing was armed");
    await next(lost);
    expect(cw.status).toBe("open");
    expect(cw.notes).toHaveLength(1);
  });

  test("only the note refused: the next try leaves it", async () => {
    cw.refuseNotes = true;
    const lost = await announce(await owed("resume"), "clear");
    expect(cw.status).toBe("open");
    cw.refuseNotes = false;
    if (!lost) throw new Error("nothing was armed");
    await next(lost);
    expect(cw.notes).toHaveLength(1);
  });

  test("nothing is armed for a hand-over that happened, was not due, or belongs to a caller that retries", async () => {
    expect(await announce(await owed("resume"), "clear")).toBeNull();
    expect(cw.status).toBe("open");
    cw.status = "pending";
    seq += 1;
    expect(await announce(await owed("resume"), "superseded")).toBeNull();
    seq += 1;
    cw.down = true;
    expect(await announce(await owed("resume"), "clear", true)).toBeNull();
  });

  test("an edited schedule does not push the hand-over to the next opening", async () => {
    const o = await owed("resume", since(MIN));
    const runAt = new Date(Date.now() + 7 * MIN);
    await suDb.schedulerJob.update({ where: { id: o.rowId }, data: { runAt } });
    await retimeResumesOfAgents(world.tenantId, [world.agentId], appDb);
    expect((await rowOf(o)).runAt).toEqual(runAt);
  });
});
