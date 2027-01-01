import type { Prisma } from "@/../generated/prisma/client";
import { withEntityLock } from "@/lib/locks";
import type { ScopedDb } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import type { OurBots } from "@/modules/chatwoot/our-bots";
import {
  HANDED_OVER,
  handedTo,
  loadedResponder,
  responderBot,
  responderSelect,
} from "@/modules/conversations/responder";
import { armDebounceOn, owedArmConfig } from "@/modules/debounce/service";
import { upsertJobRow } from "@/modules/scheduler/service";
import { owe } from "./handover";
import { handedOverHere } from "./turn-scope";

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

// Whose bots are ours on a conversation: the answering agent's, or, once it was handed over, every one of
// ours, which costs a read only then.
export async function botsOn(
  db: ScopedDb,
  chatwootInstanceId: bigint,
  at: { botId: number | null; handover: object | null },
): Promise<OurBots> {
  return at.handover === null
    ? at.botId
    : [...(await ourBotIds(db, chatwootInstanceId))];
}

// The agent bound to an inbox, or answering a conversation, as far as holding a conversation goes: the
// caller says which agent (`responderOf` for a conversation).
export interface InboxResponder {
  agentId: bigint;
  enabled: boolean;
  mode: string;
  // Null while the agent was never provisioned on this account.
  botId: number | null;
}

