import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { chatwootThreadId, contactInboxThreadId } from "@/graph/checkpointer";
import { armIngest } from "@/graph/ingest-job";
import { resetLandedAfter } from "@/graph/reset-episode";
import { DEFAULT_TIMEZONE } from "@/graph/time";
import { isUniqueViolation } from "@/lib/pg-error";
import { isDraining } from "@/lib/shutdown";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { clipText, makeStorable } from "@/lib/text";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { owedDedupeKeys } from "@/modules/availability/resume";
import {
  deliveryRecoveryDedupeKey,
  WHATSAPP_RECOVERY_AGE_MS,
} from "@/modules/chatwoot/constants";
import {
  inDeliverySlot,
  leaveDeliverySlot,
  retakeDeliverySlot,
} from "@/modules/chatwoot/delivery-slot";
import {
  type ChatwootMessageRow,
  maxIncomingId,
} from "@/modules/chatwoot/messages";
import { debounceDedupeKey } from "@/modules/debounce/service";
import type { ReplyInitiator } from "@/modules/debounce/watermark";
import { readMemoryConfig } from "@/modules/memory/settings";
import {
  type ActionRun,
  type ActionToolRunner,
  actionReplyText,
  runActionTool,
  runActionWithRetry,
} from "./action";
import { TapNotStarted, takeActionCall, tryActionCall } from "./action-limit";
import type {
  ProactiveConversationActions,
  ProactiveTapSignal,
  TapConversation,
} from "./channel";
import { chatwootConversationActions, chatwootTapOf } from "./chatwoot-channel";
import {
  optionForTap,
  optionKey,
  PROACTIVE_TAP_SEND_ID_PREFIX,
  type ProactiveActionBehavior,
  readProactiveOptions,
  renderActionArgs,
  SENT_STATUSES,
} from "./definition";
import { renderTapRecord, type TapRecordInput } from "./record";
import {
  CLAIMED_TAP_SELECT,
  holdTap,
  newTapClaim,
  takeOverTap,
  tapAbandoned,
} from "./tap-claim";

// A customer's tap on an option of a proactive message (docs/proactive-messages.md), decided before
// any model: whether the incoming message is a tap on a dispatch of ours inside its answer window, and
// then either the option's fixed action (no turn) or a record for the agent, whose turn goes on.

// What the caller does with the message. `none`: not a tap this module answers for, an ordinary
// message. `agent`: a tap on an option left to the agent, whose record is queued; the turn goes on.
// `consumed`: a fixed action answered it (or another delivery of the same message is answering it),
// and no turn runs for it.
export type TapVerdict = "none" | "agent" | "consumed";

export interface TapDeps {
  now?: () => Date;
  actions?: (p: {
    tenantId: bigint;
    agentId: bigint;
  }) => ProactiveConversationActions;
  runTool?: ActionToolRunner;
  arm?: typeof armIngest;
  // The pause between two calls of a retried action. With `now`, the clock the retry's window reads.
  sleep?: (ms: number) => Promise<void>;
  // True once the process is shutting down (default: the drain has begun). The retries end there, and
  // the tap finishes with its last failure before the process exits.
  stopping?: () => boolean;
  // Takes the tapped message out of any reply (the debounce's dispensal), called the moment the tap is
  // known to be a fixed action and before anything external runs: a flush that re-reads the open
  // messages meanwhile must not hand it to a model turn.
  dispense?: () => Promise<void>;
  // Another delivery of this message is running the tap's action right now: that one settles the message,
  // and closing its delivery from here would leave no recovery if its process died.
  onRunningElsewhere?: () => void;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function plainObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

// The dispatch, option and conversation a tap answers, or null when it is an ordinary message
// (docs/proactive-messages.md, "Recognizing a tap").
async function resolveTap(p: {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  base: PrismaClient;
  now: Date;
  // The option it names, whether or not the answer window is still open (`open` says which).
  anyTime?: boolean;
}) {
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(p.base, sysCtx(p.tenantId), fn);
  const dispatch = await scoped((db) =>
    db.proactiveDispatch.findFirst({
      where: {
        chatwootInstanceId: p.conversation.chatwootInstanceId,
        chatwootMessageId: p.tap.inReplyTo,
        status: { in: SENT_STATUSES },
      },
      select: {
        id: true,
        chatwootConversationId: true,
        answerUntil: true,
        sentAt: true,
        inboundDeliveryId: true,
        definition: {
          select: {
            name: true,
            key: true,
            options: true,
            inboxId: true,
            agent: {
              select: {
                id: true,
                enabled: true,
                mode: true,
                settings: true,
                businessHoursId: true,
              },
            },
            inbox: { select: { agentId: true } },
          },
        },
      },
    }),
  );
  if (!dispatch?.definition) return null;
  if (dispatch.chatwootConversationId !== p.conversation.chatwootConversationId)
    return null;
  // Past the answer window the tap is an ordinary message: the record the agent reads says until when
  // a reply counts as an answer, and an action long after it would act on a stale offer.
  if (!dispatch.answerUntil) return null;
  // Except the end of a run that began inside it and nobody finished.
  const open = p.now <= dispatch.answerUntil;
  const underway = () =>
    scoped(async (db) => {
      const own = await db.proactiveTap.findFirst({
        where: {
          chatwootInstanceId: p.conversation.chatwootInstanceId,
          chatwootMessageId: p.tap.messageId,
          outcome: "running",
        },
        select: { id: true },
      });
      return own !== null;
    });
  if (!open && p.anyTime !== true && !(await underway())) return null;
  const def = dispatch.definition;
  const option = optionForTap(
    readProactiveOptions(def.options),
    p.tap.buttonId,
  );
  if (!option) return null;
  const agent = def.agent;
  if (!agent.enabled || isMonitoring(agent.mode)) return null;
  // The definition's inbox, still this agent's: a definition moved off it, or an inbox rebound to
  // another agent, no longer answers for taps there.
  if (def.inboxId === null || def.inbox?.agentId !== agent.id) return null;

  const conv = await scoped((db) =>
    db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: p.tenantId,
          chatwootInstanceId: p.conversation.chatwootInstanceId,
          chatwootConversationId: p.conversation.chatwootConversationId,
        },
      },
      select: {
        inboxId: true,
        contactInboxId: true,
        testActivatedAt: true,
        assigneeType: true,
        resetAtMessageId: true,
      },
    }),
  );
  if (!conv) return null;
  // The conversation is on the inbox the definition sends from.
  if (conv.inboxId !== def.inboxId) return null;
  // A tap from before a `/reset` belongs to the episode it closed: no action for it, however late its
  // delivery is read. Except the run a later tap on the button, made after the `/reset`, waits for.
  if (resetLandedAfter(p.tap.messageId, conv.resetAtMessageId)) {
    const waited =
      (await underway()) &&
      (await scoped((db) =>
        tapWaiting(db, {
          dispatchId: dispatch.id,
          optionText: option.text,
          afterMessageId: conv.resetAtMessageId as number,
        }),
      )) !== null;
    if (!waited) return null;
  }
  // The same gate the rest of a test agent answers by: a conversation not under test is not served.
  if (isTestSilenced(agent.mode, conv.testActivatedAt)) return null;
  return {
    dispatch: {
      ...dispatch,
      answerUntil: dispatch.answerUntil,
      definition: def,
    },
    option,
    conv,
    open,
  };
}

