import type { PrismaClient } from "@/../generated/prisma/client";
import { broadcastConversationEvent } from "@/api/features/realtime/realtime.service";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { chatwootThreadId, resolveGraphThreadId } from "@/graph/checkpointer";
import {
  clearTurnReserved,
  isFlushHeld,
  isTurnInFlight,
  markTurnReserved,
} from "@/graph/inflight";
import { turnOwnsThread } from "@/graph/thread-claim";
import { isModelCredentialUnavailable } from "@/lib/model-credential";
import { sanitizeErrorMessage } from "@/lib/redact";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { armLostTurn, type ReplyInDoubt } from "@/modules/availability/resume";
import {
  claimOpenForHumanQueue,
  conversationOwnershipNow,
  openForHumanQueue,
  withdrawClaim,
} from "@/modules/chatwoot/human-takeover";
import {
  type LoadChatwootClientDeps,
  loadAgentBot,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import {
  parseLiveConversation,
  shouldBotHandle,
} from "@/modules/chatwoot/normalize";
import type { OurBots } from "@/modules/chatwoot/our-bots";
import { reconcileMirrorFromLive } from "@/modules/chatwoot/reconcile";
import {
  loadedResponder,
  responderSelect,
} from "@/modules/conversations/responder";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import {
  type HandoffConfig,
  readHandoffConfig,
} from "@/modules/handoff/settings";
import {
  newestAnswering,
  onlyActionsSince,
} from "@/modules/proactive-messages/tap";
import { botsOn } from "./held";

// Hands the conversation to the team, with a private note, when a turn is definitively lost, so the
// person working the inbox has it in their queue and can tell a dead turn from an agent that chose
// silence. The hand-over closes `shouldBotHandle` (the gate a pending retry depends on), so a
// premature one causes the failure it reports. That is why it hangs off the dead-letter event, never a handler's catch: a job announces
// only when its `failJob` CAS actually moved the row to DEAD, and the direct path only when no newer
// incoming message exists (the `shouldPost` supersede fence). An unreadable fence does not announce:
// a missing note costs less than a conversation taken over while its answer was still coming.

export type TurnFailure =
  // A scheduler job. `deadLettered` is the CAS result, not the attempt count: only the statement that
  // actually moved the row to DEAD may claim the turn is over.
  | { path: "job"; deadLettered: boolean }
  // The direct path. `clear` = no newer incoming message exists, so nothing else will answer;
  // `superseded` = one does; `unknown` = the fence could not be read.
  | { path: "direct"; fence: "clear" | "superseded" | "unknown" };

export function isTurnLost(f: TurnFailure): boolean {
  return f.path === "job" ? f.deadLettered : f.fence === "clear";
}

// The direct path's fence, read the same way the success path reads it at `shouldPost`: a newer
// incoming message than the one this turn was triggered by means another turn is coming for it, and
// that turn may well answer. Admin-token read (same as the flush's re-fetch), so it does not depend
// on the persona bot resolving.
export async function readDirectFence(params: {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
  triggerId: number | null;
  base?: PrismaClient;
  deps?: LoadChatwootClientDeps;
}): Promise<"clear" | "superseded" | "unknown"> {
  // NOTE: No trigger message (a non-message event, or a payload without one) means there is nothing
  // to compare against, so the fence cannot say anything and the turn is not announced.
  if (params.triggerId === null) return "unknown";
  try {
    const client = await loadChatwootClient(
      params.tenantId,
      params.instanceId,
      {
        ...params.deps,
        base: params.base ?? basePrisma,
      },
    );
    const latest = parseChatwootMessages(
      await client.getMessages(params.chatwootConversationId),
    );
    const newest = await newestAnswering({
      tenantId: params.tenantId,
      conversation: {
        chatwootInstanceId: params.instanceId,
        chatwootConversationId: params.chatwootConversationId,
      },
      page: latest,
      messageId: params.triggerId,
      base: params.base ?? basePrisma,
    });
    return newest > params.triggerId ? "superseded" : "clear";
  } catch (err) {
    logger.warn(
      "conversations: failed-turn fence unreadable (conv=%s): %s",
      String(params.chatwootConversationId),
      err instanceof Error ? err.message : String(err),
    );
    return "unknown";
  }
}

// One announcement per conversation per window. A provider outage burns through every conversation
// in an inbox, and an inbox buried in identical notes is the same as no notes at all.
export const FAILURE_NOTICE_COOLDOWN_MS = 30 * 60_000;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Elects the single announcer, atomically. Two concurrent failures on one conversation both read the
// same pre-failure stamp, so a read-then-write cooldown lets both through; the claim therefore IS the
// write — whoever's conditional UPDATE matches the row gets the note, and the other sees 0 rows.
//
// NOTE: A claim whose post then fails keeps the stamp, so that conversation stays quiet for the rest
// of the window. That direction is deliberate: the failure mode of a post is a Chatwoot that is down,
// where a re-claim would not deliver anything either, and releasing the claim is exactly how one
// failed turn becomes two notes once it comes back.
export async function claimFailureNotice(params: {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
  now?: Date;
  cooldownMs?: number;
  // A delivery row whose doubtful-send mark refuses the notice: read under a row lock in the claim's
  // own transaction, as the hand-over's claim reads it.
  unlessDeliveryMarked?: { rowId: bigint; onMarked: () => void };
  base?: PrismaClient;
}): Promise<boolean> {
  const base = params.base ?? basePrisma;
  const now = params.now ?? new Date();
  const cooldownMs = params.cooldownMs ?? FAILURE_NOTICE_COOLDOWN_MS;
  const cutoff = new Date(now.getTime() - cooldownMs);
  const { count } = await runScopedOn(
    base,
    sysCtx(params.tenantId),
    async (db) => {
      if (params.unlessDeliveryMarked !== undefined) {
        const rows = await db.$queryRaw<{ marked: boolean }[]>`
        SELECT send_unconfirmed_at IS NOT NULL AS marked
        FROM chatwoot_webhook_deliveries
        WHERE id = ${params.unlessDeliveryMarked.rowId}
        FOR UPDATE`;
        if (rows[0]?.marked === true) {
          params.unlessDeliveryMarked.onMarked();
          return { count: 0 };
        }
      }
      return db.conversation.updateMany({
        where: {
          tenantId: params.tenantId,
          chatwootInstanceId: params.instanceId,
          chatwootConversationId: params.chatwootConversationId,
          OR: [
            { failureNoticeSentAt: null },
            { failureNoticeSentAt: { lt: cutoff } },
          ],
        },
        data: { failureNoticeSentAt: now },
      });
    },
  );
  return count > 0;
}

// Whether a doubtful send marked the delivery row (`send_unconfirmed_at`).
async function deliveryMarked(
  tenantId: bigint,
  rowId: bigint,
  base: PrismaClient,
): Promise<boolean> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootWebhookDelivery.findUnique({
      where: { id: rowId },
      select: { sendUnconfirmedAt: true },
    }),
  );
  return row?.sendUnconfirmedAt != null;
}

