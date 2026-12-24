import type { Prisma } from "@/../generated/prisma/client";
import { withEntityLock } from "@/lib/locks";
import type { ScopedDb } from "@/lib/tenancy";
import { isMonitoring, normalizeAgentMode } from "@/modules/agents/mode";
import { upsertJobRow } from "@/modules/scheduler/service";

// The conversations an inbox's bot is holding for an agent that will not answer them.
//
// THE RULE: an agent that cannot answer does not hold a conversation. Chatwoot keeps it `pending` on the
// bot that had it whatever happens to the agent behind that bot, and `pending` tells nobody on the team.
// Where it goes is decided by the inbox as it stands when each one is moved, never by what the change
// asked for, so two changes in a row, or a restart halfway, converge (docs/chatwoot.md).

// Which bots are ours on this Chatwoot account, the ones of agents deleted since and the ones made
// again after being deleted there included: Chatwoot, or our copy, goes on naming those, and only this instance ever answered for them. Anything else is another vendor's.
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

// How far before a change of agent a customer's message still counts as caught by it: the new agent
// answers it. An older one is for people to look at.
export const ANSWER_LOOKBACK_MS = 10 * 60_000;

// A customer's last message, from before `before`, that nothing answered or decided about. The pass and
// the numbers shown before a change both read this one.
export function unansweredSince(
  db: ScopedDb,
  before: Date,
): Prisma.ConversationWhereInput {
  return {
    lastInboundMessageId: { not: null },
    lastInboundAt: { lt: before },
    OR: [
      { lastHandledMessageId: null },
      {
        lastInboundMessageId: {
          gt: db.conversation.fields.lastHandledMessageId,
        },
      },
    ],
  };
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

export function heldConversationsKey(inboxId: bigint): string {
  return `held-conversations:${inboxId}`;
}

// The turns the change stopped before their reply, by conversation row: "answer", and the inbox's agent
// answers the message; "open", because a tool that writes outside had already run and running the turn
// again could repeat it, so the team decides. "missed" is no turn: a message only the previous agent's
// route received, which the inbox's agent answers unless something already decided about it.
export type CutTurns = Record<string, "missed" | "answer" | "open">;
const CUT_RANK = { missed: 0, answer: 1, open: 2 };

// Whether a pass still owes this conversation its opening, after a turn that had acted. Whoever gets
// here before that pass must not have the message answered again.
export async function owesOpening(
  db: ScopedDb,
  inboxId: bigint,
  conversationDbId: bigint,
): Promise<boolean> {
  const job = await db.schedulerJob.findFirst({
    where: {
      kind: "HELD_CONVERSATIONS",
      dedupeKey: heldConversationsKey(inboxId),
      status: { in: ["PENDING", "CLAIMED"] },
    },
    select: { payload: true },
  });
  const cut = (job?.payload as { cut?: CutTurns } | undefined)?.cut;
  return cut?.[String(conversationDbId)] === "open";
}

// Takes one entry off the pass once it is settled, on the row itself: a run that fails keeps no payload
// of its own, and an arm during the run copies what is stored. False, and the entry stays, when a newer
// message than the one settled (`messageId`) is already there: its own turn may have been cut since.
export async function settleCutTurn(
  db: ScopedDb,
  p: {
    tenantId: bigint;
    inboxId: bigint;
    conversationDbId: bigint;
    was: CutTurns[string];
    messageId?: number | null;
  },
): Promise<boolean> {
  if (p.messageId !== undefined) {
    const conv = await db.conversation.findUnique({
      where: { id: p.conversationDbId },
      select: { lastInboundMessageId: true },
    });
    if (conv && conv.lastInboundMessageId !== p.messageId) return false;
  }
  const id = String(p.conversationDbId);
  await db.$executeRaw`
    UPDATE scheduler_jobs
       SET payload = payload #- ARRAY['cut', ${id}]::text[], updated_at = now()
     WHERE tenant_id = ${p.tenantId}
       AND kind = 'HELD_CONVERSATIONS'
       AND dedupe_key = ${heldConversationsKey(p.inboxId)}
       AND status IN ('PENDING', 'CLAIMED')
       AND payload->'cut'->>${id} = ${p.was}`;
  return true;
}

// The conversations a pass opened for the team, with the message each was opened on, by conversation row.
// Given back while the pass still runs for another one, it is the agent's, and is not opened again.
export type OpenedTurns = Record<string, number>;

// On the row itself, as `settleCutTurn` does and for the same reason.
export async function noteOpened(
  db: ScopedDb,
  p: {
    tenantId: bigint;
    inboxId: bigint;
    conversationDbId: bigint;
    messageId: number;
  },
): Promise<void> {
  await db.$executeRaw`
    UPDATE scheduler_jobs
       SET payload = jsonb_set(payload, '{opened}', COALESCE(payload->'opened', '{}'::jsonb)
                       || jsonb_build_object(${String(p.conversationDbId)}::text, ${p.messageId}::int)),
           updated_at = now()
     WHERE tenant_id = ${p.tenantId}
       AND kind = 'HELD_CONVERSATIONS'
       AND dedupe_key = ${heldConversationsKey(p.inboxId)}
       AND status IN ('PENDING', 'CLAIMED')`;
}

export async function openedByPass(
  db: ScopedDb,
  inboxId: bigint,
): Promise<OpenedTurns> {
  const job = await db.schedulerJob.findFirst({
    where: {
      kind: "HELD_CONVERSATIONS",
      dedupeKey: heldConversationsKey(inboxId),
      status: { in: ["PENDING", "CLAIMED"] },
    },
    select: { payload: true },
  });
  return (job?.payload as { opened?: OpenedTurns } | undefined)?.opened ?? {};
}

// The private note of a turn stopped after a tool had already written outside.
export const CUT_TURN_NOTE =
  "🔁 O agente que atendia esta conversa foi trocado ou desligado no meio do atendimento. Ele já tinha executado uma ação, e a resposta não foi enviada ao cliente. Confira o que foi feito antes de responder.";

// The private note of a conversation the inbox's agent did not answer in time after a change.
export const OVERDUE_NOTE =
  "⏰ O agente desta caixa mudou e a última mensagem do cliente ficou mais de dez minutos sem resposta. A conversa foi aberta para a equipe responder.";

// Asked by a turn (or a gate before one) that stood down because the conversation is no longer its
// agent's, or its agent was silenced. "owed": the inbox changed agents, and the message is now owed by
// the pass armed here, so the caller must not mark it as handled. "opened": the team already has it, and
// the turn had acted, so the caller leaves `CUT_TURN_NOTE`. Null: nothing more for the caller to do.
export async function passCutTurnOn(
  db: ScopedDb,
  params: {
    tenantId: bigint;
    instanceId: bigint;
    conversationId: number;
    // The agent the turn ran as.
    agentId: bigint;
    acted: boolean;
    // The turn stopped because its own agent was off or watching, which it may no longer be.
    silenced: boolean;
  },
): Promise<"owed" | "opened" | null> {
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: params.tenantId,
        chatwootInstanceId: params.instanceId,
        chatwootConversationId: params.conversationId,
      },
    },
    select: {
      id: true,
      status: true,
      assigneeType: true,
      assigneeId: true,
      inbox: { select: { id: true, agentId: true } },
    },
  });
  if (!conv?.inbox) return null;
  if (conv.assigneeType !== null && conv.assigneeType !== "AgentBot")
    return null;
  const changed = conv.inbox.agentId !== params.agentId;
  if (!changed) {
    const agent = await db.agent.findUnique({
      where: { id: params.agentId },
      select: { enabled: true, mode: true },
    });
    if (!agent || (agent.enabled && !params.silenced)) return null;
    // Watching now, the message is its ingestion's.
    if (isMonitoring(agent.mode)) return null;
  }
  if (conv.status === "open" && params.acted) return "opened";
  if (conv.status !== "pending") return null;
  if (
    conv.assigneeId !== null &&
    !(await ourBotIds(db, params.instanceId)).has(conv.assigneeId)
  )
    return null;
  await armHeldConversations(db, {
    tenantId: params.tenantId,
    inboxId: conv.inbox.id,
    answerSince: new Date(),
    cut: { [String(conv.id)]: params.acted ? "open" : "answer" },
  });
  // Its own agent's turn keeps the outcome it had: the pass opens the conversation, or has the message
  // answered if the agent is on again by then.
  return changed ? "owed" : null;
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
    cut?: CutTurns;
  },
): Promise<void> {
  const dedupeKey = heldConversationsKey(params.inboxId);
  // Two arms at once, with no open row to lock below, would each write a payload without the other's.
  await withEntityLock(db, dedupeKey, async () => {});
  const [open] = await db.$queryRaw<
    Array<{
      since: string | null;
      until: string | null;
      cut: CutTurns | null;
    }>
  >`
    SELECT payload->>'answerSince' AS since, payload->>'answerUntil' AS until,
           payload->'cut' AS cut
      FROM scheduler_jobs
     WHERE tenant_id = ${params.tenantId}
       AND kind = 'HELD_CONVERSATIONS'
       AND dedupe_key = ${dedupeKey}
       AND status IN ('PENDING', 'CLAIMED')
       FOR UPDATE`;
  const now = params.answerSince?.toISOString() ?? null;
  const since = open?.since ?? now;
  const until = now ?? open?.until ?? since;
  const cut = { ...open?.cut };
  // A turn that acted stays one that acted, whatever cuts the same conversation again.
  for (const [id, what] of Object.entries(params.cut ?? {})) {
    const was = cut[id];
    if (!was || CUT_RANK[was] < CUT_RANK[what]) cut[id] = what;
  }
  await upsertJobRow(db, {
    tenantId: params.tenantId,
    kind: "HELD_CONVERSATIONS",
    dedupeKey,
    rearm: "new-work",
    runAt: new Date(),
    payload: {
      inboxId: String(params.inboxId),
      ...(since ? { answerSince: since, answerUntil: until } : {}),
      ...(Object.keys(cut).length > 0 ? { cut } : {}),
    },
  });
}

export async function armHeldByAgent(
  db: ScopedDb,
  params: { tenantId: bigint; agentId: bigint },
): Promise<void> {
  const { bound, former } = await inboxesHeldByAgent(db, params.agentId);
  await armInboxes(db, params.tenantId, bound, former);
}

async function armInboxes(
  db: ScopedDb,
  tenantId: bigint,
  bound: HeldInbox[],
  former: HeldInbox[],
): Promise<void> {
  // Another agent answers a former one now, so this is a change of agent for what is still held there.
  const answerSince = new Date();
  const all = [
    ...bound.map((inbox) => ({ inboxId: inbox.id })),
    ...former.map((inbox) => ({ inboxId: inbox.id, answerSince })),
  ];
  // In one order, since each of these rows is locked until the caller commits.
  const ordered = all.toSorted((a, b) => (a.inboxId < b.inboxId ? -1 : 1));
  for (const one of ordered)
    await armHeldConversations(db, { tenantId, ...one });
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