// The newest tap on the same button made after a message, which found the first one's action still
// running and sent nothing: whoever ends that run answers it.
async function tapWaiting(
  db: ScopedDb,
  p: { dispatchId: bigint; optionText: string; afterMessageId: number },
): Promise<number | null> {
  const later = await db.proactiveTap.findMany({
    where: {
      dispatchId: p.dispatchId,
      behavior: "action",
      runKey: null,
      chatwootMessageId: { gt: p.afterMessageId },
    },
    orderBy: { chatwootMessageId: "desc" },
    select: { chatwootMessageId: true, optionText: true },
  });
  const key = optionKey(p.optionText);
  return (
    later.find((t) => optionKey(t.optionText) === key)?.chatwootMessageId ??
    null
  );
}

// The messages on a page that are a fixed action's to answer: its tap has a row, or its delivery may
// still run it. No turn reads them as text nor waits for them, and a turn's settlement leaves them
// out, since it would close a lost delivery its recovery still has to run. A tap already handed to
// the agent stays the agent's, whatever the option says now, and so does one no delivery will run any
// more, unless the customer tapped the same message again since: that is their last word, for as long
// as the messages are read. An operator's click answers over an action that ran.
export async function fixedActionTaps(p: {
  tenantId: bigint;
  conversation: TapConversation;
  page: readonly ChatwootMessageRow[];
  // Every message the caller read, when `page` is a part of them: a later tap may be outside the part.
  seen?: readonly ChatwootMessageRow[];
  initiatedBy: ReplyInitiator;
  base: PrismaClient;
}): Promise<Set<number>> {
  const ids = new Set<number>();
  const seen = [...p.page, ...(p.seen ?? [])];
  const now = new Date();
  const byOperator = p.initiatedBy === "operator";
  const { chatwootInstanceId, chatwootConversationId } = p.conversation;
  for (const row of p.page) {
    const tap = chatwootTapOf(row);
    if (tap === null) continue;
    const { handled, mayRun } = await runScopedOn(
      p.base,
      sysCtx(p.tenantId),
      async (db) => ({
        handled: await db.proactiveTap.findFirst({
          where: { chatwootInstanceId, chatwootMessageId: row.id },
          select: { behavior: true },
        }),
        mayRun: await deliveryMayRun(db, {
          tenantId: p.tenantId,
          chatwootInstanceId,
          chatwootConversationId,
          messageId: row.id,
          sentAt: row.createdAt ?? now,
          now,
        }),
      }),
    );
    if (handled) {
      if (handled.behavior === "action" && !byOperator) ids.add(row.id);
      continue;
    }
    const target = await resolveTap({ ...p, tap, now, anyTime: true });
    if (target?.option.behavior.type !== "action") continue;
    // Past the window a delivery hands the tap to the agent, so only the later tap leaves it out.
    if (
      (mayRun && target.open) ||
      seen.some(
        (m) =>
          m.id > row.id &&
          !m.imported &&
          chatwootTapOf(m)?.inReplyTo === tap.inReplyTo,
      ) ||
      (await replacedTap({ ...p, tap, target }))
    )
      ids.add(row.id);
  }
  return ids;
}

// Whether a later tap on the same dispatch was handled: the choice this one made was taken back.
async function replacedTap(p: {
  tenantId: bigint;
  tap: ProactiveTapSignal;
  target: { dispatch: { id: bigint } };
  base: PrismaClient;
}): Promise<boolean> {
  const later = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.findFirst({
      where: {
        dispatchId: p.target.dispatch.id,
        chatwootMessageId: { gt: p.tap.messageId },
      },
      select: { id: true },
    }),
  );
  return later !== null;
}

// The customer's newest choice on this dispatch, written as its tap arrives.
async function noteChoice(p: {
  tenantId: bigint;
  dispatchId: bigint;
  messageId: number;
  optionText: string;
  base: PrismaClient;
}): Promise<void> {
  await runScopedOn(
    p.base,
    sysCtx(p.tenantId),
    (db) => db.$executeRaw`
      UPDATE "proactive_dispatches"
         SET "last_tap_message_id" = ${p.messageId},
             "last_tap_option" = ${p.optionText}
       WHERE "id" = ${p.dispatchId}
         AND ("last_tap_message_id" IS NULL
              OR "last_tap_message_id" < ${p.messageId})`,
  );
}

// Whether the customer's last tap on this dispatch is on another option. This one noted itself when it
// arrived, so the last is this tap or a newer one. A repeat of the same button, or a return to it, leaves
// this choice standing. Throws when it cannot be read.
async function choseAnother(
  db: ScopedDb,
  p: { dispatchId: bigint; optionText: string },
): Promise<boolean> {
  const noted = await db.proactiveDispatch.findUnique({
    where: { id: p.dispatchId },
    select: { lastTapMessageId: true, lastTapOption: true },
  });
  // A process of an earlier release writes the tap's row alone.
  const row = await db.proactiveTap.findFirst({
    where: { dispatchId: p.dispatchId },
    orderBy: { chatwootMessageId: "desc" },
    select: { chatwootMessageId: true, optionText: true },
  });
  const last =
    row && row.chatwootMessageId > (noted?.lastTapMessageId ?? 0)
      ? row.optionText
      : noted?.lastTapOption;
  return last != null && optionKey(last) !== optionKey(p.optionText);
}

// Whether every message the receiver recorded after this one, up to the newest the mirror holds, was
// a tap its fixed action took: none of them has a turn coming that would answer the conversation.
export async function onlyActionsSince(p: {
  tenantId: bigint;
  conversation: TapConversation;
  messageId: number;
  newest: number;
  base: PrismaClient;
}): Promise<boolean> {
  const { chatwootInstanceId, chatwootConversationId } = p.conversation;
  const range = { gt: p.messageId, lte: p.newest };
  const [received, taken] = await runScopedOn(
    p.base,
    sysCtx(p.tenantId),
    async (db) => [
      await db.chatwootWebhookDelivery.findMany({
        where: {
          chatwootInstanceId,
          conversationId: chatwootConversationId,
          event: "message_created",
          inboundMessageId: range,
        },
        select: { inboundMessageId: true },
      }),
      await db.proactiveTap.findMany({
        where: {
          chatwootInstanceId,
          chatwootMessageId: range,
          behavior: "action",
        },
        select: { chatwootMessageId: true },
      }),
    ],
  );
  const taps = new Set(taken.map((t) => t.chatwootMessageId));
  return (
    taps.has(p.newest) &&
    received.every(
      (d) => d.inboundMessageId !== null && taps.has(d.inboundMessageId),
    )
  );
}

// Whether the conversation, closed now, was closed by the action of a tap after this message: the
// closing is then the option's own step, and says nothing about what the customer wrote before it. Not
// when the customer wrote again after that closing: they reopened it, and somebody else closed it.
export async function closedByAction(p: {
  tenantId: bigint;
  conversation: TapConversation;
  messageId: number;
  base: PrismaClient;
}): Promise<boolean> {
  return runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
    const closing = await db.proactiveTap.findFirst({
      where: {
        chatwootMessageId: { gt: p.messageId },
        closedAt: { not: null },
        dispatch: p.conversation,
      },
      orderBy: { closedAt: "desc" },
      select: { closedAt: true, chatwootMessageId: true },
    });
    if (!closing?.closedAt) return false;
    const reopened = await db.chatwootWebhookDelivery.findFirst({
      where: {
        chatwootInstanceId: p.conversation.chatwootInstanceId,
        conversationId: p.conversation.chatwootConversationId,
        event: "message_created",
        inboundMessageId: { gt: closing.chatwootMessageId },
        receivedAt: { gt: closing.closedAt },
      },
      select: { id: true },
    });
    return reopened === null;
  });
}