// The persona whose conversation this is, so the note is posted AS the agent the operator sees on the
// inbox. `loadChatwootClient` defaults the bot token to "" and Chatwoot answers 401, which a
// best-effort catch swallows — a note that never posts at all. The bot comes from the conversation's
// inbox (`Inbox.agentId`), the same resolution the console does. The agent's handoff setting comes
// along, so the hand-over lands where `handoff_to_human` would send it. A conversation the mirror
// never learned, or one whose row names no inbox, takes the bot the delivery arrived on
// (`routeAgentBotId`) when the caller knows it. An inbox bound to no agent is an operator's unbinding,
// not missing information, and gets no persona. `mirrored` says whether the conversation has a row.
async function personaOf(
  tenantId: bigint,
  instanceId: bigint,
  chatwootConversationId: number,
  base: PrismaClient,
  routeAgentBotId: number | null,
): Promise<{
  botToken: string;
  chatwootAgentBotId: number;
  ourBots: OurBots;
  handoff: HandoffConfig;
  mirrored: boolean;
} | null> {
  const conv = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findFirst({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId,
      },
      select: responderSelect({}),
    }),
  );
  const routed =
    (conv === null || conv.inbox === null) && routeAgentBotId !== null
      ? await runScopedOn(base, sysCtx(tenantId), (db) =>
          db.chatwootAgentBot.findFirst({
            where: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootAgentBotId: routeAgentBotId,
            },
            select: { agentId: true },
          }),
        )
      : null;
  const responder = loadedResponder(conv);
  const agentId = responder.agentId ?? routed?.agentId;
  if (agentId == null) return null;
  const bot = await loadAgentBot(tenantId, instanceId, agentId, base);
  if (!bot?.accessToken) return null;
  const agent = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.agent.findUnique({ where: { id: agentId }, select: { settings: true } }),
  );
  return {
    botToken: bot.accessToken,
    chatwootAgentBotId: bot.chatwootAgentBotId,
    ourBots: await runScopedOn(base, sysCtx(tenantId), (db) =>
      botsOn(db, instanceId, {
        botId: bot.chatwootAgentBotId,
        handover: responder.handover,
      }),
    ),
    handoff: readHandoffConfig(agent?.settings ?? null),
    mirrored: conv !== null,
  };
}

