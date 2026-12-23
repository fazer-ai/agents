import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import type { RuntimeDeps } from "@/graph/runtime";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isOutOfHoursNow, parseSchedule } from "@/modules/business-hours/hours";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  heldWhere,
  type InboxResponder,
  inboxResponder,
  ourBotIds,
} from "./held";
import { releaseHeldConversation } from "./held-release";
import { reengageConversation } from "./reengage";

// The background pass over ONE inbox after its agent was switched off, replaced, removed or deleted
// (./held.ts has the rule), in pages, each run saving where it stopped.
//
// 1. RELEASE: every conversation a bot of ours still holds goes where the inbox says now.
// 2. ANSWER, after a change of agent only: a message the change caught in the middle, which nothing has
//    decided about, is answered by the new one. The older backlog is the team's to look at.

const PAGE = 20;
// What one run spends before it saves its place and lets other jobs in. Well under the job's deadline.
const RUN_BUDGET_MS = 60_000;
const MAX_PASSES = 5;
const PASS_RETRY_MS = 60_000;
// How far before the change a message still counts as caught by it, and how long the flushes already
// armed get to answer on their own.
const ANSWER_LOOKBACK_MS = 10 * 60_000;
const ANSWER_DELAY_MS = 30_000;
// The mirror's clock is Chatwoot's, and the change's is ours.
const CLOCK_SLACK_MS = 5_000;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

interface PassPayload {
  inboxId: string;
  answerSince?: string;
  phase?: "answer";
  cursor?: string;
  // Conversations this pass could not finish (Chatwoot did not answer, or a turn was running).
  unfinished?: number;
  passes?: number;
}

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
  const p = readPayload(job.payload);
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

  if (p.phase === "answer")
    return answerCaught({
      p,
      tenantId,
      inboxId,
      responder,
      since: p.answerSince ? new Date(p.answerSince) : null,
      base,
      deps,
      now,
    });

  if (
    p.cursor === undefined &&
    inbox.agentId === null &&
    inbox.instance.retiredBotIds.length > 0
  )
    await detachRetiredBot(tenantId, inbox, base, deps);

  const startedAt = now().getTime();
  const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findMany({
      where: {
        ...heldWhere([inboxId], state.bots),
        ...after(p.cursor),
        // The agent that answers keeps its own, and answers a conversation nobody holds.
        ...(responder?.enabled
          ? { assigneeType: "AgentBot", assigneeId: { not: responder.botId } }
          : {}),
      },
      select: { id: true, chatwootConversationId: true },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
  );
  let unfinished = p.unfinished ?? 0;
  let cursor = p.cursor;
  let handled = 0;
  for (const conv of page) {
    if (now().getTime() - startedAt > RUN_BUDGET_MS) break;
    try {
      await releaseHeldConversation({
        tenantId,
        conversationDbId: conv.id,
        base,
        makeClient: deps.makeClient,
      });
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
    handled += 1;
  }
  const keep = { inboxId: p.inboxId, ...answerOf(p), passes: p.passes ?? 0 };
  if (handled < page.length || page.length === PAGE)
    return {
      outcome: "reschedule",
      runAt: now(),
      payload: { ...keep, cursor, unfinished },
    };
  if (unfinished > 0) return nextPass(keep, unfinished, now);
  if (p.answerSince)
    return {
      outcome: "reschedule",
      runAt: new Date(
        Math.max(
          now().getTime(),
          new Date(p.answerSince).getTime() + ANSWER_DELAY_MS,
        ),
      ),
      payload: { inboxId: p.inboxId, ...answerOf(p), phase: "answer" },
    };
  return { outcome: "done" };
}

function after(cursor: string | undefined): { id?: { gt: bigint } } {
  const id = cursor === undefined ? null : parseDbId(cursor);
  return id === null ? {} : { id: { gt: id } };
}

function answerOf(p: PassPayload): { answerSince?: string } {
  return p.answerSince ? { answerSince: p.answerSince } : {};
}

// The whole inbox again, from the start: what was moved is no longer a candidate, so only what was left
// is tried. Out of passes, the job fails, and the scheduler's own ladder and dead-letter alert take it.
function nextPass(
  keep: Record<string, unknown> & { passes: number },
  unfinished: number,
  now: () => Date,
): JobResult {
  const passes = keep.passes + 1;
  if (passes >= MAX_PASSES)
    throw new Error(
      `${unfinished} conversation(s) could not be moved after ${passes} passes`,
    );
  return {
    outcome: "reschedule",
    runAt: new Date(now().getTime() + PASS_RETRY_MS * passes),
    payload: { ...keep, passes },
  };
}

// The bot of a deleted agent, still attached to the inbox: its route is gone, so Chatwoot would start
// every new conversation `pending` on it. Only a bot of a deleted agent, and only while the inbox has
// no agent. An agent bound while this ran is attached again.
async function detachRetiredBot(
  tenantId: bigint,
  inbox: {
    id: bigint;
    chatwootInstanceId: bigint;
    chatwootInboxId: number;
    instance: { retiredBotIds: number[] };
  },
  base: PrismaClient,
  deps: RuntimeDeps,
): Promise<void> {
  const client = await loadChatwootClient(tenantId, inbox.chatwootInstanceId, {
    base,
    makeClient: deps.makeClient,
  });
  const attached = await client.inboxAgentBotId(inbox.chatwootInboxId);
  if (attached == null || !inbox.instance.retiredBotIds.includes(attached))
    return;
  await client.setInboxAgentBot(inbox.chatwootInboxId, null);
  const bound = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const row = await db.inbox.findUnique({
      where: { id: inbox.id },
      select: { agentId: true, chatwootInstanceId: true },
    });
    return row ? inboxResponder(db, row) : null;
  });
  if (bound?.botId != null)
    await client.setInboxAgentBot(inbox.chatwootInboxId, bound.botId);
}