// Whether the customer changed the choice this tap made: a later tap on the same message was handled,
// so what that one got is the answer to both. The same button counts, since its text answers this one.
export async function answeredByLaterTap(p: {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  base: PrismaClient;
}): Promise<boolean> {
  const later = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.findFirst({
      where: {
        chatwootMessageId: { gt: p.tap.messageId },
        outcome: { in: ["succeeded", "failed", "repeated"] },
        // The text reached the customer: a tap whose answer did not answers nothing.
        OR: [{ replyText: { not: null } }, { sensitive: true }],
        dispatch: { ...p.conversation, chatwootMessageId: p.tap.inReplyTo },
      },
      select: { id: true },
    }),
  );
  return later !== null;
}

// Whether a delivery of this message to the responder can still reach its tap: one on its way or
// running, or a lost one with a recovery ahead, inside the age the recovery answers at. One that is
// over decided already, and with none on record the message's own age stands for it.
async function deliveryMayRun(
  db: ScopedDb,
  p: {
    tenantId: bigint;
    chatwootInstanceId: bigint;
    chatwootConversationId: number;
    messageId: number;
    sentAt: Date;
    now: Date;
  },
): Promise<boolean> {
  const oldest = p.now.getTime() - WHATSAPP_RECOVERY_AGE_MS;
  const deliveries = await db.chatwootWebhookDelivery.findMany({
    where: {
      chatwootInstanceId: p.chatwootInstanceId,
      conversationId: p.chatwootConversationId,
      inboundMessageId: p.messageId,
      event: "message_created",
      OR: [{ routeObserved: false }, { routeObserved: null }],
    },
    select: {
      id: true,
      status: true,
      receivedAt: true,
      owesMemoryOnly: true,
    },
  });
  const sentInTime = p.sentAt.getTime() >= oldest;
  if (deliveries.length === 0) return sentInTime;
  if (deliveries.some((d) => d.status === "PROCESSED")) return false;
  // One that owes memory only has a recovery with no such age, and it asks about the tap too.
  const inTime = deliveries.filter(
    (d) =>
      d.owesMemoryOnly === true ||
      (d.receivedAt.getTime() >= oldest && (d.status !== "DEAD" || sentInTime)),
  );
  if (inTime.some((d) => d.status !== "DEAD")) return true;
  return recoveryAhead(db, p.tenantId, inTime);
}

async function recoveryAhead(
  db: ScopedDb,
  tenantId: bigint,
  deliveries: readonly { id: bigint }[],
): Promise<boolean> {
  const job = await db.schedulerJob.findFirst({
    where: {
      tenantId,
      kind: "DELIVERY_RECOVERY",
      dedupeKey: { in: deliveries.map((d) => deliveryRecoveryDedupeKey(d.id)) },
      status: { in: ["PENDING", "CLAIMED"] },
    },
    select: { id: true },
  });
  return job !== null;
}

// Whether another message of the customer's still has its answer coming: its delivery on the way or
// running, a flush or the answer at the opening armed or running, or a recovery ahead. The deliveries are read first, since one
// that arms a flush ends only after arming it. A read that fails counts as yes.
async function answerComing(p: {
  tenantId: bigint;
  conversation: TapConversation;
  messageIds: number[];
  base: PrismaClient;
}): Promise<boolean> {
  const { chatwootInstanceId, chatwootConversationId } = p.conversation;
  try {
    return await runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
      const open = await db.chatwootWebhookDelivery.findMany({
        where: {
          chatwootInstanceId,
          conversationId: chatwootConversationId,
          event: "message_created",
          inboundMessageId: { notIn: p.messageIds },
          status: { in: ["PENDING", "PROCESSING", "DEAD"] },
          OR: [{ routeObserved: false }, { routeObserved: null }],
        },
        select: { id: true, status: true },
      });
      if (open.some((d) => d.status !== "DEAD")) return true;
      const threadId = chatwootThreadId(
        p.tenantId,
        chatwootInstanceId,
        chatwootConversationId,
      );
      const turn = await db.schedulerJob.findFirst({
        where: {
          tenantId: p.tenantId,
          OR: [
            { kind: "DEBOUNCE", dedupeKey: debounceDedupeKey(threadId) },
            {
              kind: "RESUME_AT_OPENING",
              dedupeKey: { in: owedDedupeKeys(threadId) },
            },
          ],
          status: { in: ["PENDING", "CLAIMED"] },
        },
        select: { id: true },
      });
      return turn !== null || (await recoveryAhead(db, p.tenantId, open));
    });
  } catch (err) {
    logger.warn(
      { err, conversation: chatwootConversationId },
      "proactive message: could not read whether an answer is still coming; the closing is skipped",
    );
    return true;
  }
}

// The newest customer message above this one that settles it, or this one's id when there is none. A tap
// on a fixed action runs no turn, so it answers nothing the customer wrote before it, except an earlier
// tap on the same message: the later choice replaces that one.
export async function newestAnswering(p: {
  tenantId: bigint;
  conversation: TapConversation;
  page: readonly ChatwootMessageRow[];
  messageId: number;
  base: PrismaClient;
}): Promise<number> {
  const later = p.page.filter((m) => m.id > p.messageId);
  const taps = await fixedActionTaps({
    ...p,
    page: later,
    seen: p.page,
    initiatedBy: "automatic",
  });
  const own = chatwootTapOf(p.page.find((m) => m.id === p.messageId) ?? null);
  return maxIncomingId(
    later.filter(
      (m) =>
        !taps.has(m.id) ||
        (own !== null && chatwootTapOf(m)?.inReplyTo === own.inReplyTo),
    ),
    p.messageId,
  );
}

interface Standing {
  // The customer's message the run answers now: the tap itself or, once a `/reset` closed the episode the
  // tap belongs to, the later tap on the same button that waits for this run. Null when it answers none.
  answers: number | null;
}

// Whether the agent still answers this tap: not once a `/reset` closed the episode it belongs to (unless
// the customer tapped the same button again after it), or the agent was switched off, moved to
// monitoring or taken off the inbox.
async function readStanding(
  db: ScopedDb,
  p: TapStanding,
): Promise<Standing["answers"]> {
  const agent = await db.agent.findUnique({
    where: { id: p.agentId },
    select: { enabled: true, mode: true },
  });
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: p.tenantId,
        ...p.conversation,
      },
    },
    select: {
      resetAtMessageId: true,
      testActivatedAt: true,
      inbox: { select: { agentId: true } },
    },
  });
  if (
    agent?.enabled !== true ||
    isMonitoring(agent.mode) ||
    conv === null ||
    conv.inbox?.agentId !== p.agentId ||
    isTestSilenced(agent.mode, conv.testActivatedAt)
  )
    return null;
  if (!resetLandedAfter(p.messageId, conv.resetAtMessageId)) return p.messageId;
  return tapWaiting(db, {
    dispatchId: p.dispatchId,
    optionText: p.optionText,
    afterMessageId: conv.resetAtMessageId as number,
  });
}

