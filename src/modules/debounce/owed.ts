import type { Prisma } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { claimingProcessId, LEASE_TTL_MS } from "@/lib/process-lease";
import type { ScopedDb } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { claimOfReply } from "@/modules/chatwoot/constants";
import { RESPONDER_JOIN_SQL } from "@/modules/conversations/responder";
import { findMessageBack } from "@/modules/split/service";

// THE MESSAGES A HANDOVER LEFT BEHIND (docs/debounce.md, "A message owed after a handover"). The turn that
// handed the conversation over had read them, so for everybody they are closed: the handover writes their
// `message_reply_claims`. What opens them again, and only for the agent that answers the conversation now,
// is their row here, OWED. So nothing the previous agent does can close one or answer it, and an older
// version, which does not know these rows, reads a message already answered.

// Who is asking to close or answer: an agent, and the conversation's last handover as it stood when that
// agent took its turn. Another handover since, or another agent answering now, and it speaks for nobody.
export interface ReplyingAs {
  agentId: bigint;
  handoverId: bigint | null;
}

export function replyingAs(
  responder:
    | { agentId: bigint | null; handover: { id: bigint } | null }
    | null
    | undefined,
): ReplyingAs | null {
  if (responder == null || responder.agentId === null) return null;
  const { agentId, handover } = responder;
  return { agentId, handoverId: handover?.id ?? null };
}

// Of these messages, the ones this agent owes. `last` is the conversation's `handover_id`, which every
// caller has already read: null, which is every conversation never handed over, asks nothing.
export async function owedAmong(
  db: ScopedDb,
  p: {
    conversationDbId: bigint;
    last: bigint | null;
    as: ReplyingAs | null | undefined;
    messageIds: readonly number[];
  },
): Promise<Set<number>> {
  if (!answersNow(p) || p.messageIds.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ id: number }>>`
    SELECT m.message_id AS id
      FROM conversations c
      ${RESPONDER_JOIN_SQL}
      JOIN handover_messages m ON m.conversation_id = c.id
     WHERE c.id = ${p.conversationDbId}
       AND c.handover_id = ${p.as.handoverId}
       AND a.id = ${p.as.agentId}
       AND m.message_id = ANY(${[...p.messageIds]}::int[])
       AND m.state = 'OWED'`;
  return new Set(rows.map((r) => r.id));
}

// What a handover left in this conversation that is not over yet: by another agent than this one now,
// because something else changed who answers, such as a transfer to another inbox; being answered; or by
// this one.
export async function owedNow(
  db: ScopedDb,
  p: { conversationDbId: bigint; as: ReplyingAs },
): Promise<"another" | "claimed" | "own" | null> {
  const [row] = await db.$queryRaw<
    Array<{ owed: boolean; claimed: boolean; mine: boolean }>
  >`
    SELECT EXISTS (SELECT 1 FROM handover_messages m
                    WHERE m.conversation_id = ${p.conversationDbId} AND m.state = 'OWED') AS owed,
           EXISTS (SELECT 1 FROM handover_messages m
                    WHERE m.conversation_id = ${p.conversationDbId} AND m.state = 'CLAIMED') AS claimed,
           EXISTS (SELECT 1 FROM conversations c
                   ${RESPONDER_JOIN_SQL}
                    WHERE c.id = ${p.conversationDbId}
                      AND c.handover_id = ${p.as.handoverId}
                      AND a.id = ${p.as.agentId}) AS mine`;
  if (row?.owed && !row.mine) return "another";
  if (row?.claimed) return "claimed";
  return row?.owed ? "own" : null;
}

// Whether the conversation went on to another agent since this one took its turn, by a handover, by giving it
// back, or with a message that one owes. Closing it, or calling a person to it, is not this turn's to do any more.
// A handover that came and went since, with nothing left owed, changed nothing for it.
export async function passedOn(
  db: ScopedDb,
  p: { conversationDbId: bigint; as: ReplyingAs },
): Promise<boolean> {
  const conv = await db.conversation.findUnique({
    where: { id: p.conversationDbId },
    select: { handoverId: true },
  });
  if (conv === null || conv.handoverId === null) return false;
  if (conv.handoverId !== p.as.handoverId)
    return (
      !(await answeredBy(db, p.conversationDbId, p.as.agentId)) ||
      (await owedNow(db, p)) !== null
    );
  // Given back, the last handover is still this one.
  const last = await db.conversationHandover.findUnique({
    where: { id: conv.handoverId },
    select: { endReason: true },
  });
  if (
    last?.endReason === "RETURNED" &&
    !(await answeredBy(db, p.conversationDbId, p.as.agentId))
  )
    return true;
  return (await owedNow(db, p)) === "another";
}

