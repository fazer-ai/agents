import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import type { RuntimeDeps } from "@/graph/runtime";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isOutOfHoursNow, parseSchedule } from "@/modules/business-hours/hours";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import { BINDING_CLOCK_SKEW_MS } from "@/modules/chatwoot/responder-coverage";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  ANSWER_LOOKBACK_MS,
  type CutTurns,
  heldMoves,
  type InboxResponder,
  inboxResponder,
  type OpenedTurns,
  openedByPass,
  ourBotIds,
  settleCutTurn,
  unansweredSince,
} from "./held";
import { agentCannotAnswer, releaseHeldConversation } from "./held-release";
import { reengageConversation } from "./reengage";

// The background pass over ONE inbox after its agent was switched off, replaced, removed or deleted
// (./held.ts has the rule), in pages, each run saving where it stopped.
//
// 1. RELEASE: every conversation a bot of ours still holds goes where the inbox says now.
// 2. ANSWER, after a change of agent only: a message the change caught in the middle, which nothing has
//    decided about, is answered by the new one, or opened for the team when that one will not.
//
// Together they are one pass, and the next one tries what either left (docs/chatwoot.md).

const PAGE = 20;
// What one run spends before it saves its place and lets other jobs in. Well under the job's deadline.
const RUN_BUDGET_MS = 60_000;
const MAX_PASSES = 5;
const MAX_RESTARTS = 3;
const PASS_RETRY_MS = 60_000;
// How long the flushes already armed get to answer on their own.
const ANSWER_DELAY_MS = 30_000;

// `actorType`: the audit rows these moves write are the system's, not an unnamed person's.
function sysCtx(tenantId: bigint): TenantContext {
  return {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
    actorType: "system",
  };
}

type PassPayload = {
  inboxId: string;
  answerSince?: string;
  // The last change of agent the span covers; the first is `answerSince`.
  answerUntil?: string;
  cut?: CutTurns;
  opened?: OpenedTurns;
  phase?: "answer";
  cursor?: string;
  // Conversations this pass could not finish (Chatwoot did not answer, or a turn was running).
  unfinished?: number;
  passes?: number;
  // Out of passes, with this many left: from here the scheduler's ladder counts the attempts. It never
  // gives the job up (`JOB_NEVER_DEAD`), and alerts on every failure past its budget.
  gaveUp?: number;
  // How many times it went back to the passes from there, because conversations were moving again.
  restarts?: number;
};

function readPayload(raw: Record<string, unknown>): PassPayload | null {
  if (typeof raw.inboxId !== "string") return null;
  return raw as unknown as PassPayload;
}

