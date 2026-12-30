import { Prisma } from "@/../generated/prisma/client";
import type { ScopedDb } from "@/lib/tenancy";

// WHICH AGENT AND WHICH BOT ANSWER A CONVERSATION (docs/chatwoot.md, "Who answers a conversation").
// Today that is the agent bound to its inbox and that agent's bot on the account. Every place that
// asks it about a conversation, a message, a delivery or a turn asks here; the lint rule
// `one-conversation-responder` refuses another reader of the inbox's agent. A question about the inbox
// itself (binding, provisioning, the channels screen) reads the inbox, with its reason at the line.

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
// on the mirrored conversation, by its row id or, as "mirrored", looked up from the conversation.
export type ResponderAt =
  | { conversation: MirroredRef; payload: number }
  | { conversation: ConversationRef; stored: bigint }
  | { conversation: MirroredRef; stored: "mirrored" };

export interface ResponderBot {
  chatwootAgentBotId: number;
  // As stored, encrypted.
  accessToken: string;
}

// `inbox` is what the caller asked for of the inbox read. Null when there is no such inbox, which an
// inbox with no agent is not.
export type Responder<Inbox> =
  | { agentId: bigint; inbox: Inbox; bot: ResponderBot | null }
  | { agentId: null; inbox: Inbox | null; bot: null };

type InboxFields = Omit<Prisma.InboxSelect, "agentId">;
type InboxRow<S extends InboxFields> = Prisma.InboxGetPayload<{ select: S }>;

export async function responderOf<S extends InboxFields = { id: true }>(
  db: ScopedDb,
  at: ResponderAt,
  // `botOn`: the account whose bot is asked for too, one more query. Left out, `bot` is null.
  want: { inbox?: S; botOn?: bigint } = {},
): Promise<Responder<InboxRow<S>>> {
  const select = { ...(want.inbox ?? { id: true }), agentId: true };
  const row = await readInbox(db, at, select);
  const answer = loadedResponder({
    inbox: row as { agentId: bigint | null } | null,
  }) as unknown as Responder<InboxRow<S>>;
  if (answer.agentId === null || want.botOn === undefined) return answer;
  return {
    ...answer,
    bot: await responderBot(db, want.botOn, answer.agentId),
  };
}

function readInbox(
  db: ScopedDb,
  at: ResponderAt,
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

// The same question for a caller that reads the conversation itself: spread into the conversation's
// `select`, so the inbox comes in that read, and answered by `loadedResponder` on the row.
export function responderSelect<S extends InboxFields>(inbox: S) {
  return { inbox: { select: { ...inbox, agentId: true as const } } };
}

export function loadedResponder<I extends { agentId: bigint | null }>(
  conversation: { inbox: I | null } | null | undefined,
): Responder<Omit<I, "agentId">> {
  const row = conversation?.inbox ?? null;
  if (row === null) return { agentId: null, inbox: null, bot: null };
  const { agentId, ...inbox } = row;
  return agentId === null
    ? { agentId, inbox, bot: null }
    : { agentId, inbox, bot: null };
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
  return { inbox: { agentId } };
}

// The same question inside a sweep over conversations `c`: joins `i`, the conversation's inbox, and `a`,
// the agent that answers it. A conversation nobody answers drops out.
export const RESPONDER_JOIN_SQL =
  Prisma.raw(`JOIN inboxes i ON i.id = c.inbox_id
      JOIN agents a ON a.id = i.agent_id`);
