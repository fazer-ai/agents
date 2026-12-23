import type { Prisma } from "@/../generated/prisma/client";
import type { ScopedDb } from "@/lib/tenancy";
import { isMonitoring, normalizeAgentMode } from "@/modules/agents/mode";
import { upsertJobRow } from "@/modules/scheduler/service";

// The conversations an inbox's bot is holding for an agent that will not answer them.
//
// THE RULE: an agent that cannot answer does not hold a conversation. Chatwoot keeps it `pending` on the
// bot that had it whatever happens to the agent behind that bot, and `pending` tells nobody on the team.
// Where it goes is decided by the inbox as it stands when each one is moved, never by what the change
// asked for, so two changes in a row, or a restart halfway, converge (docs/chatwoot.md).

// Which bots are ours on this Chatwoot account, the ones of agents deleted since included: Chatwoot goes
// on naming those, and only this instance ever answered for them. Anything else is another vendor's.
export async function ourBotIds(
  db: ScopedDb,
  chatwootInstanceId: bigint,
): Promise<Set<number>> {
  const bots = await db.chatwootAgentBot.findMany({
    where: { chatwootInstanceId },
    select: { chatwootAgentBotId: true },
  });
  const instance = await db.chatwootInstance.findUnique({
    where: { id: chatwootInstanceId },
    select: { retiredBotIds: true },
  });
  return new Set([
    ...bots.map((b) => b.chatwootAgentBotId),
    ...(instance?.retiredBotIds ?? []),
  ]);
}

// Who answers an inbox now, as far as holding a conversation goes.
export interface InboxResponder {
  agentId: bigint;
  enabled: boolean;
  mode: string;
  // Null while the agent was never provisioned on this account.
  botId: number | null;
}

export async function inboxResponder(
  db: ScopedDb,
  inbox: { agentId: bigint | null; chatwootInstanceId: bigint },
): Promise<InboxResponder | null> {
  if (inbox.agentId === null) return null;
  const agent = await db.agent.findUnique({
    where: { id: inbox.agentId },
    select: { enabled: true, mode: true },
  });
  if (!agent) return null;
  const bot = await db.chatwootAgentBot.findFirst({
    where: {
      chatwootInstanceId: inbox.chatwootInstanceId,
      agentId: inbox.agentId,
    },
    select: { chatwootAgentBotId: true },
  });
  return {
    agentId: inbox.agentId,
    enabled: agent.enabled,
    mode: agent.mode,
    botId: bot?.chatwootAgentBotId ?? null,
  };
}

// "stays": nothing to do, and that includes an agent switched ON in test or monitoring, whose own
// conversations start `pending` by design. "agent" and "team" are where the conversation goes.
export type HeldDestination = "stays" | "agent" | "team";

export function heldDestination(
  holderBotId: number | null,
  responder: InboxResponder | null,
): HeldDestination {
  if (!responder?.enabled) return "team";
  if (holderBotId === null || holderBotId === responder.botId) return "stays";
  return isMonitoring(responder.mode) ? "team" : "agent";
}

// The conversations of an inbox a bot of ours is holding, or that nobody is: `pending`, no person, no
// other vendor's bot. One definition for the pass, the number the console shows and the preview.
export function heldWhere(
  inboxIds: bigint[],
  bots: Set<number>,
): Prisma.ConversationWhereInput {
  return {
    inboxId: { in: inboxIds },
    status: "pending",
    OR: [
      { assigneeType: null },
      { assigneeType: "AgentBot", assigneeId: { in: [...bots] } },
      { assigneeType: "AgentBot", assigneeId: null },
    ],
  };
}

// What the pass over an inbox moves, and where: the rule above as a query, over the responder the inbox
// has or is about to have. The pass and every number shown before a change read this one.
export function heldMoves(
  inboxId: bigint,
  bots: Set<number>,
  responder: InboxResponder | null,
): { where: Prisma.ConversationWhereInput; goesTo: "team" | "agent" } {
  const where = heldWhere([inboxId], bots);
  if (!responder?.enabled) return { where, goesTo: "team" };
  return {
    // The agent that answers keeps its own, and answers a conversation nobody holds.
    where: {
      ...where,
      assigneeType: "AgentBot",
      assigneeId: { not: responder.botId },
    },
    // On in test or monitoring it takes nothing from another bot, so those are opened.
    goesTo:
      normalizeAgentMode(responder.mode) === "production" ? "agent" : "team",
  };
}

export async function countHeldMoves(
  db: ScopedDb,
  inbox: { id: bigint; chatwootInstanceId: bigint },
  responder: InboxResponder | null,
): Promise<{ count: number; goesTo: "team" | "agent" }> {
  const { where, goesTo } = heldMoves(
    inbox.id,
    await ourBotIds(db, inbox.chatwootInstanceId),
    responder,
  );
  return { count: await db.conversation.count({ where }), goesTo };
}

interface HeldInbox {
  id: bigint;
  agentId: bigint | null;
  chatwootInstanceId: bigint;
}

const HELD_INBOX = { id: true, agentId: true, chatwootInstanceId: true };