interface TapStanding {
  tenantId: bigint;
  agentId: bigint;
  conversation: TapConversation;
  messageId: number;
  dispatchId: bigint;
  optionText: string;
}

// `readStanding` asked before every write on the conversation, since the tool can run for a minute. A
// read that fails lets the write go: the customer is waiting for an answer nothing else will give.
function tapStands(
  p: TapStanding & { base: PrismaClient; standing: Standing },
): () => Promise<boolean> {
  return async () => {
    try {
      p.standing.answers = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
        readStanding(db, p),
      );
      return p.standing.answers !== null;
    } catch (err) {
      logger.warn(
        { err, conversation: p.conversation.chatwootConversationId },
        "proactive message: could not read whether the agent still answers a tap; going on",
      );
      return true;
    }
  };
}

// Whether a proactive message of ours on this conversation can still be tapped, or has a tap whose run was
// not ended, which its recovery ends after the window too: the cheap question a caller with no page asks
// before it reads one.
export async function hasOpenDispatch(p: {
  tenantId: bigint;
  conversation: TapConversation;
  base: PrismaClient;
}): Promise<boolean> {
  const open = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveDispatch.findFirst({
      where: {
        ...p.conversation,
        status: { in: SENT_STATUSES },
        OR: [
          { answerUntil: { gt: new Date() } },
          { taps: { some: { outcome: "running" } } },
        ],
      },
      select: { id: true },
    }),
  );
  return open !== null;
}

// Whether a tap the customer wrote past still owes its fixed action, asked by the recovery before it
// gives up on it. `unstarted`: no route reached it. `cut_short`: its run was left by a process that is
// gone, and what it owes is the end of that run. Null when it owes nothing, a run under way included.
export async function owesFixedAction(p: {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  // The delivery being recovered.
  deliveryRowId?: bigint | null;
  base: PrismaClient;
  now: Date;
}): Promise<"unstarted" | "cut_short" | null> {
  const target = await resolveTap(p);
  if (target?.option.behavior.type !== "action") return null;
  return runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
    const row = await db.proactiveTap.findFirst({
      where: {
        chatwootInstanceId: p.conversation.chatwootInstanceId,
        chatwootMessageId: p.tap.messageId,
      },
      select: CLAIMED_TAP_SELECT,
    });
    if (row === null) return "unstarted";
    return (await tapAbandoned(db, row, p.deliveryRowId)) ? "cut_short" : null;
  });
}

// Whether two taps name the same button of a message.
export function sameButton(
  a: ProactiveTapSignal,
  b: ProactiveTapSignal,
): boolean {
  return (
    a.inReplyTo === b.inReplyTo &&
    optionKey(a.buttonId) === optionKey(b.buttonId)
  );
}

interface TapParams {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  // The delivery itself says a person holds the conversation (its `meta.assignee_type`). The mirror
  // may not know it yet: an existing row does not take an incoming message's assignee snapshot.
  heldByPerson?: boolean;
  // The customer wrote again after this tap: the conversation is about something else by now, and
  // the action does not close it.
  passed?: boolean;
  // The delivery that brought it, when there is one on the ledger.
  deliveryRowId?: bigint | null;
  base?: PrismaClient;
  deps?: TapDeps;
}

type TapTarget = NonNullable<Awaited<ReturnType<typeof resolveTap>>>;

// A fixed action leaves the delivery's slot while its tool runs, its retries' pauses included: a
// business system that is down would otherwise hold the slots every other conversation is answered
// from. What bounds its calls then is their own limit (./action-limit.ts), and the slot is taken back
// before anything is written on the conversation. Throws `TapNotStarted`, with nothing recorded, when
// the process stops before the first call's turn came. A tap the recovery runs holds no such slot and
// waits for no turn: it would wait holding the scheduler's, and those are few enough to bound it.
export async function handleProactiveTap(p: TapParams): Promise<TapVerdict> {
  const base = p.base ?? basePrisma;
  const now = p.deps?.now ?? (() => new Date());
  let target = await resolveTap({ ...p, base, now: now() });
  // Before the wait for a turn: a run of another option that fails meanwhile gives way to this one.
  if (target)
    await noteChoice({
      base,
      tenantId: p.tenantId,
      dispatchId: target.dispatch.id,
      messageId: p.tap.messageId,
      optionText: target.option.text,
    });
  if (target?.option.behavior.type !== "action")
    return target ? answerTap(p, target, null) : "none";
  const queued = inDeliverySlot();
  leaveDeliverySlot();
  let turn = tryActionCall(p.deps?.stopping);
  if (!turn && queued) {
    turn = await takeActionCall(p.deps?.stopping);
    if (!turn) throw new TapNotStarted();
    // The wait can be long: what held before it (the window, no `/reset`, the agent on) is asked again.
    target = await resolveTap({ ...p, base, now: now() }).catch((err) => {
      turn?.();
      throw err;
    });
  }
  try {
    if (target?.option.behavior.type !== "action") {
      await retakeDeliverySlot();
      return target ? await answerTap(p, target, null) : "none";
    }
    return await answerTap(p, target, turn);
  } finally {
    turn?.();
    await retakeDeliverySlot();
  }
}

