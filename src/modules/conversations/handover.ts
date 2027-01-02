import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { owedIds } from "@/modules/debounce/owed";
import { armDebounceOn, owedArmConfig } from "@/modules/debounce/service";
import { type CannotTake, TAKEN_SELECT, whyCannotTake } from "./handover-taker";
import { ourBotIds } from "./held";
import { loadedResponder, responderBot, responderSelect } from "./responder";
import { noteHandedOver, runsInTurnOf } from "./turn-scope";

// HANDS A CONVERSATION FROM THE AGENT THAT ANSWERS IT TO ANOTHER (docs/chatwoot.md, "A conversation handed
// to another agent"). Handing it to the agent of the inbox gives it back, and ends the handover. What else
// ends one is written by the triggers of its migration, in whatever statement makes it true.
//
// `messageIds` are the customer messages of the turn that hands it over: the next agent owes them an
// answer. They, the handover and the job that answers them commit together.

export type HandoverRefusal =
  // It is not this agent's to hand over: another one answers it, a person has it, it is not `pending`, or
  // another vendor's bot holds it.
  | "not-the-responder"
  | "not-held-by-us"
  // The agent it would go to is the same one, or cannot take it (./handover-taker.ts).
  | "same-agent"
  | "no-such-agent"
  // Another person's is being made.
  | "in-progress"
  | CannotTake;

export type HandoverResult =
  | {
      ok: true;
      handoverId: bigint;
      // The ones owed now. Asked from outside the turn, a message already answered is not among them.
      owed: number[];
      // A person's earlier request that nobody had ended, ended by this.
      ended: EndedRequest | null;
    }
  | { ok: false; reason: HandoverRefusal };

// What a person asked through. Through an API key, the account is who created it, and the key is who asked.
export type AskedVia = "user" | "api_key" | "mcp" | "mcp_api_key";
export interface AskedByPerson {
  userId: bigint | null;
  via: AskedVia;
}

export const askedByOf = (ctx: TenantContext): AskedByPerson => ({
  userId: ctx.userId,
  via:
    ctx.actorType === "mcp"
      ? ctx.byApiKey
        ? "mcp_api_key"
        : "mcp"
      : ctx.actorType === "api_key"
        ? "api_key"
        : "user",
});

export async function handOverConversation(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  fromAgentId: bigint;
  toAgentId: bigint;
  messageIds: readonly number[];
  // Of those, the ones whose reply was claimed and never went out (./unanswered.ts).
  lost?: readonly number[];
  // Left out, the agent that answers is who hands it over.
  askedBy?: AskedByPerson;
  base?: PrismaClient;
}): Promise<HandoverResult> {
  const { tenantId, conversationDbId, fromAgentId, toAgentId } = p;
  if (fromAgentId === toAgentId) return { ok: false, reason: "same-agent" };
  const base = p.base ?? basePrisma;
  const ctx: TenantContext = { tenantId, userId: null, role: "TENANT_ADMIN" };
  let ourBots: ReadonlySet<number> = new Set();
  const done = await runScopedOn(
    base,
    ctx,
    async (db): Promise<HandoverResult> => {
      const conv = await lockToHandOver(db, conversationDbId, toAgentId);
      if (!conv || conv.responder.agentId !== fromAgentId)
        return { ok: false, reason: "not-the-responder" };
      ourBots = conv.ourBots;
      if (!conv.ours) return { ok: false, reason: "not-held-by-us" };
      const reason = await whyCannotTake(db, {
        tenantId,
        conversation: { ...conv, inbox: conv.responder.inbox },
        agentId: toAgentId,
        answersNow: p.askedBy !== undefined,
        base,
      });
      if (reason !== null) return { ok: false, reason };
      // Before this one starts, which ends the one the request may have made.
      const ended = p.askedBy ? await endOverdueRequest(db, conv) : null;
      if (ended === "in-progress") return { ok: false, reason: ended };
      const handoverId = await startHandover(db, conv, { ...p, fromAgentId });
      const owed = await leaveOwed(db, conv, { ...p, handoverId });
      return { ok: true, handoverId, owed, ended };
    },
  );
  // Past the commit: a turn whose handover was rolled back still answers its own messages.
  if (done.ok) noteHandedOver(conversationDbId, p.messageIds, ourBots);
  return done;
}