// Every inbox where this agent holds something: the ones it answers, and the ones it answered before
// and its bot still has conversations in (`former`). Not on a disconnected account, where the pass
// writes nothing.
export async function inboxesHeldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<{ bound: HeldInbox[]; former: HeldInbox[] }> {
  const bound = await db.inbox.findMany({
    where: { agentId, instance: { disconnectedAt: null } },
    select: HELD_INBOX,
  });
  const bots = await db.chatwootAgentBot.findMany({
    where: { agentId, instance: { disconnectedAt: null } },
    select: { chatwootInstanceId: true, chatwootAgentBotId: true },
  });
  const former: HeldInbox[] = [];
  for (const b of bots)
    former.push(
      ...(await db.inbox.findMany({
        where: {
          chatwootInstanceId: b.chatwootInstanceId,
          OR: [{ agentId: null }, { agentId: { not: agentId } }],
          conversations: {
            some: {
              status: "pending",
              assigneeType: "AgentBot",
              assigneeId: b.chatwootAgentBotId,
            },
          },
        },
        select: HELD_INBOX,
      })),
    );
  return { bound, former };
}

// What switching this agent off, or deleting it, gives away: to the team in the inboxes it answers, and
// to whoever answers now in the ones it answered before. `underway` is a pass already armed over any of
// them, so the number is on its way down by itself.
export async function countHeldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<{ team: number; agent: number; underway: boolean }> {
  const { bound, former } = await inboxesHeldByAgent(db, agentId);
  const total = { team: 0, agent: 0 };
  for (const inbox of bound)
    total.team += (await countHeldMoves(db, inbox, null)).count;
  for (const inbox of former) {
    const { count, goesTo } = await countHeldMoves(
      db,
      inbox,
      await inboxResponder(db, inbox),
    );
    total[goesTo] += count;
  }
  const armed = await db.schedulerJob.count({
    where: {
      kind: "HELD_CONVERSATIONS",
      dedupeKey: {
        in: [...bound, ...former].map((i) => heldConversationsKey(i.id)),
      },
      status: { in: ["PENDING", "CLAIMED"] },
    },
  });
  return { ...total, underway: armed > 0 };
}

export function heldConversationsKey(inboxId: bigint): string {
  return `held-conversations:${inboxId}`;
}

// Arms the pass over one inbox, inside the caller's transaction, so a change that commits always has
// its pass and one that rolls back has none. `answerSince` is set by a change of agent: from that
// moment the new agent also answers what the change caught in the middle. A pass that has not finished
// keeps the span it still owes, whatever arms it again (the old agent switched off right after).
export async function armHeldConversations(
  db: ScopedDb,
  params: {
    tenantId: bigint;
    inboxId: bigint;
    answerSince?: Date;
  },
): Promise<void> {
  const dedupeKey = heldConversationsKey(params.inboxId);
  const [open] = await db.$queryRaw<
    Array<{ since: string | null; until: string | null }>
  >`
    SELECT payload->>'answerSince' AS since, payload->>'answerUntil' AS until
      FROM scheduler_jobs
     WHERE tenant_id = ${params.tenantId}
       AND kind = 'HELD_CONVERSATIONS'
       AND dedupe_key = ${dedupeKey}
       AND status IN ('PENDING', 'CLAIMED')
       FOR UPDATE`;
  const now = params.answerSince?.toISOString() ?? null;
  const since = open?.since ?? now;
  const until = now ?? open?.until ?? since;
  await upsertJobRow(db, {
    tenantId: params.tenantId,
    kind: "HELD_CONVERSATIONS",
    dedupeKey,
    rearm: "new-work",
    runAt: new Date(),
    payload: {
      inboxId: String(params.inboxId),
      ...(since ? { answerSince: since, answerUntil: until } : {}),
    },
  });
}

export async function armHeldByAgent(
  db: ScopedDb,
  params: { tenantId: bigint; agentId: bigint },
): Promise<void> {
  const { bound, former } = await inboxesHeldByAgent(db, params.agentId);
  await armInboxes(db, params.tenantId, [...bound, ...former]);
}

async function armInboxes(
  db: ScopedDb,
  tenantId: bigint,
  inboxes: HeldInbox[],
): Promise<void> {
  // In one order, since each of these rows is locked until the caller commits.
  const ordered = inboxes.toSorted((a, b) => (a.id < b.id ? -1 : 1));
  for (const inbox of ordered)
    await armHeldConversations(db, { tenantId, inboxId: inbox.id });
}

// The account rows first, for `retireAgent` below, which writes them: a bind takes the account and then
// the agent, so a delete that locked the agent first would deadlock with it.
export async function lockAccountsOfAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<void> {
  await db.$queryRaw`
    SELECT id FROM chatwoot_instances
     WHERE id IN (
       SELECT chatwoot_instance_id FROM chatwoot_agent_bots WHERE agent_id = ${agentId}
     )
     ORDER BY id
       FOR NO KEY UPDATE`;
}

// Before an agent's rows are deleted: its bots are remembered as ours, and the pass over its inboxes is
// armed while the binding still says which ones they are.
export async function retireAgent(
  db: ScopedDb,
  params: { tenantId: bigint; agentId: bigint },
): Promise<void> {
  const bots = await db.chatwootAgentBot.findMany({
    where: { agentId: params.agentId },
    select: { chatwootInstanceId: true, chatwootAgentBotId: true },
  });
  for (const bot of bots)
    await db.chatwootInstance.update({
      where: { id: bot.chatwootInstanceId },
      data: { retiredBotIds: { push: bot.chatwootAgentBotId } },
    });
  await armHeldByAgent(db, params);
}