async function answerTap(
  p: TapParams,
  target: TapTarget,
  // The turn for the tool's first call, already taken; null for an option left to the agent.
  firstTurn: (() => void) | null,
): Promise<TapVerdict> {
  const base = p.base ?? basePrisma;
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(base, sysCtx(p.tenantId), fn);

  const { dispatch, option } = target;
  const def = dispatch.definition;
  const agent = def.agent;
  const data = dispatch.inboundDeliveryId
    ? plainObject(
        plainObject(
          (
            await scoped((db) =>
              db.inboundDelivery.findUnique({
                where: { id: dispatch.inboundDeliveryId as bigint },
                select: { payload: true },
              }),
            )
          )?.payload,
        ).data,
      )
    : {};
  const timezone = await scoped(async (db) => {
    if (agent.businessHoursId === null) return DEFAULT_TIMEZONE;
    const bh = await db.businessHours.findUnique({
      where: { id: agent.businessHoursId },
      select: { timezone: true },
    });
    return bh?.timezone || DEFAULT_TIMEZONE;
  });

  const behavior = option.behavior.type;
  // The button, not its position: a template edited after the send can give the index to another one.
  const runKey = `${dispatch.id}:${optionKey(option.text)}`;
  const claim = newTapClaim();
  const insert = async (
    key: string | null,
    gone = false,
  ): Promise<bigint | null> => {
    try {
      const row = await scoped((db) =>
        db.proactiveTap.create({
          data: {
            tenantId: p.tenantId,
            dispatchId: dispatch.id,
            chatwootInstanceId: p.conversation.chatwootInstanceId,
            chatwootMessageId: p.tap.messageId,
            optionIndex: option.index,
            optionText: option.text,
            behavior,
            runKey: key,
            outcome: behavior === "agent" ? "agent" : "running",
            ...(behavior === "agent" ? {} : claim),
            // Ended from the start: left `running`, a stop here would hand it to a recovery that resends.
            ...(gone
              ? { outcome: "failed", detail: NOT_RUN, finishedAt: new Date() }
              : {}),
          },
          select: { id: true },
        }),
      );
      return row.id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      return null;
    }
  };
  const release =
    behavior === "action"
      ? holdTap({
          chatwootInstanceId: p.conversation.chatwootInstanceId,
          chatwootMessageId: p.tap.messageId,
        })
      : () => {};
  try {
    // The customer already chose another option, while this tap waited for its call's turn or because it
    // was delivered late: the action is not run. The row goes in without the key, so a tap that comes back
    // to this option still runs it.
    const gone =
      behavior === "action" &&
      (await scoped((db) =>
        choseAnother(db, { dispatchId: dispatch.id, optionText: option.text }),
      ));
    // The row and the claim that lets it run in one write: apart, a stop between them leaves a row that
    // every later delivery of this message takes as answered. Refused with the key, either the option
    // already ran for this dispatch, and the row goes in without it, or this message has its row.
    const claimed =
      behavior === "action" && !gone ? await insert(runKey) : null;
    const tapId = claimed ?? (await insert(null, gone));
    if (tapId !== null)
      return await runTap(p, target, {
        firstTurn,
        data,
        timezone,
        runKey,
        gone,
        held: {
          id: tapId,
          claimedAt: claim.claimedAt,
          owner: claimed !== null,
        },
      });
    if (behavior === "agent") return "agent";
  } finally {
    release();
  }
  // Another delivery of this same message (Chatwoot sends one per bot route) took it: its route answers
  // it, and this one stays out of the way. Unless the process that took it is gone, and nobody will.
  let releaseLeft: (() => void) | undefined;
  const left = await scoped(async (db) => {
    const row = await db.proactiveTap.findFirst({
      where: {
        chatwootInstanceId: p.conversation.chatwootInstanceId,
        chatwootMessageId: p.tap.messageId,
      },
      select: { ...CLAIMED_TAP_SELECT, ...CUT_RUN_SELECT, runKey: true },
    });
    if (row === null || !(await tapAbandoned(db, row, p.deliveryRowId))) {
      if (row?.outcome === "running") p.deps?.onRunningElsewhere?.();
      return null;
    }
    releaseLeft = holdTap(row);
    const claimedAt = await takeOverTap(db, row);
    if (claimedAt === null) {
      p.deps?.onRunningElsewhere?.();
      return null;
    }
    return { row, claimedAt };
  }).catch((err) => {
    // The commit itself may fail, after everything above went well: held on, the row would look like a run
    // of this process to every later attempt.
    releaseLeft?.();
    throw err;
  });
  if (left === null) {
    releaseLeft?.();
    return "consumed";
  }
  try {
    return await runTap(p, target, {
      firstTurn,
      data,
      timezone,
      runKey,
      held: {
        id: left.row.id,
        claimedAt: left.claimedAt,
        owner: left.row.runKey !== null,
      },
      cut: left.row,
    });
  } finally {
    releaseLeft?.();
  }
}

// What a run left behind by a process that is gone had already written.
const CUT_RUN_SELECT = {
  ranOk: true,
  toolName: true,
  sensitive: true,
  detail: true,
  answerText: true,
  answerSendId: true,
  closedAt: true,
  gaveWayAt: true,
} as const;

type CutRun = {
  chatwootMessageId: number;
  ranOk: boolean | null;
  toolName: string | null;
  sensitive: boolean;
  detail: string | null;
  answerText: string | null;
  answerSendId: string | null;
  closedAt: Date | null;
  gaveWayAt: Date | null;
};

// A run of the option's action, as its row and what follows need it.
interface TapRun {
  ok: boolean;
  toolName: string;
  sensitive: boolean;
  detail: string | null;
  attempts?: number;
  // What the customer is told, what a later tap resends, and what the row says they received.
  replyText: string;
  answerText: string;
  keptText: string | null;
}

const NOT_RUN =
  "not run: the customer chose another option of the same message first";

const CUT_SHORT =
  "the process stopped before the action's answer was known; it was not run again";