export interface EndedRequest {
  id: bigint;
  toAgentId: bigint | null;
  toAgentName: string;
  askedBy: AskedByPerson;
  // `handed_over`: its agent has had the conversation since.
  result: "handed_over" | "taken_over" | "not_made";
}

// Under the conversation's lock, by whoever decides again who has it: the request there was ends here, and its
// job finds nothing to do. One that still has time is not ended, since somebody is making it.
export async function endOverdueRequest(
  db: ScopedDb,
  conv: Pick<Locked, "id" | "ours" | "responder">,
): Promise<EndedRequest | "in-progress" | null> {
  const request = await db.handoverRequest.findUnique({
    where: { conversationId: conv.id },
  });
  if (request === null) return null;
  if (request.expiresAt > new Date()) return "in-progress";
  await db.handoverRequest.delete({ where: { id: request.id } });
  return {
    id: request.id,
    toAgentId: request.toAgentId,
    toAgentName: request.toAgentName,
    askedBy: askedByOfRequest(request),
    result:
      request.handoverId === null
        ? "not_made"
        : conv.ours &&
            conv.responder.handover?.id === request.handoverId &&
            conv.responder.agentId === request.toAgentId
          ? "handed_over"
          : "taken_over",
  };
}

export const askedByOfRequest = (r: {
  requestedByUserId: bigint | null;
  requestedVia: string;
}): AskedByPerson => ({
  userId: r.requestedByUserId,
  via: r.requestedVia as AskedVia,
});

