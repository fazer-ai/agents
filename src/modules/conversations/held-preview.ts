import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { normalizeAgentMode } from "@/modules/agents/mode";
import { requireTenant } from "@/modules/agents/service";
import { auditMutation } from "@/modules/audit/service";
import { threadsOwedByOthers } from "@/modules/availability/resume";
import { OWES_AFTER_HANDOVER } from "@/modules/debounce/owed";
import {
  ANSWER_LOOKBACK_MS,
  armHeldByAgent,
  heldConversationsKey,
  heldMoves,
  type InboxResponder,
  inboxesHeldByAgent,
  inboxResponder,
  ourBotIds,
  type PassPayload,
  takenBack,
  unansweredSince,
} from "./held";
import { HANDED_OVER } from "./responder";
import { answersNothingNow, whyNotRunnable } from "./runnable";

// What a change will do to the conversations in progress, said before it is made: the console, REST and
// the MCP previews all read this. The number comes from the same definition the pass uses (./held.ts),
// over our mirror, so it is the count at this moment and not a promise about the next one.
export interface HeldPreview {
  count: number;
  // "team": opened for people. "agent": taken over by the inbox's agent. "none": the change moves nobody.
  goesTo: "team" | "agent" | "none";
  // Besides `count`, how many go to the agent of their inbox, when the change sends them to both.
  toAgent?: number;
  // These conversations are being moved already.
  underway?: true;
  // The last try could not move them all. It goes on trying by itself.
  failing?: true;
  // Of an agent: it is the one on some inbox, so while it is off a customer's message there opens the
  // conversation, whatever its mode.
  answers?: true;
}

// How many go to each side. To the agent only if it can run, and only the ones whose customer is not
// waiting since long before: what the move itself asks before handing a conversation over. `binding`
// says the change is the bind of this responder, which gives it a bot on the account if it has none.
async function countHeldMoves(
  db: ScopedDb,
  tenantId: bigint,
  inbox: { id: bigint; chatwootInstanceId: bigint },
  responder: InboxResponder | null,
  // The conversations handed to another agent that the change takes away from it (`heldMoves`).
  leaving: { agentId: bigint } | "all",
  binding = false,
): Promise<{ team: number; agent: number }> {
  const owed = responder
    ? await threadsOwedByOthers(db, responder.agentId)
    : [];
  const where = heldMoves(
    inbox.id,
    await ourBotIds(db, inbox.chatwootInstanceId),
    responder,
    owed,
    leaving,
  );
  const count = await db.conversation.count({ where });
  if (!responder?.enabled) return { team: count, agent: 0 };
  // Nobody's, or already this agent's: the change moves none of them, and opens the ones left waiting.
  const unmoved: Prisma.ConversationWhereInput = {
    inboxId: inbox.id,
    status: "pending",
    threadId: { notIn: owed },
    OR: [
      { assigneeType: null },
      { assigneeType: "AgentBot", assigneeId: null },
      { assigneeType: "AgentBot", assigneeId: responder.botId },
    ],
  };
  const stays: Prisma.ConversationWhereInput = {
    AND: [unmoved, { NOT: HANDED_OVER }],
  };
  const mode = normalizeAgentMode(responder.mode);
  // An agent in test answers the conversations where it was activated, and takes those.
  const answers: Prisma.ConversationWhereInput =
    mode === "test" ? { testActivatedAt: { not: null } } : {};
  const one = await db.conversation.findFirst({
    where: { AND: [{ OR: [where, stays] }, answers] },
    select: { chatwootConversationId: true, threadId: true },
  });
  const stopped =
    mode === "monitoring" ||
    (responder.botId === null && !binding) ||
    (one !== null &&
      (await whyNotRunnable(db, {
        tenantId,
        instanceId: inbox.chatwootInstanceId,
        conversationId: one.chatwootConversationId,
        agentId: responder.agentId,
        threadId: one.threadId,
      })) !== null);
  // What it answers waits its ten minutes. The rest, and all of it for an agent that will not answer now,
  // is opened as soon as the pass gets there.
  const now = new Date();
  // One a handover left owed reads as answered by the marks, and waits like any other. Up to now it is every
  // one, since Chatwoot's clock can be ahead of ours.
  const owing: Prisma.ConversationWhereInput = OWES_AFTER_HANDOVER;
  const waiting = (before: Date): Prisma.ConversationWhereInput => ({
    OR: [
      unansweredSince(db, before),
      before === now ? owing : { ...owing, lastInboundAt: { lt: before } },
    ],
  });
  const waited = (ofWhich: Prisma.ConversationWhereInput, before: Date) =>
    db.conversation.count({ where: { AND: [ofWhich, waiting(before)] } });
  // Taken back from another agent with this one's bot on it or none, as a handover leaves it: it goes to the
  // team only with a customer waiting, and is this agent's again otherwise.
  const quiet = (ofWhich: Prisma.ConversationWhereInput) =>
    db.conversation.count({
      where: {
        AND: [where, takenBack(leaving), unmoved, ofWhich],
        NOT: waiting(now),
      },
    });
  if (stopped)
    return {
      team: count - (await quiet({})) + (await waited(stays, now)),
      agent: 0,
    };
  const before = (await answersNothingNow(db, responder.agentId, inbox.id, now))
    ? now
    : new Date(now.getTime() - ANSWER_LOOKBACK_MS);
  const taken = await db.conversation.count({
    where: { AND: [where, answers] },
  });
  const agent =
    taken -
    (await db.conversation.count({
      where: {
        AND: [
          where,
          answers,
          { OR: [waiting(before), { threadId: { in: owed } }] },
        ],
      },
    }));
  // Nobody's, and the customer wrote a moment ago: the inbox's new agent is who answers it.
  const unassigned: Prisma.ConversationWhereInput = {
    AND: [
      stays,
      answers,
      { OR: [{ assigneeType: null }, { assigneeId: null }] },
    ],
  };
  const gained = binding
    ? (await waited(unassigned, now)) - (await waited(unassigned, before))
    : 0;
  const left =
    (await waited({ AND: [stays, answers] }, before)) +
    (mode === "test"
      ? (await waited({ AND: [stays, { testActivatedAt: null }] }, now)) -
        (await quiet({ testActivatedAt: null }))
      : 0);
  return { team: count - agent + left, agent: agent + gained };
}