// Runs the tap whose row this process holds. `cut` is what a run whose process is gone left on the row:
// that run is ended here, and its tool is not called again.
async function runTap(
  p: TapParams,
  target: TapTarget,
  t: {
    firstTurn: (() => void) | null;
    data: Record<string, unknown>;
    timezone: string;
    runKey: string;
    held: HeldTap;
    cut?: CutRun;
    // Not to be run: another option was chosen before its first call.
    gone?: boolean;
  },
): Promise<TapVerdict> {
  const base = p.base ?? basePrisma;
  const now = p.deps?.now ?? (() => new Date());
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(base, sysCtx(p.tenantId), fn);
  const { dispatch, option, conv } = target;
  const def = dispatch.definition;
  const agent = def.agent;
  const { firstTurn, data, timezone } = t;
  // After the row, not before: a stop between the two would leave a tap no action ran closed to the
  // agent as well.
  if (option.behavior.type === "action") await p.deps?.dispense?.();

  // Whether the record carries a sensitive tool's run: set once the run says so (or, for a repeated
  // tap, once the first run's row does).
  let sensitive = false;
  const record = (
    outcome: TapRecordInput["outcome"],
    messageId: number = p.tap.messageId,
  ) =>
    armTapRecord({
      base,
      tenantId: p.tenantId,
      conversation: p.conversation,
      contactInboxId: conv.contactInboxId,
      agent,
      dispatchId: dispatch.id,
      answerUntil: dispatch.answerUntil as Date,
      messageId,
      at: now(),
      sensitive,
      text: renderTapRecord({
        name: def.name,
        key: def.key,
        optionText: option.text,
        sentAt: dispatch.sentAt,
        timezone,
        data,
        outcome,
      }),
      arm: p.deps?.arm,
    });

  if (option.behavior.type === "agent") {
    await record({ kind: "agent" });
    return "agent";
  }

  const action = option.behavior;
  if (t.gone) {
    await record({
      kind: "action",
      toolName: `${action.tool.kind}:${action.tool.id}`,
      result: "failed",
      detail: NOT_RUN,
      replyText: null,
    });
    return "consumed";
  }
  const actions = (p.deps?.actions ?? defaultActions(base))({
    tenantId: p.tenantId,
    agentId: agent.id,
  });
  const standing: Standing = { answers: p.tap.messageId };
  const standingOf = {
    tenantId: p.tenantId,
    agentId: agent.id,
    conversation: p.conversation,
    messageId: p.tap.messageId,
    dispatchId: dispatch.id,
    optionText: option.text,
  };
  const stands = tapStands({ ...standingOf, base, standing });
  // Whether a failure still has somebody waiting for it: once a later tap chose another option, its text,
  // its steps and its next call would run over that choice.
  const replaced = (unread: boolean): Promise<boolean> =>
    scoped((db) => choseAnother(db, standingOf)).catch((err) => {
      logger.warn(
        { err, conversation: p.conversation.chatwootConversationId },
        "proactive message: could not read whether the customer chose another option since a tap",
      );
      return unread;
    });

  // From the tool's end on, the same for the run made here and for one a stopped process left: the text,
  // the steps and the row. Answers whether the text went out here, or was already in the conversation.
  const conclude = async (
    held: HeldTap,
    // The tapped message of the row, which is not this one when a later tap ends an earlier one's run.
    tapped: number,
    run: TapRun,
    cut: CutRun | null,
  ): Promise<ReplyFate | "landed" | "lost"> => {
    // Every write asks that the row is still this run's: another process may have taken it for dead.
    const write = (
      db: ScopedDb,
      values: Prisma.ProactiveTapUpdateManyMutationInput,
    ) =>
      db.proactiveTap.updateMany({
        where: { id: held.id, outcome: "running", claimedAt: held.claimedAt },
        data: values,
      });
    const outcome = {
      ranOk: run.ok,
      toolName: run.toolName,
      sensitive: run.sensitive,
      detail: run.detail,
      answerText: run.answerText,
    };
    // Whether this failure left its text or steps out for another option.
    let gaveWay = false;
    let fate: ReplyFate | "landed" = "replaced";
    let effects: Awaited<ReturnType<typeof afterRun>> = {
      done: [],
      closed: false,
    };
    const detailOf = (fate: ReplyFate | "landed") =>
      withFate(run.detail, gaveWay ? "replaced" : fate);
    const ended = (fate: ReplyFate | "landed", closedAt: Date | null) => ({
      ...outcome,
      outcome: run.ok ? "succeeded" : "failed",
      detail: detailOf(fate),
      gaveWayAt: gaveWay ? now() : null,
      replyText: fate === "sent" || fate === "landed" ? run.keptText : null,
      closedAt,
      finishedAt: now(),
    });
    const tell = (fate: ReplyFate | "landed", effects: string[]) =>
      record(
        {
          kind: "action",
          toolName: run.toolName,
          result: run.ok ? "succeeded" : "failed",
          ...(run.attempts === undefined ? {} : { attempts: run.attempts }),
          detail:
            [detailOf(fate), ...effects].filter(Boolean).join("\n") || null,
          replyText:
            fate === "sent" || fate === "landed" ? run.replyText : null,
        },
        // A record of a tap from before the `/reset` is not written into the memory it cleared, so it
        // goes in as the later tap's, which is the one the text answers. So does a run taken back, whose
        // own record already said it gave way.
        tapped === p.tap.messageId
          ? (standing.answers ?? tapped)
          : resetLandedAfter(tapped, conv.resetAtMessageId) || cut?.gaveWayAt
            ? p.tap.messageId
            : tapped,
      );

    // Writes the end, or answers false when it gave way and the customer has come back since. Decided with
    // the row locked: a tap that comes back after this finds the end written and takes the run over.
    const finish = (): Promise<boolean> =>
      // Once more on a failure: a row left `running` holds every later tap on this option to a wait.
      twice(
        () =>
          scoped(async (db) => {
            if (gaveWay) {
              await lockTap(db, held.id);
              if (!(await choseAnother(db, standingOf))) return false;
            }
            await write(
              db,
              ended(fate, effects.closed ? now() : (cut?.closedAt ?? null)),
            );
            return true;
          }),
        "a tap's outcome could not be written",
        p.conversation,
      );

    // How the run ended, before anything of it leaves: a process that stops from here on is ended by
    // another one with this same answer. A write the database will not take does not hold the customer's.
    // The id a cut run wrote is kept, so whichever copy landed is found by it.
    const sendId =
      cut?.answerSendId ??
      `${PROACTIVE_TAP_SEND_ID_PREFIX}${held.id}:${randomUUID()}`;
    const kept = await twice(
      () =>
        scoped((db) => write(db, { ...outcome, answerSendId: sendId })).then(
          (r) => r.count === 1,
        ),
      "a tap's answer could not be written before it was sent",
      p.conversation,
    ).catch(() => true);
    if (!kept) return "lost";

    const landed =
      cut?.answerSendId != null &&
      (await actions
        .findReply(p.conversation, cut.answerSendId, tapped)
        .catch(() => null)) === true;
    if (landed) fate = "landed";
    // Again when the customer came back to this option before the end was written: their tap found the run
    // still going and waits for it, so what was left out is owed.
    do {
      gaveWay = !run.ok && (await replaced(false));
      if (fate === "replaced" && !gaveWay) {
        // Withdrawn for good only while no later tap waits for this run, asked with the row locked: that
        // tap reads this row under the same lock before it decides to wait.
        if (!(await stands())) {
          const withdrawn = await scoped(async (db) => {
            await lockTap(db, held.id);
            standing.answers = await readStanding(db, standingOf);
            if (standing.answers !== null) return false;
            await write(db, ended("withdrawn", null));
            return true;
          });
          if (withdrawn) {
            await tell("withdrawn", []);
            return "withdrawn";
          }
        }
        fate = await sendReply(
          actions,
          p.conversation,
          run.replyText,
          sendId,
          async () => true,
        );
      }
      effects = gaveWay
        ? { done: [], closed: false }
        : await afterRun(
            actions,
            p.conversation,
            run.ok
              ? {
                  ...action,
                  resolve:
                    action.resolve &&
                    p.passed !== true &&
                    cut?.closedAt == null,
                }
              : { ...action.onFailure, resolve: false },
            p.heldByPerson === true || conv.assigneeType === "User",
            run.ok
              ? stands
              : async () => {
                  gaveWay ||= await replaced(false);
                  return !gaveWay && (await stands());
                },
            () =>
              answerComing({
                base,
                tenantId: p.tenantId,
                conversation: p.conversation,
                messageIds: [p.tap.messageId, tapped],
              }),
          );
    } while (!(await finish()));
    await tell(fate, effects.done);
    return fate;
  };
  // The end of a run whose process is gone, or that gave way to an option the customer then left: the
  // answer it had, or the failure's when nobody knows how the tool ended. The tool is not called again, since the business system may have done it.
  const endCut = (held: HeldTap, cut: CutRun) => {
    const ok = cut.ranOk === true;
    sensitive = cut.sensitive;
    const text =
      cut.answerText ?? (ok ? action.reply.success : action.reply.failure);
    return conclude(
      held,
      cut.chatwootMessageId,
      {
        ok,
        toolName: cut.toolName ?? `${action.tool.kind}:${action.tool.id}`,
        sensitive: cut.sensitive,
        detail: cut.ranOk === null ? CUT_SHORT : withoutFate(cut.detail),
        replyText: text,
        answerText: text,
        keptText: text,
      },
      cut,
    );
  };

  if (!t.held.owner || t.cut) {
    firstTurn?.();
    await retakeDeliverySlot();
    if (t.held.owner && t.cut) await endCut(t.held, t.cut);
    else
      await repeatTap({
        stands,
        base,
        tenantId: p.tenantId,
        tap: t.held,
        runKey: t.runKey,
        resetAt: conv.resetAtMessageId,
        conversation: p.conversation,
        actions,
        record,
        endCut,
        markSensitive: () => {
          sensitive = true;
        },
      });
    return "consumed";
  }

  // From the claim on, every step ends the run: a runner that throws (a tool it could not even load)
  // is a failed run with the failure text, never a row left `running` that every later tap waits on.
  // The same arguments on every call, so the business system can take them as one request.
  const args = renderActionArgs(action.args, data);
  // The tool as the first call read it: a later call of a definition changed meanwhile (another
  // method, URL or credential) is not made with this customer's arguments.
  let revision: string | undefined;
  // One key for every call of this tap, so a system that deduplicates takes the retries as one request.
  // Random, not the tap's id: a database reset starts the ids over, and a system that keeps its keys
  // for a day would drop a new tap as a repeat of an old one.
  const idempotencyKey = randomUUID();
  let turn = firstTurn;
  const call = async (): Promise<ActionRun> => {
    try {
      const run = await (p.deps?.runTool ?? runActionTool)({
        tenantId: p.tenantId,
        tool: action.tool,
        args,
        data,
        timezone,
        base,
        revision,
        idempotencyKey,
      });
      revision ??= run.revision;
      return run;
    } catch (err) {
      logger.warn(
        { err, conversation: p.conversation.chatwootConversationId },
        "proactive message: a tap's tool could not be run",
      );
      return {
        ok: false,
        toolName: `${action.tool.kind}:${action.tool.id}`,
        response: null,
        detail: "the tool could not be run",
        sensitive: false,
        transient: false,
        retryAfterMs: null,
      };
    } finally {
      turn?.();
    }
  };
  // Silent while it retries: the customer gets one text, once the outcome is known.
  const { run, attempts } = await runActionWithRetry({
    call,
    retry: action.retry,
    now,
    sleep: p.deps?.sleep ?? drainAwareSleep,
    stopping: p.deps?.stopping ?? isDraining,
    ...(inDeliverySlot()
      ? {
          turn: async () => {
            turn = await takeActionCall(p.deps?.stopping);
            return turn !== null;
          },
        }
      : {}),
    // Unread, the choice may be another one by now, and the call is not worth the risk.
    stands: async () => (await stands()) && !(await replaced(true)),
  });
  // A turn taken for a call that was then not made.
  turn?.();
  await retakeDeliverySlot();
  sensitive = run.sensitive;
  const replyText = actionReplyText(action.reply, run);
  // What a later tap resends. A sensitive tool's answer field is not kept in clear: its fixed success
  // text stands in (docs/proactive-messages.md, "A repeated tap").
  const fromSensitiveField =
    run.sensitive && run.ok && replyText !== action.reply.success;
  const answerText = fromSensitiveField ? action.reply.success : replyText;
  await conclude(
    t.held,
    p.tap.messageId,
    {
      ok: run.ok,
      toolName: run.toolName,
      sensitive: run.sensitive,
      detail: runDetail(run, attempts),
      attempts,
      replyText,
      answerText,
      keptText: fromSensitiveField ? null : replyText,
    },
    null,
  );
  return "consumed";
}