async function answeredBy(
  db: ScopedDb,
  conversationDbId: bigint,
  agentId: bigint,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT c.id FROM conversations c
    ${RESPONDER_JOIN_SQL}
     WHERE c.id = ${conversationDbId} AND a.id = ${agentId}`;
  return rows.length > 0;
}

// The same for a turn that has done nothing yet: with the conversation its agent's again, it goes on.
export async function passedOnToAnother(
  db: ScopedDb,
  p: { conversationDbId: bigint; as: ReplyingAs },
): Promise<boolean> {
  return (
    (await passedOn(db, p)) &&
    !(await answeredBy(db, p.conversationDbId, p.as.agentId))
  );
}

type Asked<P> = P & { as: ReplyingAs & { handoverId: bigint } };

function answersNow<
  P extends { last: bigint | null; as: ReplyingAs | null | undefined },
>(p: P): p is Asked<P> {
  return p.last !== null && p.as?.handoverId != null;
}

// Takes these for a reply being sent, under the conversation's row lock. The process, the reply's name and
// the page as it stood are written with the claim: a process that dies here left either a message with
// that name, after that point, or nothing (`settleDeadClaims`).
export async function claimOwed(
  db: ScopedDb,
  p: {
    conversationDbId: bigint;
    messageIds: readonly number[];
    reply: string | null;
    newestSeen: number;
  },
): Promise<void> {
  await db.$executeRaw`
    UPDATE handover_messages
       SET state = 'CLAIMED', claimed_at = now() AT TIME ZONE 'UTC',
           claimed_by = ${claimingProcessId()}::uuid, claimed_reply = ${p.reply}::uuid,
           claimed_after_message_id = ${p.newestSeen}
     WHERE conversation_id = ${p.conversationDbId}
       AND message_id = ANY(${[...p.messageIds]}::int[])
       AND state = 'OWED'`;
}

// The other messages a reply to an owed one answers too, as claimed as that one: a process that dies here
// leaves them to the same decision, or they would read as answered.
export async function claimBeside(
  db: ScopedDb,
  p: {
    tenantId: bigint;
    conversationDbId: bigint;
    handoverId: bigint;
    messageIds: readonly number[];
    reply: string | null;
    newestSeen: number;
  },
): Promise<void> {
  if (p.messageIds.length === 0) return;
  await db.$executeRaw`
    INSERT INTO handover_messages
           (tenant_id, conversation_id, handover_id, message_id, state, claimed_at, claimed_by,
            claimed_reply, claimed_after_message_id)
    SELECT ${p.tenantId}, ${p.conversationDbId}, ${p.handoverId}, m, 'CLAIMED',
           now() AT TIME ZONE 'UTC', ${claimingProcessId()}::uuid, ${p.reply}::uuid, ${p.newestSeen}
      FROM unnest(${[...p.messageIds]}::int[]) AS m
        ON CONFLICT (conversation_id, message_id) DO UPDATE
           SET state = EXCLUDED.state, handover_id = EXCLUDED.handover_id,
               claimed_at = EXCLUDED.claimed_at, claimed_by = EXCLUDED.claimed_by,
               claimed_reply = EXCLUDED.claimed_reply,
               claimed_after_message_id = EXCLUDED.claimed_after_message_id`;
}

// The reply those claims were for is over, whatever became of it: like every reply, it is not sent twice.
// By its name, since the next agent can have claimed the same messages by now for its own.
export async function settleClaimed(
  db: ScopedDb,
  p: {
    conversationDbId: bigint;
    messageIds: readonly number[];
    reply: string | null;
  },
): Promise<void> {
  await db.$executeRaw`
    UPDATE handover_messages SET state = 'SETTLED'
     WHERE conversation_id = ${p.conversationDbId}
       AND claimed_reply IS NOT DISTINCT FROM ${p.reply}::uuid
       AND message_id = ANY(${[...p.messageIds]}::int[])
       AND state = 'CLAIMED'`;
}

// Who knows of an owed message that is closed with no reply to it. There is no value for nobody: such a
// message stays owed, and the run that leaves it so gives it to the team (`flushDebounceJob`).
export type OwedEnd =
  // Something else answered it, or a reply to the burst it came in did.
  | "answered"
  // Its agent read it, and chose not to answer.
  | "agent"
  // The customer was told something else, such as the notice of the month's ceiling.
  | "customer"
  // A person has the conversation, or a bot that is not ours.
  | "person"
  | "other_bot"
  // It has nothing anybody could answer.
  | "nothing_in_it";

// Closing a message owed after a handover takes saying who knows of it. Without this, nothing owed is seen,
// opened or closed.
export type ClosingOwed =
  | { as?: undefined; knows?: undefined }
  | { as: ReplyingAs | null; knows: OwedEnd };

// Nobody answers these: their claim becomes a dispensal, which is what the silence over any other message
// leaves, so a person can still ask for the answer. An open conversation closes none: one Chatwoot has open
// owes nothing already (`conversation_handover_follow_conversation`), and one opened only here may go back.
export async function dispenseOwed(
  db: ScopedDb,
  p: {
    conversationDbId: bigint;
    last: bigint | null;
    as: ReplyingAs | null | undefined;
    knows: OwedEnd;
    closes:
      | { messageIds: readonly number[] }
      | {
          afterMessageId: number | null;
          toMessageId: number;
          except: readonly number[];
        };
  },
): Promise<void> {
  if (!answersNow(p)) return;
  const conv = await db.conversation.findUnique({
    where: { id: p.conversationDbId },
    select: { status: true },
  });
  if (conv === null || conv.status === "open") return;
  const { closes } = p;
  const ids =
    "messageIds" in closes
      ? closes.messageIds
      : (
          await db.handoverMessage.findMany({
            where: {
              conversationId: p.conversationDbId,
              state: "OWED",
              messageId: {
                lte: closes.toMessageId,
                notIn: [...closes.except],
              },
            },
            select: { messageId: true },
          })
        ).map((m) => m.messageId);
  const owed = [...(await owedAmong(db, { ...p, messageIds: ids }))];
  if (owed.length === 0) return;
  await dispense(db, p.conversationDbId, owed);
  logger.info(
    "messages a handover left were closed with no reply to them (conversation %s, messages %s): %s",
    String(p.conversationDbId),
    owed.join(","),
    p.knows,
  );
}

async function dispense(
  db: ScopedDb,
  conversationDbId: bigint,
  messageIds: readonly number[],
): Promise<void> {
  await db.$executeRaw`
    WITH closed AS (
      UPDATE handover_messages SET state = 'SETTLED'
       WHERE conversation_id = ${conversationDbId}
         AND message_id = ANY(${[...messageIds]}::int[]) AND state = 'OWED'
      RETURNING message_id)
    UPDATE message_reply_claims r SET reason = 'DISPENSED'
      FROM closed
     WHERE r.conversation_id = ${conversationDbId} AND r.message_id = closed.message_id`;
}

// Somebody who is not an agent of ours answered up to this message without taking the conversation, so
// nothing below it is owed any more, whoever owed it.
export async function dispenseAnsweredUpTo(
  db: ScopedDb,
  conversationDbId: bigint,
  messageId: number,
): Promise<void> {
  const owed = await db.handoverMessage.findMany({
    where: {
      conversationId: conversationDbId,
      state: "OWED",
      messageId: { lt: messageId },
    },
    select: { messageId: true },
  });
  if (owed.length > 0)
    await dispense(
      db,
      conversationDbId,
      owed.map((m) => m.messageId),
    );
}

export interface OwedClaim {
  id: number;
  reply: string | null;
  after: number | null;
  // Its process says nothing any more. Null when it named none, which only an idle thread answers.
  processDead: boolean | null;
  // Its first send is over, whatever became of it, so what is not on the page will not appear there.
  sendOver: boolean;
}

// The first send leaves right after the claim. Past the time a request can take on either side, one that
// Chatwoot had received is on the page.
const SEND_OVER_MS = 2 * 60_000;

export async function owedClaims(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<OwedClaim[]> {
  return db.$queryRaw<OwedClaim[]>`
    SELECT m.message_id AS id, m.claimed_reply AS reply, m.claimed_after_message_id AS after,
           COALESCE(m.claimed_at < now() AT TIME ZONE 'UTC' - ${SEND_OVER_MS} * interval '1 millisecond',
                    true) AS "sendOver",
           CASE WHEN m.claimed_by IS NOT NULL
                THEN NOT EXISTS (SELECT 1 FROM process_leases l
                                  WHERE l.id = m.claimed_by
                                    AND l.heartbeat_at > now() - ${LEASE_TTL_MS} * interval '1 millisecond')
           END AS "processDead"
      FROM handover_messages m
     WHERE m.conversation_id = ${conversationDbId} AND m.state = 'CLAIMED'`;
}

// What a process that died in the middle of a reply left claimed, decided on the page: a message with that
// reply's name is the reply, and without one the message is owed again. Throws when the page cannot tell:
// it could not be read back to the claim, or holds a message of a bot with no name, which a Chatwoot that
// drops the name would show for the reply. The run is then tried again, and past its tries the
// conversation goes to the team, since answering could answer twice and leaving it would answer never. Says
// whether any is owed again.
export async function settleDeadClaims(p: {
  client: ChatwootClient;
  conversationId: number;
  conversationDbId: bigint;
  dead: readonly OwedClaim[];
  write: (fn: (db: ScopedDb) => Promise<void>) => Promise<void>;
}): Promise<boolean> {
  let owedAgain = false;
  const replies = Map.groupBy(p.dead, (c) => c.reply);
  for (const [reply, claims] of replies) {
    const after = Math.min(...claims.map((c) => c.after ?? c.id));
    let nameless = reply === null;
    const found = await findMessageBack(
      p.client,
      p.conversationId,
      after,
      (m) => {
        if (m.id <= after) return false;
        if (reply !== null && claimOfReply(m.sendId) === reply) return true;
        nameless ||=
          m.messageType === "outgoing" &&
          !m.private &&
          m.senderType === "agent_bot" &&
          m.sendId === null;
        return false;
      },
    );
    const landed = found.known && found.id !== null;
    if (!landed && (!found.known || nameless))
      throw new OwedReplyInDoubt(p.conversationId);
    owedAgain ||= !landed;
    await p.write(async (db) => {
      await db.handoverMessage.updateMany({
        where: {
          conversationId: p.conversationDbId,
          state: "CLAIMED",
          claimedReply: reply,
          messageId: { in: claims.map((c) => c.id) },
        },
        data: { state: landed ? "SETTLED" : "OWED" },
      });
    });
  }
  return owedAgain;
}

export class OwedReplyInDoubt extends Error {
  constructor(conversationId: number) {
    super(
      `could not tell whether the reply to a message handed to this agent was sent (conversation ${conversationId})`,
    );
    this.name = "OwedReplyInDoubt";
  }
}

// The conversations where somebody still owes something, and the newest message owed in one.
export const OWES_AFTER_HANDOVER = {
  handoverMessages: { some: { state: { not: "SETTLED" } } },
} satisfies Prisma.ConversationWhereInput;

export async function owedIds(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<number[]> {
  const rows = await db.handoverMessage.findMany({
    where: { conversationId: conversationDbId, state: "OWED" },
    select: { messageId: true },
  });
  return rows.map((m) => m.messageId);
}

export async function newestOwed(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<number | null> {
  const row = await db.handoverMessage.findFirst({
    where: { conversationId: conversationDbId, state: { not: "SETTLED" } },
    orderBy: { messageId: "desc" },
    select: { messageId: true },
  });
  return row?.messageId ?? null;
}

// Whether anybody still owes something in this conversation, one whose reply is being sent included
// unless the caller says otherwise.
export async function stillOwes(
  db: ScopedDb,
  conversationDbId: bigint,
  claimedToo = true,
): Promise<boolean> {
  const n = await db.handoverMessage.count({
    where: {
      conversationId: conversationDbId,
      state: { in: claimedToo ? ["OWED", "CLAIMED"] : ["OWED"] },
    },
  });
  return n > 0;
}