// The conversation, then the agent, then its inbox: the order in which whoever stops an agent or changes an
// inbox takes them, so what is read here holds until the caller commits. Null when it has no inbox of ours
// or nobody to answer it. `ours`: it is the agents' to answer, with no person and no other vendor's bot on it.
export async function lockToHandOver(
  db: ScopedDb,
  conversationDbId: bigint,
  toAgentId: bigint,
) {
  await db.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationDbId} FOR UPDATE`;
  await db.$queryRaw`SELECT id FROM agents WHERE id = ${toAgentId} FOR SHARE`;
  await db.$queryRaw`
    SELECT i.id FROM inboxes i JOIN conversations c ON c.inbox_id = i.id
     WHERE c.id = ${conversationDbId} FOR SHARE OF i`;
  const conv = await db.conversation.findUnique({
    where: { id: conversationDbId },
    select: {
      ...TAKEN_SELECT,
      status: true,
      assigneeType: true,
      assigneeId: true,
      ...responderSelect({ id: true, chatwootInboxId: true }),
    },
  });
  const responder = loadedResponder(conv);
  if (!conv || responder.agentId === null) return null;
  const { assigneeType, assigneeId } = conv;
  const ourBots = await ourBotIds(db, conv.chatwootInstanceId);
  return {
    ...conv,
    responder,
    ourBots,
    ours:
      conv.status === "pending" &&
      (assigneeType === null ||
        (assigneeType === "AgentBot" &&
          (assigneeId === null || ourBots.has(assigneeId)))),
  };
}
type Locked = NonNullable<Awaited<ReturnType<typeof lockToHandOver>>>;

// Ends the handover that is open, and starts this one. To the inbox's own agent it gives the conversation
// back, which is a handover that is over: the last one, or, when there was none, one written as over, since
// what the agent owes is owed since a handover.
export async function startHandover(
  db: ScopedDb,
  conv: Locked,
  p: {
    tenantId: bigint;
    // Null when it came from the team.
    fromAgentId: bigint | null;
    toAgentId: bigint;
    askedBy?: AskedByPerson;
  },
): Promise<bigint> {
  const { responder } = conv;
  const givesBack = responder.inboxAgentId === p.toAgentId;
  if (responder.handover?.open)
    await db.conversationHandover.update({
      where: { id: responder.handover.id },
      data: {
        endedAt: new Date(),
        endReason: givesBack ? "RETURNED" : "HANDED_ON",
      },
    });
  if (givesBack && responder.handover) return responder.handover.id;
  const { id } = await db.conversationHandover.create({
    data: {
      tenantId: p.tenantId,
      conversationId: conv.id,
      inboxId: responder.inbox.id,
      fromAgentId: p.fromAgentId,
      toAgentId: p.toAgentId,
      origin: p.askedBy ? "PERSON" : "AGENT",
      requestedByUserId: p.askedBy?.userId ?? null,
      requestedVia: p.askedBy?.via ?? null,
      ...(givesBack ? { endedAt: new Date(), endReason: "RETURNED" } : {}),
    },
    select: { id: true },
  });
  await db.conversation.update({
    where: { id: conv.id },
    data: { handoverId: id },
  });
  return id;
}

// What the customer still waits on is the next agent's, with the job that answers it.
export async function leaveOwed(
  db: ScopedDb,
  conv: Locked,
  p: {
    tenantId: bigint;
    toAgentId: bigint;
    handoverId: bigint;
    messageIds: readonly number[];
    lost?: readonly number[];
    askedBy?: AskedByPerson;
  },
): Promise<number[]> {
  let { messageIds } = p;
  // A person knows nothing of what was owed already, which goes along. And a reply on its way to a message
  // answers the ones before it.
  if (p.askedBy) {
    const closed = await closedAmong(db, conv.id, messageIds, "silence");
    const answering = Math.max(
      0,
      ...[...closed].filter((id) => !p.lost?.includes(id)),
    );
    messageIds = [
      ...messageIds.filter((id) => id > answering),
      ...(await owedIds(db, conv.id)),
    ];
  }
  const owed = await owe(db, {
    ...p,
    messageIds,
    conversationDbId: conv.id,
    reopens: runsInTurnOf(conv.id) ? "any" : "silence",
  });
  if (owed.length === 0) return owed;
  const to = await db.agent.findUnique({
    where: { id: p.toAgentId },
    select: { settings: true },
  });
  const bot = await responderBot(db, conv.chatwootInstanceId, p.toAgentId);
  await armDebounceOn(db, {
    tenantId: p.tenantId,
    threadId: conv.threadId,
    agentBotId: bot?.chatwootAgentBotId ?? null,
    cfg: owedArmConfig(to?.settings),
    lastMessageId: Math.max(...owed),
  });
  return owed;
}

// The agent it was handed to cannot run at all, which no trigger sees: its credential is not in its row. What
// it owed is owed by the inbox's agent from here on, as when the agent stops.
export async function endHandoverOfUnable(
  db: ScopedDb,
  handoverId: bigint,
): Promise<void> {
  await db.conversationHandover.updateMany({
    where: { id: handoverId, endedAt: null },
    data: { endedAt: new Date(), endReason: "AGENT_CANNOT_RUN" },
  });
}

// Under the conversation's lock. The turn that hands over knows what it leaves, whatever it has already
// said. From anywhere else, a message whose reply was claimed is answered or being answered, and stays so:
// only one nobody closed, or closed by choosing silence, is owed. From before the marks per message, which
// begin above `reply_claim_floor_message_id`, the last reply claimed is what says so.
export async function owe(
  db: ScopedDb,
  p: {
    tenantId: bigint;
    conversationDbId: bigint;
    handoverId: bigint;
    messageIds: readonly number[];
    // Which closed messages are owed again: any, by the turn that handed them over, or the ones closed by
    // silence, or none.
    reopens: "any" | "silence" | "none";
    // Owed whatever closed them: Chatwoot shows that the reply claimed for them never went out.
    lost?: readonly number[];
  },
): Promise<number[]> {
  const { tenantId, conversationDbId, handoverId } = p;
  let ids = [...new Set(p.messageIds)].sort((a, b) => a - b);
  if (ids.length === 0) return [];
  if (p.reopens !== "any") {
    const theirs = await closedAmong(db, conversationDbId, ids, p.reopens);
    ids = ids.filter((id) => !theirs.has(id) || p.lost?.includes(id));
    if (ids.length === 0) return [];
  }
  // Closed for everybody first, by the row any other answer leaves, and the per-message floor with it when
  // this is the first one of the conversation (../debounce/watermark.ts).
  await db.$executeRaw`
    UPDATE conversations
       SET reply_claim_floor_message_id =
             GREATEST(COALESCE(last_handled_message_id, 0), COALESCE(last_replied_message_id, 0))
     WHERE id = ${conversationDbId} AND reply_claim_floor_message_id IS NULL`;
  await db.$executeRaw`
    INSERT INTO message_reply_claims (tenant_id, conversation_id, message_id, reason)
    SELECT ${tenantId}, ${conversationDbId}, m, 'CLAIMED'::"ReplyClaimReason"
      FROM unnest(${ids}::int[]) AS m ORDER BY m
        ON CONFLICT (conversation_id, message_id) DO UPDATE SET reason = 'CLAIMED'`;
  await db.$executeRaw`
    INSERT INTO handover_messages (conversation_id, message_id, tenant_id, handover_id)
    SELECT ${conversationDbId}, m, ${tenantId}, ${handoverId}
      FROM unnest(${ids}::int[]) AS m ORDER BY m
        ON CONFLICT (conversation_id, message_id) DO UPDATE
           SET state = 'OWED', handover_id = EXCLUDED.handover_id,
               claimed_at = NULL, claimed_by = NULL,
               claimed_reply = NULL, claimed_after_message_id = NULL`;
  return ids;
}

// Of these messages, the ones a handover from outside a turn leaves closed.
export async function closedAmong(
  db: ScopedDb,
  conversationDbId: bigint,
  ids: readonly number[],
  reopens: "silence" | "none",
): Promise<Set<number>> {
  const none = reopens === "none";
  const taken = await db.$queryRaw<Array<{ id: number }>>`
    SELECT r.message_id AS id
      FROM message_reply_claims r
      LEFT JOIN handover_messages m
             ON m.conversation_id = r.conversation_id AND m.message_id = r.message_id
     WHERE r.conversation_id = ${conversationDbId}
       AND r.message_id = ANY(${ids}::int[])
       AND (r.reason = 'CLAIMED' OR ${none})
       AND m.state IS DISTINCT FROM 'OWED'
    UNION
    SELECT x AS id
      FROM unnest(${ids}::int[]) AS x
      JOIN reply_dispensals d ON d.conversation_id = ${conversationDbId}
                             AND x <= d.to_message_id
                             AND (d.from_message_id IS NULL OR x > d.from_message_id)
     WHERE ${none}
    UNION
    SELECT x AS id
      FROM unnest(${ids}::int[]) AS x
      JOIN conversations c ON c.id = ${conversationDbId}
     WHERE x <= c.last_replied_message_id
       AND x <= COALESCE(c.reply_claim_floor_message_id, c.last_replied_message_id)
       AND NOT EXISTS (SELECT 1 FROM message_reply_claims r
                        WHERE r.conversation_id = c.id AND r.message_id = x)
       AND NOT EXISTS (SELECT 1 FROM reply_dispensals d
                        WHERE d.conversation_id = c.id AND x <= d.to_message_id
                          AND (d.from_message_id IS NULL OR x > d.from_message_id))`;
  return new Set(taken.map((r) => r.id));
}
