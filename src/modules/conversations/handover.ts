import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { armDebounceOn, owedArmConfig } from "@/modules/debounce/service";
import { ourBotIds } from "./held";
import { loadedResponder, responderBot, responderSelect } from "./responder";
import { whyNotRunnable } from "./runnable";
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
  // The agent it would go to is the same one, or does not exist here, is off, only watches, answers calls
  // and not messages, has no bot on this account, or its model cannot be built (its credential was deleted).
  | "same-agent"
  | "cannot-answer";

export type HandoverResult =
  | {
      ok: true;
      handoverId: bigint;
      // The ones owed now. Asked from outside the turn, a message already answered is not among them.
      owed: number[];
    }
  | { ok: false; reason: HandoverRefusal };

export async function handOverConversation(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  fromAgentId: bigint;
  toAgentId: bigint;
  messageIds: readonly number[];
  base?: PrismaClient;
}): Promise<HandoverResult> {
  const { tenantId, conversationDbId, fromAgentId, toAgentId } = p;
  if (fromAgentId === toAgentId) return { ok: false, reason: "same-agent" };
  const base = p.base ?? basePrisma;
  const ctx: TenantContext = { tenantId, userId: null, role: "TENANT_ADMIN" };
  let ourBots = new Set<number>();
  const done = await runScopedOn(
    base,
    ctx,
    async (db): Promise<HandoverResult> => {
      // The conversation, then the agent, then its inbox: the order in which whoever stops an agent or
      // changes an inbox takes them, so what is read here holds until this commits.
      await db.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationDbId} FOR UPDATE`;
      await db.$queryRaw`SELECT id FROM agents WHERE id = ${toAgentId} FOR SHARE`;
      await db.$queryRaw`
        SELECT i.id FROM inboxes i JOIN conversations c ON c.inbox_id = i.id
         WHERE c.id = ${conversationDbId} FOR SHARE OF i`;
      const conv = await db.conversation.findUnique({
        where: { id: conversationDbId },
        select: {
          status: true,
          assigneeType: true,
          assigneeId: true,
          threadId: true,
          chatwootInstanceId: true,
          chatwootConversationId: true,
          ...responderSelect({ id: true }),
        },
      });
      const now = loadedResponder(conv);
      if (!conv || now.agentId !== fromAgentId)
        return { ok: false, reason: "not-the-responder" };
      const { assigneeType, assigneeId } = conv;
      ourBots = await ourBotIds(db, conv.chatwootInstanceId);
      if (
        conv.status !== "pending" ||
        (assigneeType !== null &&
          (assigneeType !== "AgentBot" ||
            (assigneeId !== null && !ourBots.has(assigneeId))))
      )
        return { ok: false, reason: "not-held-by-us" };
      const to = await db.agent.findUnique({
        where: { id: toAgentId },
        select: { enabled: true, mode: true, kind: true, settings: true },
      });
      const bot = await responderBot(db, conv.chatwootInstanceId, toAgentId);
      if (
        !to?.enabled ||
        isMonitoring(to.mode) ||
        to.kind !== "text" ||
        bot === null ||
        (await whyNotRunnable(db, {
          tenantId,
          instanceId: conv.chatwootInstanceId,
          conversationId: conv.chatwootConversationId,
          agentId: toAgentId,
          threadId: conv.threadId,
        })) !== null
      )
        return { ok: false, reason: "cannot-answer" };

      const givesBack = now.inboxAgentId === toAgentId;
      if (now.handover?.open)
        await db.conversationHandover.update({
          where: { id: now.handover.id },
          data: {
            endedAt: new Date(),
            endReason: givesBack ? "RETURNED" : "HANDED_ON",
          },
        });
      const handoverId =
        givesBack && now.handover
          ? now.handover.id
          : (
              await db.conversationHandover.create({
                data: {
                  tenantId,
                  conversationId: conversationDbId,
                  inboxId: now.inbox.id,
                  fromAgentId,
                  toAgentId,
                },
                select: { id: true },
              })
            ).id;
      await db.conversation.update({
        where: { id: conversationDbId },
        data: { handoverId },
      });
      const owed = await owe(db, {
        ...p,
        handoverId,
        reopens: runsInTurnOf(conversationDbId) ? "any" : "silence",
      });
      if (owed.length > 0)
        await armDebounceOn(db, {
          tenantId,
          threadId: conv.threadId,
          agentBotId: bot.chatwootAgentBotId,
          cfg: owedArmConfig(to.settings),
          lastMessageId: Math.max(...owed),
        });
      return { ok: true, handoverId, owed };
    },
  );
  // Past the commit: a turn whose handover was rolled back still answers its own messages.
  if (done.ok) noteHandedOver(conversationDbId, p.messageIds, ourBots);
  return done;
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
  },
): Promise<number[]> {
  const { tenantId, conversationDbId, handoverId } = p;
  let ids = [...new Set(p.messageIds)].sort((a, b) => a - b);
  if (ids.length === 0) return [];
  if (p.reopens !== "any") {
    const none = p.reopens === "none";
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
    const theirs = new Set(taken.map((r) => r.id));
    ids = ids.filter((id) => !theirs.has(id));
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