// Both keys a turn claims, the pair the delivery recovery asks: the conversation's, and the graph
// thread's, also read off its row because the in-process Map cannot see another replica. A row that
// cannot be read counts as held.
async function turnKeysOf(
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
  base: PrismaClient,
): Promise<{
  handoffKey: string;
  graphKey: string;
  contactInboxId: number | null;
  // The mirror row, for the console broadcast of the claim; null when the mirror does not know it.
  rowId: bigint | null;
  lastEventAt: Date | null;
  lastInboundMessageId: number | null;
}> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findFirst({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: conversationId,
      },
      select: {
        id: true,
        contactInboxId: true,
        lastEventAt: true,
        lastInboundMessageId: true,
      },
    }),
  );
  const contactInboxId = row?.contactInboxId ?? null;
  return {
    handoffKey: chatwootThreadId(tenantId, instanceId, conversationId),
    graphKey: resolveGraphThreadId(
      tenantId,
      instanceId,
      conversationId,
      contactInboxId,
    ),
    contactInboxId,
    rowId: row?.id ?? null,
    lastEventAt: row?.lastEventAt ?? null,
    lastInboundMessageId: row?.lastInboundMessageId ?? null,
  };
}

// The in-process half, synchronous so it can be the last thing before a reservation.
function turnBusyHere(keys: { handoffKey: string; graphKey: string }): boolean {
  return (
    isTurnInFlight(keys.handoffKey) ||
    isTurnInFlight(keys.graphKey) ||
    isFlushHeld(keys.handoffKey) ||
    isFlushHeld(keys.graphKey)
  );
}

// Whether a turn is running on the conversation or on its contact's thread, on any replica.
export async function turnRunning(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
}): Promise<boolean> {
  const { tenantId, instanceId, conversationId, base } = p;
  const keys = await turnKeysOf(tenantId, instanceId, conversationId, base);
  return (
    turnBusyHere(keys) ||
    (keys.contactInboxId != null &&
      (await turnOwnsThread(
        {
          tenantId,
          instanceId,
          contactInboxId: keys.contactInboxId,
          graphThreadId: keys.graphKey,
        },
        base,
      )))
  );
}