function asPreview(split: { team: number; agent: number }): HeldPreview {
  if (split.team === 0 && split.agent > 0)
    return { count: split.agent, goesTo: "agent" };
  return {
    count: split.team,
    goesTo: "team",
    ...(split.agent > 0 ? { toAgent: split.agent } : {}),
  };
}

// What switching this agent off, or deleting it, gives away: to the team in the inboxes it answers, and
// to whoever answers now in the ones it answered before. `underway` is a pass already armed over any of
// them, so the number is on its way down by itself. `deleting` leaves its inboxes with no agent, which ends
// the handovers made in them: those go to the team too.
async function countHeldByAgent(
  db: ScopedDb,
  tenantId: bigint,
  agentId: bigint,
  deleting: boolean,
): Promise<{
  team: number;
  agent: number;
  underway: boolean;
  failing: boolean;
  answers: boolean;
}> {
  const { bound, former } = await inboxesHeldByAgent(db, agentId);
  const total = { team: 0, agent: 0 };
  const leaving = { agentId };
  for (const inbox of bound)
    total.team += (
      await countHeldMoves(
        db,
        tenantId,
        inbox,
        null,
        deleting ? "all" : leaving,
      )
    ).team;
  for (const inbox of former) {
    const split = await countHeldMoves(
      db,
      tenantId,
      inbox,
      await inboxResponder(db, inbox),
      leaving,
    );
    total.team += split.team;
    total.agent += split.agent;
  }
  const armed = await db.schedulerJob.findMany({
    where: {
      kind: "HELD_CONVERSATIONS",
      dedupeKey: {
        in: [...bound, ...former].map((i) => heldConversationsKey(i.id)),
      },
      status: { in: ["PENDING", "CLAIMED"] },
    },
    select: { payload: true, attempts: true },
  });
  return {
    ...total,
    // Refused by Chatwoot one by one, or a run that did not end.
    failing: armed.some(({ payload, attempts }) => {
      const pass = payload as PassPayload;
      return !!pass.failingSince || (pass.failed ?? 0) > 0 || attempts > 0;
    }),
    // One that only has its last look left moves nothing by itself.
    underway: armed.some((job) => !(job.payload as PassPayload).settled),
    answers: bound.length > 0,
  };
}