// The row a process holds, and the token of its hold.
interface HeldTap {
  id: bigint;
  claimedAt: Date;
  // The row carries the option's run key, so the run is its own.
  owner: boolean;
}

async function lockTap(db: ScopedDb, id: bigint): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM "proactive_taps" WHERE "id" = ${id} FOR UPDATE`;
}

async function twice<T>(
  write: () => Promise<T>,
  what: string,
  conversation: TapConversation,
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    logger.warn(
      { err, conversation: conversation.chatwootConversationId },
      `proactive message: ${what}, trying once more`,
    );
    return write();
  }
}

function defaultActions(base: PrismaClient) {
  return (p: { tenantId: bigint; agentId: bigint }) =>
    chatwootConversationActions({ ...p, deps: { base } });
}

// The line the dispatch list and the record keep about a run: what failed, or the answer of a success as
// the agent may read it (`ActionRun.view`).
function runDetail(run: ActionRun, attempts: number): string | null {
  const parts: string[] = [];
  if (attempts > 1) parts.push(`${attempts} attempts`);
  if (run.detail) parts.push(run.detail);
  // A sensitive tool's answer is never kept: it can hold the customer's own data.
  else if (run.ok && !run.sensitive && run.view)
    parts.push(clipText(run.view, 500));
  // A NUL in the provider's text is refused by Postgres, and the row would stay `running`.
  return parts.length > 0 ? makeStorable(parts.join(" | ")) : null;
}

// The same line once the reply's fate is known: a text the channel did not take is said in it.
function withFate(
  detail: string | null,
  fate: ReplyFate | "landed",
): string | null {
  if (fate === "sent" || fate === "landed") return detail;
  return [detail, UNSENT[fate]].filter(Boolean).join(" | ");
}

// The detail of a run that gave way, as it was before the end said so.
function withoutFate(detail: string | null): string | null {
  if (detail === UNSENT.replaced) return null;
  return detail?.replace(` | ${UNSENT.replaced}`, "") ?? null;
}

type ReplyFate = "sent" | "failed" | "withdrawn" | "replaced";

const UNSENT: Record<Exclude<ReplyFate, "sent">, string> = {
  failed: "the answer text could not be sent",
  withdrawn:
    "nothing more was sent: the conversation was reset, or the agent stopped answering it",
  replaced:
    "nothing more was sent: the customer chose another option of the same message",
};

async function sendReply(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  text: string,
  sendId: string,
  stands: () => Promise<boolean>,
): Promise<ReplyFate> {
  if (!(await stands())) return "withdrawn";
  try {
    await actions.reply(conversation, text, sendId);
    return "sent";
  } catch (err) {
    logger.warn(
      { err, conversation: conversation.chatwootConversationId },
      "proactive message: the answer to a tap could not be sent",
    );
    return "failed";
  }
}

// What an action does next, each step best-effort, in the order a person reads them: the labels, the
// hand-over and the closing. After a success these are the option's own steps, after the last failure
// its `onFailure` (labels and a team, never a closing). A hand-over is skipped while a person holds the conversation:
// assigning a team would take it from them. `heldByPerson` is what the delivery and the mirror said,
// and the conversation is asked again right before the assignment, since a person may have taken it
// while the tool ran. A read that fails counts as held. A step whose tap no longer stands is not taken.
// Answers what happened, in the words of the record, and whether the closing step closed it.
async function afterRun(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  action: Pick<ProactiveActionBehavior, "labels" | "handoffTeamId" | "resolve">,
  heldByPerson: boolean,
  stands: () => Promise<boolean>,
  answerPending: () => Promise<boolean>,
): Promise<{ done: string[]; closed: boolean }> {
  const done: string[] = [];
  let closed = false;
  const attempt = async (what: string, fn: () => Promise<void>) => {
    if (!(await stands())) return;
    try {
      await fn();
      done.push(what);
    } catch (err) {
      logger.warn(
        { err, conversation: conversation.chatwootConversationId },
        "proactive message: a step after a tap's action failed",
      );
      done.push(`${what}: falhou`);
    }
  };
  if (action.labels.length > 0)
    await attempt(`Etiquetas aplicadas: ${action.labels.join(", ")}`, () =>
      actions.addLabels(conversation, action.labels),
    );
  if (action.handoffTeamId !== null) {
    const held =
      heldByPerson ||
      (await actions.heldByPerson(conversation).catch((err) => {
        logger.warn(
          { err, conversation: conversation.chatwootConversationId },
          "proactive message: who holds the conversation could not be read; the hand-over is skipped",
        );
        return true;
      }));
    if (held)
      done.push(
        "Transferência para o time não feita: uma pessoa está com a conversa",
      );
    else
      await attempt("Conversa transferida para um time da equipe", () =>
        actions.handOff(conversation, action.handoffTeamId as number),
      );
  }
  // A closed conversation runs no turn, so closing it now would silence the other message for good.
  if (action.resolve && (await answerPending()))
    done.push(
      "Encerramento não feito: outra mensagem do cliente ainda espera resposta",
    );
  else if (action.resolve)
    await attempt("Conversa encerrada", async () => {
      await actions.resolve(conversation);
      closed = true;
    });
  return { done, closed };
}

// A second tap on an option this dispatch already ran: no run, the text the first one sent sent
// again. While the first is still running (its tool, or the pauses of its retry) it stands down with
// no text: the first answers the customer when it ends, and answering here too would send it twice. A
// first run whose process is gone is ended here, and its text, sent once, answers both taps.
async function repeatTap(p: {
  stands: () => Promise<boolean>;
  base: PrismaClient;
  tenantId: bigint;
  tap: HeldTap;
  runKey: string;
  resetAt: number | null;
  conversation: TapConversation;
  actions: ProactiveConversationActions;
  record: (outcome: TapRecordInput["outcome"]) => Promise<void>;
  endCut: (
    held: HeldTap,
    cut: CutRun,
  ) => Promise<ReplyFate | "landed" | "lost">;
  markSensitive: () => void;
}): Promise<void> {
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(p.base, sysCtx(p.tenantId), fn);
  const finish = (
    db: ScopedDb,
    values: Prisma.ProactiveTapUpdateManyMutationInput,
  ) =>
    db.proactiveTap.updateMany({
      where: { id: p.tap.id, outcome: "running", claimedAt: p.tap.claimedAt },
      data: { ...values, finishedAt: new Date() },
    });
  const read = (db: ScopedDb) =>
    db.proactiveTap.findUnique({
      where: { runKey: p.runKey },
      select: { ...CLAIMED_TAP_SELECT, ...CUT_RUN_SELECT, replyText: true },
    });
  // The first row is locked while this one decides to wait for it: a run withdrawn by a `/reset` looks for
  // a waiting tap under the same lock, so one of the two always answers.
  const look = async () => {
    let release: (() => void) | undefined;
    try {
      return await scoped(async (db) => {
        const found = await read(db);
        if (found) await lockTap(db, found.id);
        const first = found ? await read(db) : null;
        const gaveWay = first?.outcome === "failed" && first.gaveWayAt !== null;
        if (!first || (first.outcome !== "running" && !gaveWay))
          return { first, held: null };
        if (gaveWay || (await tapAbandoned(db, first))) {
          release = holdTap(first);
          const claimedAt = await takeOverTap(db, first);
          if (claimedAt !== null)
            return {
              first,
              held: { id: first.id, claimedAt, owner: true },
              release,
            };
          release();
        }
        await finish(db, {
          outcome: "repeat_unsent",
          toolName: first.toolName,
          sensitive: first.sensitive,
          detail: "the first tap's action was still running",
        });
        return { first, held: null };
      });
    } catch (err) {
      release?.();
      throw err;
    }
  };
  const seen = await look();
  let first = seen.first;
  const cameBack = seen.held !== null && first?.gaveWayAt != null;
  if (first?.sensitive) p.markSensitive();
  if (seen.held !== null && first !== null) {
    let fate: ReplyFate | "landed" | "lost";
    try {
      fate = await p.endCut(seen.held, first);
    } finally {
      seen.release?.();
    }
    first = await scoped(read);
    // Sent before the process stopped: the customer read it for the first tap, and this one is an
    // ordinary repeat. Otherwise the text just sent answers both, and the first tap's record tells it.
    if (fate !== "landed") {
      const sent = fate === "sent";
      await scoped((db) =>
        finish(db, {
          outcome: sent ? "repeated" : "repeat_unsent",
          toolName: first?.toolName ?? null,
          sensitive: first?.sensitive ?? false,
          replyText: sent ? (first?.replyText ?? null) : null,
          answerText: first?.answerText ?? null,
          detail: cameBack
            ? "ended the first tap's run, which had given way to another option"
            : "ended the first tap's run, which a process that stopped had left",
        }),
      );
      return;
    }
  } else if (first?.outcome === "running") {
    // A first tap from before a `/reset` tells its end as this tap's own record, once it is known.
    if (resetLandedAfter(first.chatwootMessageId, p.resetAt)) return;
    await p.record({
      kind: "action",
      toolName: first.toolName ?? "?",
      result: "running",
      detail: null,
      replyText: null,
    });
    return;
  }
  // The answer the first run computed, sent again whether or not the first send got through.
  const text = first?.answerText ?? null;
  const fate = text
    ? await sendReply(
        p.actions,
        p.conversation,
        text,
        `${PROACTIVE_TAP_SEND_ID_PREFIX}${p.tap.id}:${randomUUID()}`,
        p.stands,
      )
    : null;
  const sent = fate === "sent";
  await scoped((db) =>
    finish(db, {
      outcome: sent ? "repeated" : "repeat_unsent",
      toolName: first?.toolName ?? null,
      sensitive: first?.sensitive ?? false,
      replyText: sent ? text : null,
      answerText: text,
      detail: sent
        ? null
        : fate
          ? UNSENT[fate]
          : "the first tap kept no answer to send",
    }),
  );
  // The end of the run taken over already told it as this tap's, with the steps it took.
  if (cameBack) return;
  await p.record({
    kind: "action",
    toolName: first?.toolName ?? "?",
    result: sent ? "repeated" : "repeat_unsent",
    detail: null,
    replyText: sent ? text : null,
  });
}

// Queues the tap's record into the agent's thread, as the send record is queued: the next turn's
// drain writes it before anything after it. Best-effort: the action already happened, and a lost
// record is a gap in the agent's context, logged, not a reason to run anything again.
async function armTapRecord(p: {
  base: PrismaClient;
  tenantId: bigint;
  conversation: TapConversation;
  contactInboxId: number | null;
  agent: { id: bigint; settings: unknown };
  dispatchId: bigint;
  answerUntil: Date;
  messageId: number;
  at: Date;
  text: string;
  sensitive: boolean;
  arm?: typeof armIngest;
}): Promise<void> {
  if (p.contactInboxId === null) {
    logger.warn(
      { conversation: p.conversation.chatwootConversationId },
      "proactive message: a tap's record has no thread to go to (no contact-inbox pairing on the mirror)",
    );
    return;
  }
  try {
    await (p.arm ?? armIngest)({
      tenantId: p.tenantId,
      instanceId: p.conversation.chatwootInstanceId,
      conversationId: p.conversation.chatwootConversationId,
      contactInboxId: p.contactInboxId,
      graphThreadId: contactInboxThreadId(
        p.tenantId,
        p.conversation.chatwootInstanceId,
        p.contactInboxId,
      ),
      messageId: p.messageId,
      role: "proactive_record",
      record: {
        dispatchId: String(p.dispatchId),
        answerUntil: p.answerUntil,
        tap: true,
        ...(p.sensitive ? { sensitive: true } : {}),
      },
      text: p.text,
      sentAt: p.at,
      agentId: p.agent.id,
      compactionEnabled: readMemoryConfig(p.agent.settings).compaction.enabled,
      base: p.base,
    });
  } catch (err) {
    logger.warn(
      { err, conversation: p.conversation.chatwootConversationId },
      "proactive message: a tap's record could not be queued for the agent's history",
    );
  }
}

// A retry's pause that ends early when a shutdown begins: a deploy waits only a few seconds for the
// work in flight, less than a pause, and a tap cut there would stay running with no answer.
const DRAIN_POLL_MS = 250;
async function drainAwareSleep(ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!isDraining()) {
    const left = until - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(left, DRAIN_POLL_MS)));
  }
}