export async function heldConversationsHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: RuntimeDeps = {},
  now: () => Date = () => new Date(),
): Promise<JobResult> {
  let p = readPayload(job.payload);
  const inboxId = p ? parseDbId(p.inboxId) : null;
  if (p === null || inboxId === null) return { outcome: "done" };
  const tenantId = job.tenantId;
  const state = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        agentId: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        instance: { select: { disconnectedAt: true, retiredBotIds: true } },
      },
    });
    if (!inbox || inbox.instance.disconnectedAt !== null) return null;
    return {
      inbox,
      responder: await inboxResponder(db, inbox),
      bots: await ourBotIds(db, inbox.chatwootInstanceId),
    };
  });
  // Removed, or its account disconnected: there is nothing of ours to write there any more.
  if (state === null) return { outcome: "done" };
  const { inbox, responder } = state;

  const answering = { p, tenantId, inboxId, responder, base, deps, now };
  if (p.phase === "answer") {
    const res = await answerCaught({ ...answering, cursor: p.cursor });
    const unfinished = (p.unfinished ?? 0) + res.unfinished;
    p = res.p;
    if (res.ended) return endOfPass(p, unfinished, now);
    return {
      outcome: "reschedule",
      runAt: now(),
      payload: {
        ...fresh(p),
        phase: "answer",
        passes: p.passes ?? 0,
        cursor: res.cursor,
        unfinished,
      },
    };
  }

  // The first run after the passes ran out only fails the job, so its attempts start to count.
  if (p.gaveUp && job.attempts === 0)
    throw new Error(
      `${p.gaveUp} conversation(s) could not be moved or answered after ${MAX_PASSES} passes`,
    );
  let unfinished = p.unfinished ?? 0;
  if (p.cursor === undefined && inbox.instance.retiredBotIds.length > 0)
    try {
      await settleInboxBot(tenantId, inbox, state.bots, base, deps);
    } catch (err) {
      // The conversations do not wait for it. An inbox Chatwoot no longer has has no bot to settle.
      if (!(err instanceof ChatwootApiError && err.status === 404))
        unfinished += 1;
      logger.warn(
        "held conversations: could not settle the bot of the inbox (inbox=%s): %s",
        String(inboxId),
        err instanceof Error ? err.message : String(err),
      );
    }

  // The turns that had acted first, wherever their conversation is now.
  for (const [id, what] of Object.entries(p.cut ?? {})) {
    const conversationDbId = parseDbId(id);
    if (what !== "open" || conversationDbId === null) continue;
    try {
      await releaseHeldConversation({
        tenantId,
        conversationDbId,
        base,
        makeClient: deps.makeClient,
        announceAs: responder?.botId ?? null,
        acted: true,
      });
      p = await withoutCut(p, base, answering, { id: conversationDbId });
      p = await withOpened(p, base, answering);
    } catch (err) {
      unfinished += 1;
      logger.warn(
        "held conversations: could not open one whose turn was cut (conversation row %s, inbox=%s): %s",
        id,
        String(inboxId),
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const answersFrom = new Date(
    (p.answerSince ? spanOf(p).since : now()).getTime() - ANSWER_LOOKBACK_MS,
  );
  const { where } = heldMoves(inboxId, state.bots, responder);
  const deadline = now().getTime() + RUN_BUDGET_MS;
  let cursor = p.cursor;
  let moved = 0;
  let ended = false;
  while (!ended && now().getTime() < deadline) {
    const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.findMany({
        where: { ...where, ...after(cursor) },
        select: { id: true, chatwootConversationId: true },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    ended = page.length < PAGE;
    for (const conv of page) {
      if (now().getTime() >= deadline) {
        ended = false;
        break;
      }
      const cut = p.cut?.[String(conv.id)];
      // Counted above.
      if (cut === "open") {
        cursor = String(conv.id);
        continue;
      }
      try {
        const went = await releaseHeldConversation({
          tenantId,
          conversationDbId: conv.id,
          base,
          makeClient: deps.makeClient,
          ...(cut === "answer" ? {} : { answersFrom }),
        });
        if (went !== "stays") moved += 1;
      } catch (err) {
        unfinished += 1;
        logger.warn(
          "held conversations: could not move one (conv=%s inbox=%s): %s",
          String(conv.chatwootConversationId),
          String(inboxId),
          err instanceof Error ? err.message : String(err),
        );
      }
      cursor = String(conv.id);
    }
  }
  if (p.gaveUp) {
    const restarts = p.restarts ?? 0;
    if (moved > 0 && restarts < MAX_RESTARTS)
      return {
        outcome: "reschedule",
        runAt: now(),
        payload: { ...fresh(p), restarts: restarts + 1 },
      };
    // The answers are tried in the same run: a run of their own would clear the attempts.
    let answers = await answerCaught({ ...answering, p, cursor: undefined });
    let left = unfinished + (ended ? 0 : 1) + answers.unfinished;
    while (!answers.ended && now().getTime() < deadline) {
      answers = await answerCaught({
        ...answering,
        p: answers.p,
        cursor: answers.cursor,
      });
      left += answers.unfinished;
    }
    if (left > 0 || !answers.ended)
      throw new Error("the conversations left still cannot be settled");
    return { outcome: "done" };
  }
  const keep = { ...fresh(p), passes: p.passes ?? 0 };
  if (!ended)
    return {
      outcome: "reschedule",
      runAt: now(),
      payload: { ...keep, cursor, unfinished },
    };
  if (p.answerSince)
    return {
      outcome: "reschedule",
      runAt: new Date(
        Math.max(now().getTime(), spanOf(p).until.getTime() + ANSWER_DELAY_MS),
      ),
      payload: { ...keep, unfinished, phase: "answer" },
    };
  return endOfPass(p, unfinished, now);
}

function after(cursor: string | undefined): { id?: { gt: bigint } } {
  const id = cursor === undefined ? null : parseDbId(cursor);
  return id === null ? {} : { id: { gt: id } };
}

// The payload without the entry of a conversation that is settled, in the row too.
async function withoutCut(
  p: PassPayload,
  base: PrismaClient,
  at: { tenantId: bigint; inboxId: bigint },
  conv: { id: bigint; messageId?: number | null },
): Promise<PassPayload> {
  const { [String(conv.id)]: was, ...cut } = p.cut ?? {};
  if (was === undefined) return p;
  const gone = await runScopedOn(base, sysCtx(at.tenantId), (db) =>
    settleCutTurn(db, {
      ...at,
      conversationDbId: conv.id,
      was,
      messageId: conv.messageId,
    }),
  );
  return gone ? { ...p, cut } : p;
}

async function withOpened(
  p: PassPayload,
  base: PrismaClient,
  at: { tenantId: bigint; inboxId: bigint },
): Promise<PassPayload> {
  const opened = await runScopedOn(base, sysCtx(at.tenantId), (db) =>
    openedByPass(db, at.inboxId),
  );
  return { ...p, opened: { ...p.opened, ...opened } };
}

// What every payload of this inbox carries, whatever the pass is doing.
function fresh(p: PassPayload): PassPayload {
  return {
    inboxId: p.inboxId,
    ...(p.answerSince ? { answerSince: p.answerSince } : {}),
    ...(p.answerUntil ? { answerUntil: p.answerUntil } : {}),
    ...(p.cut && Object.keys(p.cut).length > 0 ? { cut: p.cut } : {}),
    ...(p.opened && Object.keys(p.opened).length > 0
      ? { opened: p.opened }
      : {}),
    ...(p.restarts ? { restarts: p.restarts } : {}),
  };
}

function spanOf(p: PassPayload): { since: Date; until: Date } {
  const since = new Date(p.answerSince ?? 0);
  return { since, until: p.answerUntil ? new Date(p.answerUntil) : since };
}

// The whole inbox again, from the start: what was moved is no longer a candidate, so only what was left
// is tried. The last pass leaves no cursor behind either, or the ladder's retries would start past the
// conversations it is there for.
function endOfPass(
  p: PassPayload,
  unfinished: number,
  now: () => Date,
): JobResult {
  if (unfinished === 0) return { outcome: "done" };
  const passes = (p.passes ?? 0) + 1;
  return passes >= MAX_PASSES
    ? {
        outcome: "reschedule",
        runAt: now(),
        payload: { ...fresh(p), gaveUp: unfinished },
      }
    : {
        outcome: "reschedule",
        runAt: new Date(now().getTime() + PASS_RETRY_MS * passes),
        payload: { ...fresh(p), passes },
      };
}

// The bot attached to an inbox of an account that had an agent deleted. Without an agent, a bot of ours
// comes off: a deleted agent's route is gone, so Chatwoot would start every new conversation `pending`
// on it. With one, an inbox left bare gets its bot back. A bind and an unbind write to Chatwoot before
// they commit, so either write here can land on theirs: the binding is read again after each one, and
// the pass they arm as they commit looks once more.
async function settleInboxBot(
  tenantId: bigint,
  inbox: {
    id: bigint;
    agentId: bigint | null;
    chatwootInstanceId: bigint;
    chatwootInboxId: number;
  },
  ours: Set<number>,
  base: PrismaClient,
  deps: RuntimeDeps,
): Promise<void> {
  const client = await loadChatwootClient(tenantId, inbox.chatwootInstanceId, {
    base,
    makeClient: deps.makeClient,
  });
  let attached = await client.inboxAgentBotId(inbox.chatwootInboxId);
  // `undefined` is a Chatwoot that could not say, and another vendor's bot is not ours to touch.
  if (attached === undefined) return;
  if (
    inbox.agentId === null
      ? attached === null || !ours.has(attached)
      : attached !== null
  )
    return;
  for (let i = 0; i < 3; i++) {
    const answering = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const row = await db.inbox.findUnique({
        where: { id: inbox.id },
        select: { agentId: true, chatwootInstanceId: true },
      });
      return row ? inboxResponder(db, row) : null;
    });
    const wanted = answering?.botId ?? null;
    if (wanted === attached) return;
    await client.setInboxAgentBot(inbox.chatwootInboxId, wanted);
    attached = wanted;
  }
}

// The outcomes after which the agent has nothing more to do about the message. A turn cut again, or taken
// over, is not among them.
const DECIDED = new Set<string>([
  "posted",
  "posted-partial",
  "skipped",
  "empty",
  "blocked",
  "answered-elsewhere",
]);

async function answerCaught(a: {
  p: PassPayload;
  tenantId: bigint;
  inboxId: bigint;
  responder: InboxResponder | null;
  base: PrismaClient;
  deps: RuntimeDeps;
  now: () => Date;
  cursor: string | undefined;
}): Promise<{
  // Without the entries this run settled.
  p: PassPayload;
  ended: boolean;
  cursor: string | undefined;
  unfinished: number;
}> {
  const { tenantId, inboxId, responder, base, now } = a;
  let p = a.p;
  if (!p.answerSince || responder === null || !responder.enabled)
    return { p, ended: true, cursor: undefined, unfinished: 0 };
  // Put to watch since, or outside its hours: nothing would come back for a message already here.
  const silent =
    isMonitoring(responder.mode) ||
    (await outOfHours(tenantId, responder.agentId, base, now()));
  const { since, until } = spanOf(p);
  const startedAt = now().getTime();
  const cutIds = Object.keys(p.cut ?? {}).map(BigInt);
  const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findMany({
      where: {
        inboxId,
        status: "pending",
        lastInboundMessageId: { not: null },
        AND: [
          // What `heldDestination` says stays with this agent: its own, and the ones nobody holds.
          {
            OR: [
              { assigneeType: null },
              { assigneeType: "AgentBot", assigneeId: null },
              { assigneeType: "AgentBot", assigneeId: responder.botId },
            ],
          },
          {
            OR: [
              {
                lastInboundAt: {
                  gte: new Date(since.getTime() - ANSWER_LOOKBACK_MS),
                  lte: new Date(until.getTime() + BINDING_CLOCK_SKEW_MS),
                },
              },
              { id: { in: cutIds } },
              {
                assigneeType: null,
                ...unansweredSince(
                  db,
                  new Date(since.getTime() - ANSWER_LOOKBACK_MS),
                ),
              },
            ],
          },
        ],
        ...after(a.cursor),
      },
      select: {
        id: true,
        chatwootConversationId: true,
        lastInboundMessageId: true,
        lastInboundAt: true,
        lastHandledMessageId: true,
      },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
  );
  let unfinished = 0;
  let cursor = a.cursor;
  let handled = 0;
  for (const conv of page) {
    if (now().getTime() - startedAt > RUN_BUDGET_MS) break;
    cursor = String(conv.id);
    handled += 1;
    const cut = p.cut?.[String(conv.id)];
    // The one whose turn had acted is the release's, and it is tried again there.
    if (cut === "open") continue;
    const seen = {
      id: conv.id,
      messageId: conv.lastInboundMessageId,
      handled: conv.lastHandledMessageId,
    };
    if (p.opened?.[String(conv.id)] === seen.messageId) continue;
    // A gate can have marked the message of a cut turn, and a reply claimed may never have gone out:
    // of that one only Chatwoot knows, and the re-engage reads it there.
    if (
      cut !== "answer" &&
      seen.handled !== null &&
      (seen.messageId ?? 0) <= seen.handled
    ) {
      p = await withoutCut(p, base, a, seen);
      continue;
    }
    // From long before the change: what the agent's own bot, or nobody, already had, which the release
    // leaves alone.
    const tooOld =
      cut !== "answer" &&
      (conv.lastInboundAt?.getTime() ?? 0) <
        since.getTime() - ANSWER_LOOKBACK_MS;
    try {
      const { outcome, refusal } =
        silent || (await agentCannotAnswer(tenantId, conv.id, base))
          ? { outcome: "agent-unavailable", refusal: "team" }
          : await reengageConversation(
              sysCtx(tenantId),
              conv.id,
              a.deps,
              base,
              {
                overdue:
                  tooOld ||
                  now().getTime() >=
                    answerDeadline(conv.lastInboundAt, since, until),
              },
            );
      // As the bot: a customer wrote and got no answer, so the team is told.
      const went =
        refusal === "team"
          ? await releaseHeldConversation({
              tenantId,
              conversationDbId: conv.id,
              base,
              makeClient: a.deps.makeClient,
              announceAs: responder.botId,
              refused: true,
              ...(outcome === "overdue" ? { overdue: seen } : {}),
            })
          : null;
      if (went === "team") p = await withOpened(p, base, a);
      // Decided, so a pass that goes on for another conversation does not ask the agent again.
      if (went === "team" || refusal === "stays" || DECIDED.has(outcome))
        p = await withoutCut(p, base, a, seen);
      // Anything else is not an answer: it is tried again while the same message waits.
      else if (await stillWaiting(tenantId, seen, cut, base)) unfinished += 1;
    } catch (err) {
      unfinished += 1;
      logger.warn(
        "held conversations: the new agent could not answer (conv=%s): %s",
        String(conv.chatwootConversationId),
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return {
    p,
    ended: handled === page.length && page.length < PAGE,
    cursor,
    unfinished,
  };
}

// Until when the inbox's agent may still answer a message: ten minutes from the change, or from the
// message when it came after. By the clock and not by the tries, so a slow queue does not stretch it.
// Several changes in one span do not either.
function answerDeadline(
  lastInboundAt: Date | null,
  since: Date,
  until: Date,
): number {
  const from = Math.max(lastInboundAt?.getTime() ?? 0, since.getTime());
  return Math.min(from, until.getTime()) + ANSWER_LOOKBACK_MS;
}

// Whether the message the agent was asked about is still there with nobody's answer. A newer one has a
// turn of its own.
async function stillWaiting(
  tenantId: bigint,
  seen: { id: bigint; messageId: number | null },
  cut: CutTurns[string] | undefined,
  base: PrismaClient,
): Promise<boolean> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: { id: seen.id },
      select: {
        status: true,
        assigneeType: true,
        lastInboundMessageId: true,
        lastHandledMessageId: true,
      },
    });
    if (conv?.status !== "pending") return false;
    if (conv.assigneeType !== null && conv.assigneeType !== "AgentBot")
      return false;
    if (conv.lastInboundMessageId !== seen.messageId) return false;
    return (
      cut === "answer" ||
      conv.lastHandledMessageId === null ||
      conv.lastHandledMessageId < (seen.messageId ?? 0)
    );
  });
}

// Outside its Availability the agent does not answer, and the re-engage does not ask.
async function outOfHours(
  tenantId: bigint,
  agentId: bigint,
  base: PrismaClient,
  at: Date,
): Promise<boolean> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { businessHoursId: true },
    });
    if (!agent?.businessHoursId) return false;
    const hours = await db.businessHours.findUnique({
      where: { id: agent.businessHoursId },
      select: { windows: true, exceptions: true, timezone: true },
    });
    return hours ? isOutOfHoursNow(parseSchedule(hours), at) : false;
  });
}

let registered = false;
export function registerHeldConversationsHandler(): void {
  if (registered) return;
  registered = true;
  // Wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("HELD_CONVERSATIONS", (job, base) =>
    heldConversationsHandler(job, base),
  );
}