async function heldByAgent(
  db: ScopedDb,
  tenantId: bigint,
  agentId: bigint,
  deleting = false,
): Promise<HeldPreview> {
  const { underway, failing, answers, ...split } = await countHeldByAgent(
    db,
    tenantId,
    agentId,
    deleting,
  );
  return {
    ...asPreview(split),
    ...(underway ? { underway: true as const } : {}),
    ...(failing && split.team + split.agent > 0
      ? { failing: true as const }
      : {}),
    ...(answers ? { answers: true as const } : {}),
  };
}

// Switching an agent off, or deleting it.
export async function previewAgentStop(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
  { deleting = false }: { deleting?: boolean } = {},
): Promise<HeldPreview> {
  return runScopedOn(base, ctx, async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    return heldByAgent(db, requireTenant(ctx), agentId, deleting);
  });
}

// Binding another agent to an inbox, or none (null).
export async function previewInboxChange(
  ctx: TenantContext,
  inboxId: bigint,
  nextAgentId: bigint | null,
  base: PrismaClient = basePrisma,
): Promise<HeldPreview> {
  return runScopedOn(base, ctx, async (db) => {
    // biome-ignore lint/plugin/one-conversation-responder: what binding another agent to the inbox would move.
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        agentId: true,
        chatwootInstanceId: true,
        instance: { select: { disconnectedAt: true } },
      },
    });
    if (!inbox)
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    const next = await inboxResponder(db, { ...inbox, agentId: nextAgentId });
    if (nextAgentId !== null && next === null)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    // biome-ignore lint/plugin/one-conversation-responder: what binding another agent to the inbox would move.
    if (inbox.agentId === nextAgentId || inbox.instance.disconnectedAt !== null)
      return { count: 0, goesTo: "none" };
    return asPreview(
      await countHeldMoves(db, requireTenant(ctx), inbox, next, "all", true),
    );
  });
}

// The number for a change being APPLIED: it only informs, so a count that fails (a transaction that ran
// out of time) does not stop the change. What the change itself refuses, it refuses by itself.
export async function heldForApply(
  count: Promise<HeldPreview>,
): Promise<{ heldConversations?: HeldPreview }> {
  try {
    return { heldConversations: await count };
  } catch (err) {
    logger.warn(
      "conversations: could not count what a change moves, applying it all the same: %s",
      err instanceof Error ? err.message : String(err),
    );
    return {};
  }
}

// Opens for the team what an agent that is ALREADY off is still holding: the conversations it kept from
// before switching it off released them by itself. Asked by a person, with the number on the screen. The
// number only informs: null when it could not be counted, and the pass is armed all the same. Counted in
// a transaction of its own, since one that failed there would take the arming with it.
export async function releaseStoppedAgent(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<HeldPreview | null> {
  const tenantId = requireTenant(ctx);
  const { heldConversations: held = null } = await heldForApply(
    runScopedOn(base, ctx, (db) => heldByAgent(db, tenantId, agentId)),
  );
  return runScopedOn(base, ctx, async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { enabled: true },
    });
    if (!agent)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    if (agent.enabled)
      throw new ConflictError(
        "this agent is on, so its conversations are its own to answer",
        "errors.agentStillOn",
      );
    if (held === null || held.count > 0) {
      await armHeldByAgent(db, { tenantId, agentId });
      await auditMutation(db, ctx, {
        action: "agent.release_conversations",
        target: `agent:${agentId}`,
        after: { count: held && held.count + (held.toAgent ?? 0) },
      });
    }
    return held;
  });
}