export async function inboxResponder(
  db: ScopedDb,
  bound: { agentId: bigint | null; chatwootInstanceId: bigint },
): Promise<InboxResponder | null> {
  const { agentId } = bound;
  if (agentId === null) return null;
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { enabled: true, mode: true },
  });
  if (!agent) return null;
  const bot = await responderBot(db, bound.chatwootInstanceId, agentId);
  return {
    agentId,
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

// What the pass over an inbox moves: the rule above as a query, over the responder the inbox
// has or is about to have. The pass and every number shown before a change read this one.
//
// A conversation handed to another agent is that one's, wherever its bot is, and the pass leaves it: what
// stops that agent, or changes the one of the inbox, has ended the handover by the time the pass runs.
// Counted BEFORE the change, those are named by `leaving`: the ones handed to the agent that stops, or
// all of them when the inbox changes agents.
export function heldMoves(
  inboxId: bigint,
  bots: Set<number>,
  responder: InboxResponder | null,
  // `threadsOwedByOthers`: a message the closed schedule silenced reads as handled, but what it was
  // promised stands down with the agent that promised it, so it is waiting for the team.
  owed: string[],
  leaving?: { agentId: bigint } | "all",
): Prisma.ConversationWhereInput {
  // The agent that answers keeps its own, and answers a conversation nobody holds.
  const moves: Prisma.ConversationWhereInput[] = responder?.enabled
    ? [
        { assigneeType: "AgentBot", assigneeId: { not: responder.botId } },
        { threadId: { in: owed } },
      ]
    : [{}];
  return {
    ...heldWhere([inboxId], bots),
    AND: {
      OR: [
        ...moves.map((m) => ({ ...m, NOT: HANDED_OVER })),
        ...(leaving === undefined ? [] : [takenBack(leaving)]),
      ],
    },
  };
}

// The conversations handed to another agent that a change takes away from it.
export function takenBack(
  leaving: { agentId: bigint } | "all",
): Prisma.ConversationWhereInput {
  return leaving === "all" ? HANDED_OVER : handedTo(leaving.agentId);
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

// biome-ignore lint/plugin/one-conversation-responder: the inboxes an agent is bound to, or was.
const HELD_INBOX = { id: true, agentId: true, chatwootInstanceId: true };

// Every inbox where this agent holds something: the ones it answers, and the ones of others (`former`)
// where its bot still has conversations from before, or where one was handed to it. The handover may have
// just ended with the change that asks. Not on a disconnected account, where the pass writes nothing.
export async function inboxesHeldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<{ bound: HeldInbox[]; former: HeldInbox[] }> {
  // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is bound to.
  const bound = await db.inbox.findMany({
    where: { agentId, instance: { disconnectedAt: null } },
    select: HELD_INBOX,
  });
  // biome-ignore lint/plugin/one-conversation-responder: every bot the agent has, over the accounts it is on.
  const bots = await db.chatwootAgentBot.findMany({
    where: { agentId, instance: { disconnectedAt: null } },
    select: { chatwootInstanceId: true, chatwootAgentBotId: true },
  });
  const former: HeldInbox[] = [];
  for (const b of bots)
    former.push(
      // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is not bound to any more.
      ...(await db.inbox.findMany({
        where: {
          chatwootInstanceId: b.chatwootInstanceId,
          OR: [{ agentId: null }, { agentId: { not: agentId } }],
          conversations: {
            some: {
              status: "pending",
              OR: [
                {
                  assigneeType: "AgentBot",
                  assigneeId: b.chatwootAgentBotId,
                },
                { handover: { is: { toAgentId: agentId } } },
              ],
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

// Whether the team is still owed this conversation, after a turn that had acted. Whoever gets here before
// the pass must not have the message answered again.
export async function owesOpening(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<boolean> {
  const conv = await db.conversation.findUnique({
    where: { id: conversationDbId },
    select: { cutAfterAction: true },
  });
  return conv?.cutAfterAction === true;
}

// The private note of a turn stopped after a tool had already written outside, or told the customer to wait.
export const CUT_TURN_NOTE =
  "🔁 O agente desta caixa foi trocado, ligado, desligado ou excluído há pouco, e o atendimento desta conversa parou no meio, depois de uma ação executada ou de um aviso ao cliente. A resposta não foi enviada. Confira o que foi feito antes de responder.";

// The private note of a conversation the inbox's agent did not answer in time after a change.
export const OVERDUE_NOTE =
  "⏰ O agente desta caixa foi trocado, ligado ou desligado há pouco, e a última mensagem do cliente ficou mais de dez minutos sem resposta. A conversa foi aberta para a equipe responder.";

// The private note of a conversation handed to an agent that does not serve its contact.
export const NOT_SERVED_NOTE =
  "🔒 Esta conversa foi passada a um agente cuja autorização de contato não confirmou este contato, e ele não respondeu. A conversa foi aberta para a equipe responder.";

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
    // No change stopped it: having acted, it failed or ended with nothing said.
    failed?: boolean;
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
      threadId: true,
      lastInboundMessageId: true,
      ...responderSelect({ id: true }),
    },
  });
  if (!conv?.inbox) return null;
  // The turn itself handed it over: the next agent has its messages, and whatever it did before is no
  // reason to call the team.
  if (handedOverHere(conv.id) !== null) return "owed";
  if (conv.assigneeType !== null && conv.assigneeType !== "AgentBot")
    return null;
  const responder = loadedResponder(conv);
  const changed = responder.agentId !== params.agentId;
  let sameSpan = false;
  if (!changed) {
    const agent = await db.agent.findUnique({
      where: { id: params.agentId },
      select: { enabled: true, mode: true },
    });
    // Watching now, the message is its ingestion's.
    if (!agent || isMonitoring(agent.mode)) return null;
    if (agent.enabled && !params.silenced) {
      // A pass over the inbox would ask it again, and the tool could write outside a second time.
      if (!params.failed || conv.status !== "pending") return null;
      // The pass over the inbox leaves it alone, so this turn ends as any other that fails.
      if (responder.handover?.open) return null;
      if (!(await passIsOpen(db, conv.inbox.id))) return null;
      sameSpan = true;
    }
  }
  if (conv.status === "open" && params.acted) return "opened";
  if (conv.status !== "pending") return null;
  if (
    conv.assigneeId !== null &&
    !(await ourBotIds(db, params.instanceId)).has(conv.assigneeId)
  )
    return null;
  // Handed over while this turn waited, before its model: the pass leaves these alone. The other agent owes the
  // message, unless it closed it already, so its schedule and its mode are asked of it, as nothing else did.
  if (
    changed &&
    !params.acted &&
    responder.handover?.open &&
    responder.agentId !== null &&
    conv.lastInboundMessageId !== null
  ) {
    await db.$queryRaw`SELECT id FROM conversations WHERE id = ${conv.id} FOR UPDATE`;
    await owe(db, {
      tenantId: params.tenantId,
      conversationDbId: conv.id,
      handoverId: responder.handover.id,
      messageIds: [conv.lastInboundMessageId],
      reopens: "none",
    });
    const to = await db.agent.findUnique({
      where: { id: responder.agentId },
      select: { settings: true },
    });
    const bot = await responderBot(db, params.instanceId, responder.agentId);
    await armDebounceOn(db, {
      tenantId: params.tenantId,
      threadId: conv.threadId,
      agentBotId: bot?.chatwootAgentBotId ?? null,
      cfg: owedArmConfig(to?.settings),
      lastMessageId: conv.lastInboundMessageId,
    });
    return "owed";
  }
  if (params.acted)
    await db.conversation.update({
      where: { id: conv.id },
      data: { cutAfterAction: true },
    });
  await armHeldConversations(db, {
    tenantId: params.tenantId,
    inboxId: conv.inbox.id,
    sameSpan,
  });
  // Its own agent's turn keeps the outcome it had: the pass opens the conversation, or has the message
  // answered if the agent is on again by then.
  return changed ? "owed" : null;
}

// What the pass over an inbox carries (./held-job.ts).
export type PassPayload = {
  inboxId: string;
  // The first and the last change it covers: the messages between them are the ones it looks at.
  answerSince?: string;
  answerUntil?: string;
  // Armed only by an agent switched on: what was waiting since long before is left as it was.
  recentOnly?: true;
  phase?: "look";
  cursor?: string;
  // In this round, what could not be asked or written, and what still has a customer waiting.
  failed?: number;
  waiting?: number;
  // The earliest moment one of those is due, so the next round does not come after it.
  nextLook?: number;
  rounds?: number;
  // Nothing left but the last look, ten minutes after the last change.
  settled?: true;
  // Since when Chatwoot has not let it finish, and whether the operator was told of this outage.
  failingSince?: string;
  alerted?: true;
};

async function passIsOpen(db: ScopedDb, inboxId: bigint): Promise<boolean> {
  const open = await db.schedulerJob.count({
    where: {
      kind: "HELD_CONVERSATIONS",
      dedupeKey: heldConversationsKey(inboxId),
      status: { in: ["PENDING", "CLAIMED"] },
    },
  });
  return open > 0;
}

// Arms the pass over one inbox, inside the caller's transaction, so a change that commits always has
// its pass and one that rolls back has none. One pass per inbox: a newer change moves the end of the
// one that has not finished, and its last look with it, and never its start.
export async function armHeldConversations(
  db: ScopedDb,
  params: {
    tenantId: bigint;
    inboxId: bigint;
    recentOnly?: boolean;
    // Only runs the open pass now: no change to cover, so its end stays where it was.
    sameSpan?: boolean;
  },
): Promise<void> {
  const dedupeKey = heldConversationsKey(params.inboxId);
  // Two arms at once, with no open row to lock below, would each write a payload without the other's.
  await withEntityLock(db, dedupeKey, async () => {});
  const [open] = await db.$queryRaw<Array<{ payload: PassPayload }>>`
    SELECT payload
      FROM scheduler_jobs
     WHERE tenant_id = ${params.tenantId}
       AND kind = 'HELD_CONVERSATIONS'
       AND dedupe_key = ${dedupeKey}
       AND status IN ('PENDING', 'CLAIMED')
       FOR UPDATE`;
  const was = open?.payload;
  const now = new Date().toISOString();
  await upsertJobRow(db, {
    tenantId: params.tenantId,
    kind: "HELD_CONVERSATIONS",
    dedupeKey,
    rearm: "new-work",
    runAt: new Date(),
    payload: {
      inboxId: String(params.inboxId),
      answerSince: was?.answerSince ?? now,
      answerUntil: (params.sameSpan && was?.answerUntil) || now,
      ...((params.recentOnly || params.sameSpan) && (!was || was.recentOnly)
        ? { recentOnly: true }
        : {}),
      ...(was?.failingSince ? { failingSince: was.failingSince } : {}),
      ...(was?.alerted ? { alerted: true } : {}),
    },
  });
}

// Switched on: a message that arrived while it was off may have been let go by a delivery or a flush
// that still saw it off.
export async function armSwitchedOn(
  db: ScopedDb,
  params: { tenantId: bigint; agentId: bigint },
): Promise<void> {
  const { bound } = await inboxesHeldByAgent(db, params.agentId);
  await armInboxes(db, params.tenantId, bound, { recentOnly: true });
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
  how: { recentOnly?: boolean } = {},
): Promise<void> {
  // In one order, since each of these rows is locked until the caller commits.
  for (const { id } of inboxes.toSorted((a, b) => (a.id < b.id ? -1 : 1)))
    await armHeldConversations(db, { tenantId, inboxId: id, ...how });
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
  // biome-ignore lint/plugin/one-conversation-responder: every bot of the agent being deleted.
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
