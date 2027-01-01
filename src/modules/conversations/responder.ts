import { Prisma } from "@/../generated/prisma/client";
import type { ScopedDb } from "@/lib/tenancy";

// WHICH AGENT AND WHICH BOT ANSWER A CONVERSATION (docs/chatwoot.md, "Who answers a conversation").
// That is the agent the conversation was handed to, while the handover is open (./handover.ts), and
// otherwise the agent bound to its inbox. Every place that asks it about a conversation, a message, a
// delivery or a turn asks here; the lint rule `one-conversation-responder` refuses another reader of the
// inbox's agent. A question about the inbox itself (binding, provisioning, the channels screen) reads the
// inbox, with its reason at the line.

// The conversation the question is about: our row, or Chatwoot's number, null on a payload that names
// none. Without `instanceId` the account is the stored inbox's.
type MirroredRef = {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number | null;
};
export type ConversationRef =
  { id: bigint } | MirroredRef | Omit<MirroredRef, "instanceId">;

// WHICH INBOX the caller goes by, and the two can differ while a transfer has reached one and not the
// other: `payload` is the Chatwoot inbox number the event or a live read names, `stored` is the inbox
// on the mirrored conversation, by its row id or, as "mirrored", looked up from the conversation. `read`
// is an inbox the caller has already read, so only the handover is asked for.
export type ResponderAt =
  | { conversation: MirroredRef; payload: number }
  | { conversation: ConversationRef; stored: bigint }
  | { conversation: MirroredRef; stored: "mirrored" }
  | { conversation: ConversationRef; read: InboxAnswer };

interface InboxAnswer {
  id: bigint;
  agentId: bigint | null;
}

export interface ResponderBot {
  chatwootAgentBotId: number;
  // As stored, encrypted.
  accessToken: string;
}

// The conversation's last handover: `open`, and then its agent is the one that answers, or ended. Null
// for a conversation that never had one.
export interface LastHandover {
  id: bigint;
  open: boolean;
}

// `inbox` is what the caller asked for of the inbox read. Null when there is no such inbox, which an
// inbox with no agent is not. `inboxAgentId` is the agent bound to it, the one that answers unless
// `handover` is open.
export type Responder<Inbox> =
  | {
      agentId: bigint;
      inboxAgentId: bigint | null;
      handover: LastHandover | null;
      inbox: Inbox;
      bot: ResponderBot | null;
    }
  | {
      agentId: null;
      inboxAgentId: null;
      handover: LastHandover | null;
      inbox: Inbox | null;
      bot: null;
    };

// What a read of the conversation brings of its handover: one more query, by its primary key.
export const HANDOVER_SELECT = {
  select: { id: true, inboxId: true, toAgentId: true, endedAt: true },
} as const;
export type HandoverRow = Prisma.ConversationHandoverGetPayload<
  typeof HANDOVER_SELECT
>;

type InboxFields = Omit<Prisma.InboxSelect, "agentId">;
type InboxRow<S extends InboxFields> = Prisma.InboxGetPayload<{ select: S }>;

export async function responderOf<S extends InboxFields = { id: true }>(
  db: ScopedDb,
  at: ResponderAt,
  // `botOn`: the account whose bot is asked for too, one more query. Left out, `bot` is null.
  want: { inbox?: S; botOn?: bigint } = {},
): Promise<Responder<InboxRow<S>>> {
  const select = { ...(want.inbox ?? { id: true }), id: true, agentId: true };
  const inbox =
    "read" in at
      ? at.read
      : ((await readInbox(db, at, select)) as InboxAnswer | null);
  const handover = inbox && (await readHandover(db, at.conversation, inbox.id));
  const answer = answeredBetween(
    inbox,
    // The caller goes by an inbox the conversation is leaving or entering: the handover is not of it.
    handover && handover.inboxId !== inbox?.id
      ? { ...handover, endedAt: handover.endedAt ?? new Date(0) }
      : handover,
  ) as unknown as Responder<InboxRow<S>>;
  // Read above for the comparison, and not asked for.
  if (answer.inbox && want.inbox && !want.inbox.id)
    delete (answer.inbox as { id?: bigint }).id;
  if (answer.agentId === null || want.botOn === undefined) return answer;
  return {
    ...answer,
    bot: await responderBot(db, want.botOn, answer.agentId),
  };
}