// Markdown, which Chatwoot renders in a private note. The first line is what an operator scanning
// the conversation reads, so it says what happened; the second says what was done about it, which
// is the part that tells them whether anyone has the conversation yet.
export function noteText(
  reason: string,
  opened: boolean,
  what = "O agente não conseguiu responder esta conversa.",
): string {
  // The reason is an error message: a backtick in it would close the code span early.
  const quoted = reason.replace(/`/g, "'").replace(/\s+/g, " ").trim();
  return [
    `**⚠️ ${what}**`,
    opened
      ? "Ela foi aberta para a equipe assumir."
      : "Alguém da equipe precisa assumir.",
    `**Motivo:** \`${quoted}\``,
  ].join("\n\n");
}

interface FailedTurn {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
  assess: () => Promise<TurnFailure>;
  // The Chatwoot id of the customer message the failed turn was answering (the newest of its burst),
  // when the caller knows it. A message mirrored past it is a turn still owed, whenever it landed.
  aboutMessageId?: number | null;
  // A reply to that message was made and did not reach the customer. The turn that lost it had the message,
  // so one a handover left is another agent's only while it is still owed.
  replyLost?: boolean;
  // The bot the delivery arrived on, for a conversation the mirror has no row for (see `personaOf`).
  routeAgentBotId?: number | null;
  // The delivery row a recovery gave up on: a doubtful-send mark on it, read with the mirror's claim,
  // means the reply may have landed, so nothing is handed over and no note asks for someone.
  unlessDeliveryMarked?: bigint;
  error: unknown;
  now?: Date;
  cooldownMs?: number;
  // The caller runs again until the team has the conversation, so nothing else is armed for it.
  retriesItself?: boolean;
  base?: PrismaClient;
  deps?: LoadChatwootClientDeps;
}

type Announced = "posted" | "not-lost" | "coalesced" | "failed";

// What one try learned that its answer does not say.
interface HandOverTry {
  // The fence could not be read, so whether the turn is lost is not known.
  unread: boolean;
  // Chatwoot answered this try before it was asked to open the conversation.
  read: boolean;
  // Another turn holds the conversation or its contact's thread.
  turnAhead: boolean;
  // Chatwoot was asked to open the conversation, and whether it said yes.
  toggle: "opened" | "failed" | null;
}

// One try now, and when Chatwoot did not take it, a row that goes on trying (`armLostTurn`): it reads
// Chatwoot first, so a turn that was not lost after all, or an answer since, ends it.
export async function announceFailedTurn(
  params: FailedTurn,
): Promise<Announced> {
  const seen: HandOverTry = {
    unread: false,
    read: false,
    turnAhead: false,
    toggle: null,
  };
  const result = await tryHandOver(params, seen);
  const messageId = params.aboutMessageId ?? null;
  if (
    params.retriesItself ||
    messageId === null ||
    !(
      result === "failed" ||
      seen.unread ||
      seen.toggle === "failed" ||
      // Whatever the other turn answers, no turn of this agent answers this message.
      (seen.turnAhead && isModelCredentialUnavailable(params.error))
    )
  )
    return result;
  await oweLostTurn({
    ...params,
    messageId,
    told: result === "posted",
    // With Chatwoot already down before the toggle, an open conversation is somebody else's work.
    opening: seen.toggle !== null && seen.read,
  });
  return result;
}

// Arms the row, for a caller that could not even try, and says whether it did. Best-effort, like the
// announcement.
export async function oweLostTurn(
  p: Pick<
    FailedTurn,
    "tenantId" | "instanceId" | "chatwootConversationId" | "error" | "base"
  > & {
    messageId: number;
    newestMessageId?: number;
    told?: boolean;
    opening?: boolean;
    reply?: ReplyInDoubt;
    once?: boolean;
  },
): Promise<boolean> {
  try {
    return await armLostTurn({
      tenantId: p.tenantId,
      threadId: chatwootThreadId(
        p.tenantId,
        p.instanceId,
        p.chatwootConversationId,
      ),
      instanceId: p.instanceId,
      conversationId: p.chatwootConversationId,
      messageId: p.messageId,
      newestMessageId: p.newestMessageId,
      error: sanitizeErrorMessage(p.error),
      told: p.told ?? false,
      opening: p.opening ?? false,
      reply: p.reply,
      once: p.once,
      base: p.base,
    });
  } catch (err) {
    logger.error(
      { err, conversationId: String(p.chatwootConversationId) },
      "conversations: the hand-over of a lost turn could not be armed again",
    );
    return false;
  }
}