async function answerCaught(a: {
  p: PassPayload;
  tenantId: bigint;
  inboxId: bigint;
  responder: InboxResponder | null;
  since: Date | null;
  base: PrismaClient;
  deps: RuntimeDeps;
  now: () => Date;
}): Promise<JobResult> {
  const { p, tenantId, responder, since, base, now } = a;
  if (
    since === null ||
    responder === null ||
    !responder.enabled ||
    responder.botId === null ||
    isMonitoring(responder.mode) ||
    (await outOfHours(tenantId, responder.agentId, base, now()))
  )
    return { outcome: "done" };
  const startedAt = now().getTime();
  const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findMany({
      where: {
        inboxId: a.inboxId,
        status: "pending",
        assigneeType: "AgentBot",
        assigneeId: responder.botId,
        lastInboundMessageId: { not: null },
        lastInboundAt: {
          gte: new Date(since.getTime() - ANSWER_LOOKBACK_MS),
          lte: new Date(since.getTime() + CLOCK_SLACK_MS),
        },
        ...after(p.cursor),
      },
      select: {
        id: true,
        chatwootConversationId: true,
        lastInboundMessageId: true,
        lastHandledMessageId: true,
      },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
  );
  let unfinished = p.unfinished ?? 0;
  let cursor = p.cursor;
  let handled = 0;
  for (const conv of page) {
    if (now().getTime() - startedAt > RUN_BUDGET_MS) break;
    cursor = String(conv.id);
    handled += 1;
    const owed =
      conv.lastHandledMessageId === null ||
      (conv.lastInboundMessageId ?? 0) > conv.lastHandledMessageId;
    if (!owed) continue;
    try {
      const { outcome } = await reengageConversation(
        sysCtx(tenantId),
        conv.id,
        a.deps,
        base,
      );
      if (outcome === "busy" || outcome === "thread-busy") unfinished += 1;
    } catch (err) {
      unfinished += 1;
      logger.warn(
        "held conversations: the new agent could not answer (conv=%s): %s",
        String(conv.chatwootConversationId),
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const keep = {
    inboxId: p.inboxId,
    ...answerOf(p),
    phase: "answer" as const,
    passes: p.passes ?? 0,
  };
  if (handled < page.length || page.length === PAGE)
    return {
      outcome: "reschedule",
      runAt: now(),
      payload: { ...keep, cursor, unfinished },
    };
  if (unfinished > 0) return nextPass(keep, unfinished, now);
  return { outcome: "done" };
}

// Outside its Availability the agent does not answer, and the re-engage does not ask: the message stays
// for the next opening, like any other that arrives then.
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
