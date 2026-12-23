import type { Prisma } from "@/../generated/prisma/client";
import type { ScopedDb } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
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

export async function countHeldInInbox(
  db: ScopedDb,
  inbox: { id: bigint; chatwootInstanceId: bigint },
): Promise<number> {
  return db.conversation.count({
    where: heldWhere([inbox.id], await ourBotIds(db, inbox.chatwootInstanceId)),
  });
}

interface HeldInbox {
  id: bigint;
  chatwootInstanceId: bigint;
}

// Every inbox where this agent holds something: the ones it answers, and the ones it answered before
// and still has conversations in (`former`, where only its own bot's are its to give).
export async function inboxesHeldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<{ bound: HeldInbox[]; former: HeldInbox[]; botIds: number[] }> {
  const bound = await db.inbox.findMany({
    where: { agentId },
    select: { id: true, chatwootInstanceId: true },
  });
  const bots = await db.chatwootAgentBot.findMany({
    where: { agentId },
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
        select: { id: true, chatwootInstanceId: true },
      })),
    );
  return { bound, former, botIds: bots.map((b) => b.chatwootAgentBotId) };
}

// What switching this agent off, or deleting it, gives away.
export async function countHeldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<number> {
  const { bound, former, botIds } = await inboxesHeldByAgent(db, agentId);
  let count = 0;
  for (const inbox of bound) count += await countHeldInInbox(db, inbox);
  const inFormer =
    former.length === 0
      ? 0
      : await db.conversation.count({
          where: {
            inboxId: { in: former.map((i) => i.id) },
            status: "pending",
            assigneeType: "AgentBot",
            assigneeId: { in: botIds },
          },
        });
  return count + inFormer;
}

export function heldConversationsKey(inboxId: bigint): string {
  return `held-conversations:${inboxId}`;
}

// Arms the pass over one inbox, inside the caller's transaction, so a change that commits always has
// its pass and one that rolls back has none. `answerSince` is set by a change of agent: from that
// moment the new agent also answers what the change caught in the middle.
export async function armHeldConversations(
  db: ScopedDb,
  params: {
    tenantId: bigint;
    inboxId: bigint;
    answerSince?: Date;
  },
): Promise<void> {
  await upsertJobRow(db, {
    tenantId: params.tenantId,
    kind: "HELD_CONVERSATIONS",
    dedupeKey: heldConversationsKey(params.inboxId),
    rearm: "new-work",
    runAt: new Date(),
    payload: {
      inboxId: String(params.inboxId),
      ...(params.answerSince
        ? { answerSince: params.answerSince.toISOString() }
        : {}),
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
  for (const inbox of inboxes)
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