async function leftByHandover(
  p: Pick<
    FailedTurn,
    | "tenantId"
    | "instanceId"
    | "chatwootConversationId"
    | "aboutMessageId"
    | "replyLost"
  >,
  base: PrismaClient,
): Promise<boolean> {
  if (p.aboutMessageId == null) return false;
  const messageId = p.aboutMessageId;
  const rows = await runScopedOn(base, sysCtx(p.tenantId), (db) =>
    db.handoverMessage.count({
      where: {
        messageId,
        ...(p.replyLost ? { state: { not: "SETTLED" } } : {}),
        conversation: {
          chatwootInstanceId: p.instanceId,
          chatwootConversationId: p.chatwootConversationId,
        },
      },
    }),
  );
  return rows > 0;
}

// Best-effort end to end: a Chatwoot that is down must never turn one failed turn into two. `assess`
// is called right before acting, since a message arriving after the failure can start a new turn.
// A lost turn is HANDED OVER, not only announced: a note on a conversation still `pending` with the
// bot is in nobody's queue. Status, then the pinned target, note last (as graph/skip-handover.ts).
// The note's window coalesces only the note: a conversation returned to the bot and failing again
// still has to reach a person. More in docs/chatwoot.md, "A full database pool".
async function tryHandOver(
  params: FailedTurn,
  seen: HandOverTry,
): Promise<Announced> {
  let path: TurnFailure["path"] | null = null;
  const assess = async () => {
    const failure = await params.assess();
    seen.unread = failure.path === "direct" && failure.fence === "unknown";
    path = failure.path;
    return failure;
  };
  const base = params.base ?? basePrisma;
  const {
    tenantId,
    instanceId,
    chatwootConversationId: conversationId,
  } = params;
  try {
    const persona = await personaOf(
      tenantId,
      instanceId,
      conversationId,
      base,
      params.routeAgentBotId ?? null,
    );
    if (persona === null) {
      logger.warn(
        "conversations: no persona bot to announce a failed turn as (conv=%s)",
        String(conversationId),
      );
      return "failed";
    }
    if (!isTurnLost(await assess())) return "not-lost";
    // Left by a handover, the message is the next agent's, which has a flush of its own for it.
    if (path === "direct" && (await leftByHandover(params, base)))
      return "not-lost";
    const client = await loadChatwootClient(tenantId, instanceId, {
      ...params.deps,
      base,
      botToken: persona.botToken,
    });
    // Asked again as the last fence before the toggle, after the ownership reads: a newer message
    // landing since the first ask has a turn of its own coming, and opening the conversation would
    // stop it. Then nothing is announced at all, as for the first ask.
    // Null when the ownership fence refused, which leaves the first ask standing. Any read here that
    // throws fails closed (`unreadable`), since the reason to ask again is a turn that may have
    // started meanwhile, and an unread fence cannot rule that out.
    let lastAsk: "lost" | "not-lost" | "unreadable" | null = null;
    let reserved: { handoffKey: string; graphKey: string } | null = null;
    // The mirror's claim, taken inside the fence and released or stamped after the toggle, as the
    // human-reply takeover does. Typed through the cast because the closure assigns it, and a plain
    // `null` would narrow every later read to `never`.
    let claimHeld = null as Date | null;
    let rowOf = null as { id: bigint | null; lastEventAt: Date | null } | null;
    let queued: Awaited<ReturnType<typeof openForHumanQueue>>;
    try {
      queued = await openForHumanQueue({
        gate: "failed-turn",
        conversationId,
        stillOurs: async () => {
          lastAsk = "unreadable";
          // Chatwoot first, since the mirror can be behind it: a person who claimed the conversation
          // while it stayed `pending` would otherwise lose it to the pinned target. Unreadable does not
          // block; the mirror still answers.
          const live = parseLiveConversation(
            await client.getConversation(conversationId).catch(() => null),
          );
          seen.read = live !== null;
          if (
            live !== null &&
            !shouldBotHandle(
              {
                assigneeType: live.assigneeType,
                assigneeId: live.assigneeId,
                status: live.status,
              },
              { ourAgentBotId: persona.ourBots },
            )
          ) {
            lastAsk = null;
            return false;
          }
          const ownershipNow = () =>
            conversationOwnershipNow({
              tenantId,
              instanceId,
              conversationId,
              ourAgentBotId: persona.ourBots,
              base,
            });
          let ownership = await ownershipNow();
          // NOTE: Chatwoot says the bot holds it and the mirror disagrees: the mirror is behind (a
          // customer message that reopened a resolved conversation, mirrored by the delivery that
          // died). Reconciled from this snapshot under the webhook's ordering rule, so a decision
          // committed since still outranks it, and asked again. Only on that disagreement, so a
          // conversation both sides call ours pays nothing.
          if (!ownership.ours && live !== null && persona.mirrored) {
            await reconcileMirrorFromLive({
              tenantId,
              instanceId,
              conversationId,
              live,
              base,
            });
            ownership = await ownershipNow();
          }
          // With no mirror row, Chatwoot's answer above is the only one there is, and it said ours, as
          // long as it named the holder: a snapshot with no `meta` reads as unassigned and says
          // nothing. A row that appeared since is read like any other.
          const unmirroredOurs =
            !persona.mirrored && live !== null && live.assigneeStated;
          if (!ownership.ours && !unmirroredOurs) {
            lastAsk = null;
            return false;
          }
          // Read before the last ask: the claim below pins the newest message it names.
          let keys = await turnKeysOf(
            tenantId,
            instanceId,
            conversationId,
            base,
          );
          lastAsk = isTurnLost(await assess()) ? "lost" : "not-lost";
          if (lastAsk === "not-lost") return false;
          // An unmirrored conversation has no claim to read the delivery's mark with, so it is asked
          // here, BEFORE the mirror is read again below: a row a webhook created meanwhile goes through
          // the claim, which asks the mark again under its lock. A read that fails leaves the fence
          // unreadable, which posts nothing.
          if (
            keys.rowId === null &&
            params.unlessDeliveryMarked !== undefined
          ) {
            lastAsk = "unreadable";
            if (
              await deliveryMarked(tenantId, params.unlessDeliveryMarked, base)
            ) {
              lastAsk = "not-lost";
              return false;
            }
            lastAsk = "lost";
          }
          // An unmirrored conversation is read again after the last ask: a webhook that mirrored it
          // meanwhile (a newer customer message among them) must go through the claim below, whose
          // newest-message fence is what keeps that message's turn, and not through the no-row path.
          if (keys.rowId === null) {
            keys = await turnKeysOf(tenantId, instanceId, conversationId, base);
          }
          // A row that was missing at the ownership read and is there now, found by either key read,
          // is read like any other before the claim.
          if (!ownership.ours && keys.rowId !== null) {
            ownership = await ownershipNow();
          }
          // A turn already running on the conversation (an operator's re-engage, a follow-up, a
          // flush) was started without a new message, so neither ask can see it; opening the
          // conversation would discard its reply. It may still answer, so nothing is announced.
          // Asked AFTER the last ask, so a turn another replica started while it was out is seen
          // through its durable thread claim.
          const heldElsewhere =
            keys.contactInboxId != null &&
            (await turnOwnsThread(
              {
                tenantId,
                instanceId,
                contactInboxId: keys.contactInboxId,
                graphThreadId: keys.graphKey,
              },
              base,
            ));
          // The in-process half, with nothing awaited between it and the reservation: a turn that
          // started during the reads above is seen here, and one starting after defers on the
          // reservation, held through the claim.
          if (heldElsewhere || turnBusyHere(keys)) {
            seen.turnAhead = true;
            lastAsk = "not-lost";
            return false;
          }
          markTurnReserved(keys.handoffKey);
          markTurnReserved(keys.graphKey);
          reserved = keys;
          // The mirror moves BEFORE the toggle and under the reservation, as the human-reply
          // takeover's does: until it says `open` every reader of the row (a re-engage, the runtime's
          // ownership checks) still sees a bot-owned conversation, and the reservation is what keeps
          // them out until then. Pinned to the row the fence read, so a lost swap is a newer
          // decision (a hand-back, a person claiming it) and closes the fence like any refusal. No
          // mirror row has nothing to claim and nothing a reader could misread.
          if (keys.rowId === null) return true;
          // A row a webhook created since the ownership read, unread: nothing to claim it against.
          if (!ownership.ours) return false;
          const markedRow = params.unlessDeliveryMarked;
          // NOTE: unreadable until the claim's mark read answers: a claim that throws must not leave
          // the earlier "lost" to post a note asking for someone.
          if (markedRow !== undefined) lastAsk = "unreadable";
          // A tap a fixed action took is mirrored like any message and has no turn coming, so it does
          // not hold the hand-over back.
          const about = params.aboutMessageId ?? null;
          const newest = keys.lastInboundMessageId;
          const atMost =
            about !== null &&
            newest !== null &&
            (await onlyActionsSince({
              tenantId,
              conversation: {
                chatwootInstanceId: instanceId,
                chatwootConversationId: conversationId,
              },
              messageId: about,
              newest,
              base,
            }))
              ? newest
              : about;
          claimHeld = await claimOpenForHumanQueue({
            tenantId,
            instanceId,
            conversationId,
            seen: ownership,
            // Read before the last ask: a customer message mirrored since starts a direct turn that
            // the reservation does not hold back, and loses the swap here instead of its reply.
            newestInbound:
              atMost !== null
                ? { atMost }
                : { exactly: keys.lastInboundMessageId },
            ...(markedRow !== undefined
              ? {
                  unlessDeliveryMarked: {
                    rowId: markedRow,
                    onMarked: () => {
                      lastAsk = "not-lost";
                    },
                  },
                }
              : {}),
            base,
          });
          if (lastAsk === "unreadable") lastAsk = "lost";
          // The turn is still lost (`lastAsk` stays so): only the hand-over yields, and the note asks
          // for someone.
          if (claimHeld === null) return false;
          rowOf = { id: keys.rowId, lastEventAt: keys.lastEventAt };
          broadcastConversationEvent(tenantId, {
            conversationId: String(keys.rowId),
            status: "open",
            assigneeId: ownership.assigneeId,
            assigneeType: ownership.assigneeType,
            lastEventAt: keys.lastEventAt
              ? keys.lastEventAt.toISOString()
              : null,
          });
          return true;
        },
        client: async () => client,
      });
    } finally {
      if (reserved !== null) {
        const held: { handoffKey: string; graphKey: string } = reserved;
        clearTurnReserved(held.handoffKey);
        clearTurnReserved(held.graphKey);
      }
    }
    const opened = queued === "opened";
    if (queued !== "refused") seen.toggle = queued;
    const claim = claimHeld;
    const row = rowOf;
    // Chatwoot refused the toggle after the claim (it moved on in between): the row says `open`
    // where Chatwoot never will, so it takes the source's state through the claim it owns.
    if (queued === "refused" && claim !== null) {
      await withdrawClaim({
        tenantId,
        instanceId,
        conversationId,
        conversationRowId: row?.id ?? null,
        claimUntil: claim,
        client: async () => client,
        base,
      }).catch((err) =>
        logger.warn(
          "conversations: correcting the mirror after a refused failed-turn hand-over failed (conv=%s): %s",
          String(conversationId),
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
    // Opened: a versioned live read stamps the claim, through it, so a hand-back the operator makes
    // during the claim's window is ordered against it instead of refused by it. A failed toggle
    // keeps the claim to run out, as the takeover's does (an unknown outcome).
    // An unmirrored hand-over holds no claim, but a row a webhook created meanwhile still says the bot
    // holds it, so it is reconciled from Chatwoot the same way (with no row, nothing is written).
    if (opened && (claim !== null || !persona.mirrored)) {
      try {
        const live = parseLiveConversation(
          await client.getConversation(conversationId),
        );
        if (live && live.updatedAt !== null) {
          await reconcileMirrorFromLive({
            tenantId,
            instanceId,
            conversationId,
            live,
            ownsStatusClaim: claim,
            base,
          });
        }
      } catch (err) {
        logger.warn(
          "conversations: reconciling the mirror after the failed-turn hand-over failed (conv=%s): %s",
          String(conversationId),
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    if (lastAsk === "not-lost") return "not-lost";
    if (lastAsk === "unreadable") return "failed";
    if (opened) {
      await assignPinnedTarget({
        client,
        conversationId,
        instanceId,
        handoff: persona.handoff,
        // Asked of Chatwoot right before the write, since the fence was before the toggle: a person
        // who took the conversation since, or an operator who handed it back, is not overwritten
        // with the pinned target. Unreadable does not block, as in the fence: the toggle just landed.
        stillWanted: async () => {
          const now = parseLiveConversation(
            await client.getConversation(conversationId).catch(() => null),
          );
          return (
            now === null ||
            (now.status === "open" &&
              (now.assigneeType === null ||
                (now.assigneeType === "AgentBot" &&
                  now.assigneeId === persona.chatwootAgentBotId)))
          );
        },
        logLabel: "failed-turn handoff",
      });
    }
    // The window lives on the mirror row, so a conversation with none elects its announcer by
    // the toggle instead: Chatwoot's `expectedStatus` lets exactly one hand-over open it, and only
    // that one posts. One that did not open it says nothing, since nothing else would coalesce it.
    // Asked of the row as it is now: one a webhook created during the hand-over takes the window, and
    // one created between the claim and the count is claimed again rather than read as coalesced.
    // NOTE: a mark that landed meanwhile says the reply may have landed, so no note asks for someone,
    // hand-over or not. Read here for a conversation with no mirror row, and the claim reads it locked.
    if (
      params.unlessDeliveryMarked !== undefined &&
      (await deliveryMarked(tenantId, params.unlessDeliveryMarked, base))
    )
      return "not-lost";
    let markedAtNotice = false;
    const markedRow = params.unlessDeliveryMarked;
    const claimNotice = () =>
      claimFailureNotice({
        tenantId,
        instanceId,
        chatwootConversationId: conversationId,
        now: params.now,
        cooldownMs: params.cooldownMs,
        ...(markedRow !== undefined
          ? {
              unlessDeliveryMarked: {
                rowId: markedRow,
                onMarked: () => {
                  markedAtNotice = true;
                },
              },
            }
          : {}),
        base,
      });
    let noticeClaimed = await claimNotice();
    if (!noticeClaimed && opened) {
      const rows = await runScopedOn(base, sysCtx(tenantId), (db) =>
        db.conversation.count({
          where: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: conversationId,
          },
        }),
      );
      noticeClaimed = rows === 0 || (await claimNotice());
    }
    if (markedAtNotice) return "not-lost";
    if (!noticeClaimed) {
      return "coalesced";
    }
    await client.sendPrivateNote(
      conversationId,
      noteText(sanitizeErrorMessage(params.error), opened),
    );
    return "posted";
  } catch (err) {
    logger.warn(
      "conversations: failed-turn note not posted (conv=%s): %s",
      String(conversationId),
      err instanceof Error ? err.message : String(err),
    );
    return "failed";
  }
}