function readInbox(
  db: ScopedDb,
  at: Exclude<ResponderAt, { read: InboxAnswer }>,
  select: Prisma.InboxSelect,
): Promise<unknown> {
  if ("payload" in at) {
    const { tenantId, instanceId } = at.conversation;
    return db.inbox.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootInboxId: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: at.payload,
        },
      },
      select,
    });
  }
  if (at.stored !== "mirrored")
    return db.inbox.findUnique({ where: { id: at.stored }, select });
  const { tenantId, instanceId, conversationId } =
    at.conversation as MirroredRef;
  if (conversationId === null) return Promise.resolve(null);
  return db.inbox.findFirst({
    where: {
      tenantId,
      conversations: {
        some: {
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
    },
    select,
  });
}

// One query, found or not, asked from the handover's side: from the conversation's, Prisma asks for the
// conversation and then for the handover, also where there is none.
async function readHandover(
  db: ScopedDb,
  ref: ConversationRef,
  inboxId: bigint,
): Promise<HandoverRow | null> {
  let conversation: Prisma.ConversationWhereInput;
  if ("id" in ref) conversation = { id: ref.id };
  else {
    if (ref.conversationId === null) return null;
    conversation = {
      tenantId: ref.tenantId,
      chatwootConversationId: ref.conversationId,
      // The number repeats between accounts.
      ...("instanceId" in ref
        ? { chatwootInstanceId: ref.instanceId }
        : { instance: { inboxes: { some: { id: inboxId } } } }),
    };
  }
  return db.conversationHandover.findFirst({
    where: { lastOf: { some: conversation } },
    ...HANDOVER_SELECT,
  });
}

// The same question for a caller that reads the conversation itself: spread into the conversation's
// `select`, so the inbox comes in that read, and answered by `loadedResponder` on the row.
export function responderSelect<S extends InboxFields>(inbox: S) {
  return {
    inbox: { select: { ...inbox, agentId: true as const } },
    handover: HANDOVER_SELECT,
  };
}

export function loadedResponder<I extends { agentId: bigint | null }>(
  conversation:
    | { inbox: I | null; handover: HandoverRow | null }
    | null
    | undefined,
): Responder<Omit<I, "agentId">> {
  return answeredBetween(
    conversation?.inbox ?? null,
    conversation?.handover ?? null,
  );
}

function answeredBetween<I extends { agentId: bigint | null }>(
  row: I | null,
  last: HandoverRow | null,
): Responder<Omit<I, "agentId">> {
  const to = last?.endedAt === null ? last.toAgentId : null;
  const handover = last && { id: last.id, open: to !== null };
  const nobody = { agentId: null, inboxAgentId: null, bot: null, handover };
  if (row === null) return { ...nobody, inbox: null };
  const { agentId: inboxAgentId, ...inbox } = row;
  const agentId = to ?? inboxAgentId;
  return agentId === null
    ? { ...nobody, inbox }
    : { agentId, inboxAgentId, handover, inbox, bot: null };
}

// The bot half on its own, for a caller that needs it at a later moment than the agent, or only on one
// branch: the bot the answering agent has on the conversation's account.
export async function responderBot(
  db: ScopedDb,
  instanceId: bigint,
  agentId: bigint,
): Promise<ResponderBot | null> {
  return db.chatwootAgentBot.findFirst({
    where: { chatwootInstanceId: instanceId, agentId },
    select: { chatwootAgentBotId: true, accessToken: true },
  });
}

// The bot ids of several agents of an account in one read: the one that answers a conversation and the
// watchers beside it, or, with no list, every agent's.
export async function responderBotIds(
  db: ScopedDb,
  instanceId: bigint,
  agentIds?: bigint[],
): Promise<Map<bigint, number>> {
  const bots = await db.chatwootAgentBot.findMany({
    where: {
      chatwootInstanceId: instanceId,
      ...(agentIds ? { agentId: { in: agentIds } } : {}),
    },
    select: { agentId: true, chatwootAgentBotId: true },
  });
  return new Map(bots.map((b) => [b.agentId, b.chatwootAgentBotId]));
}

// The question the other way round, as a filter: the conversations this agent answers.
export function answeredBy(agentId: bigint): Prisma.ConversationWhereInput {
  return {
    OR: [handedTo(agentId), { inbox: { agentId }, NOT: HANDED_OVER }],
  };
}

// The conversations with a handover open: to anyone, or to this agent.
export const HANDED_OVER = {
  handover: { is: { endedAt: null, toAgentId: { not: null } } },
} satisfies Prisma.ConversationWhereInput;

// The same of a handover already read: it is open, and not to this agent.
export function handedToAnother(
  last: HandoverRow | null | undefined,
  agentId: bigint,
): boolean {
  const to = last?.endedAt === null ? last.toAgentId : null;
  return to !== null && to !== agentId;
}

export function handedTo(agentId: bigint) {
  return {
    handover: { is: { endedAt: null, toAgentId: agentId } },
  } satisfies Prisma.ConversationWhereInput;
}

// The same question inside a sweep over conversations `c`: joins `i`, the conversation's inbox, and `a`,
// the agent that answers it. A conversation nobody answers drops out.
export const RESPONDER_JOIN_SQL =
  Prisma.raw(`JOIN inboxes i ON i.id = c.inbox_id
      LEFT JOIN conversation_handovers ho ON ho.id = c.handover_id AND ho.ended_at IS NULL
      JOIN agents a ON a.id = COALESCE(ho.to_agent_id, i.agent_id)`);
