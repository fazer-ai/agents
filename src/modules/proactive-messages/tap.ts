import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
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
  if (!dispatch.answerUntil || p.now > dispatch.answerUntil) return null;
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
  // delivery is read.
  if (resetLandedAfter(p.tap.messageId, conv.resetAtMessageId)) return null;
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
  };
}

// The messages on a page that are a fixed action's to answer: its tap has a row, or its delivery may
// still run it. No turn reads them as text nor waits for them, and a turn's settlement leaves them
// out, since it would close a lost delivery its recovery still has to run. A tap already handed to
// the agent stays the agent's, whatever the option says now, and so does one no delivery will run any
// more, unless the customer tapped the same message again since: that is their last word. An
// operator's click answers over an action that ran.
export async function fixedActionTaps(p: {
  tenantId: bigint;
  conversation: TapConversation;
  page: readonly ChatwootMessageRow[];
  initiatedBy: ReplyInitiator;
  base: PrismaClient;
}): Promise<Set<number>> {
  const ids = new Set<number>();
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
    const target = await resolveTap({ ...p, tap, now });
    if (target?.option.behavior.type !== "action") continue;
    if (mayRun || (await replacedTap({ ...p, tap, target }))) ids.add(row.id);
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

// Whether a tap after this message ran an action set to close the conversation: the closing is then the
// option's own step, and says nothing about what the customer wrote before it.
export async function closedByAction(p: {
  tenantId: bigint;
  conversation: TapConversation;
  messageId: number;
  base: PrismaClient;
}): Promise<boolean> {
  const taps = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.findMany({
      where: {
        chatwootMessageId: { gt: p.messageId },
        behavior: "action",
        outcome: "succeeded",
        dispatch: p.conversation,
      },
      select: {
        optionText: true,
        dispatch: { select: { definition: { select: { options: true } } } },
      },
    }),
  );
  return taps.some((t) => {
    const option = optionForTap(
      readProactiveOptions(t.dispatch.definition?.options),
      t.optionText,
    );
    return option?.behavior.type === "action" && option.behavior.resolve;
  });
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
  messageId: number;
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
          inboundMessageId: { not: p.messageId },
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

// Whether the agent still answers this tap: false once a `/reset` closed the episode it belongs to, or
// the agent was switched off, moved to monitoring or taken off the inbox. Asked before every write on
// the conversation, since the tool can run for a minute. A read that fails lets the write go: the
// customer is waiting for an answer nothing else will give.
function tapStands(p: {
  tenantId: bigint;
  agentId: bigint;
  conversation: TapConversation;
  messageId: number;
  base: PrismaClient;
}): () => Promise<boolean> {
  return async () => {
    try {
      const { agent, conv } = await runScopedOn(
        p.base,
        sysCtx(p.tenantId),
        async (db) => ({
          agent: await db.agent.findUnique({
            where: { id: p.agentId },
            select: { enabled: true, mode: true },
          }),
          conv: await db.conversation.findUnique({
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
          }),
        }),
      );
      return (
        agent?.enabled === true &&
        !isMonitoring(agent.mode) &&
        conv !== null &&
        conv.inbox?.agentId === p.agentId &&
        !isTestSilenced(agent.mode, conv.testActivatedAt) &&
        !resetLandedAfter(p.messageId, conv.resetAtMessageId)
      );
    } catch (err) {
      logger.warn(
        { err, conversation: p.conversation.chatwootConversationId },
        "proactive message: could not read whether the agent still answers a tap; going on",
      );
      return true;
    }
  };
}

// Whether a proactive message of ours on this conversation can still be tapped: the cheap question a
// caller with no page asks before it reads one.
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
        answerUntil: { gt: new Date() },
      },
      select: { id: true },
    }),
  );
  return open !== null;
}

// Whether a tap that reached no route yet is still owed its fixed action: the recovery asks before it
// gives up on a message the customer has written past. Not when the tap has its row.
export async function owesFixedAction(p: {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  base: PrismaClient;
  now: Date;
}): Promise<boolean> {
  const target = await resolveTap(p);
  if (target?.option.behavior.type !== "action") return false;
  const taken = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.findFirst({
      where: {
        chatwootInstanceId: p.conversation.chatwootInstanceId,
        chatwootMessageId: p.tap.messageId,
      },
      select: { id: true },
    }),
  );
  return taken === null;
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
  const now = p.deps?.now ?? (() => new Date());
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(base, sysCtx(p.tenantId), fn);

  const { dispatch, option, conv } = target;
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
  const insert = async (key: string | null): Promise<bigint | null> => {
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
  // The row and the claim that lets it run in one write: apart, a stop between them leaves a row that
  // every later delivery of this message takes as answered. Refused with the key, either the option
  // already ran for this dispatch, and the row goes in without it, or this message has its row.
  const claimed = behavior === "action" ? await insert(runKey) : null;
  const owner = claimed !== null;
  const tapId = claimed ?? (await insert(null));
  // Another delivery of this same message (Chatwoot sends one per bot route) took it: its route
  // answers it, and this one only stays out of the way.
  if (tapId === null) return behavior === "agent" ? "agent" : "consumed";
  // After the row, not before: a stop between the two would leave a tap no action ran closed to the
  // agent as well.
  if (behavior === "action") await p.deps?.dispense?.();

  // Whether the record carries a sensitive tool's run: set once the run says so (or, for a repeated
  // tap, once the first run's row does).
  let sensitive = false;
  const record = (outcome: TapRecordInput["outcome"]) =>
    armTapRecord({
      base,
      tenantId: p.tenantId,
      conversation: p.conversation,
      contactInboxId: conv.contactInboxId,
      agent,
      dispatchId: dispatch.id,
      answerUntil: dispatch.answerUntil as Date,
      messageId: p.tap.messageId,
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
  const actions = (p.deps?.actions ?? defaultActions(base))({
    tenantId: p.tenantId,
    agentId: agent.id,
  });
  const stands = tapStands({
    base,
    tenantId: p.tenantId,
    agentId: agent.id,
    conversation: p.conversation,
    messageId: p.tap.messageId,
  });
  if (!owner) {
    firstTurn?.();
    await retakeDeliverySlot();
    await repeatTap({
      stands,
      base,
      tenantId: p.tenantId,
      tapId,
      runKey,
      conversation: p.conversation,
      actions,
      record,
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
    stands,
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
  const sent = await sendReply(
    actions,
    p.conversation,
    replyText,
    tapId,
    stands,
  );
  const effects = await afterRun(
    actions,
    p.conversation,
    run.ok
      ? { ...action, resolve: action.resolve && p.passed !== true }
      : { ...action.onFailure, resolve: false },
    p.heldByPerson === true || conv.assigneeType === "User",
    stands,
    () =>
      answerComing({
        base,
        tenantId: p.tenantId,
        conversation: p.conversation,
        messageId: p.tap.messageId,
      }),
  );
  const detail = tapDetail(run, sent, attempts);
  const finish = () =>
    scoped((db) =>
      db.proactiveTap.update({
        where: { id: tapId },
        data: {
          outcome: run.ok ? "succeeded" : "failed",
          toolName: run.toolName,
          sensitive: run.sensitive,
          detail,
          replyText: sent === "sent" && !fromSensitiveField ? replyText : null,
          answerText,
          finishedAt: now(),
        },
      }),
    );
  // Once more on a failure: a row left `running` holds every later tap on this option to a wait.
  await finish().catch(async (err) => {
    logger.warn(
      { err, conversation: p.conversation.chatwootConversationId },
      "proactive message: a tap's outcome could not be written, trying once more",
    );
    await finish();
  });
  await record({
    kind: "action",
    toolName: run.toolName,
    result: run.ok ? "succeeded" : "failed",
    attempts,
    detail: [detail, ...effects].filter(Boolean).join("\n") || null,
    replyText: sent === "sent" ? replyText : null,
  });
  return "consumed";
}

function defaultActions(base: PrismaClient) {
  return (p: { tenantId: bigint; agentId: bigint }) =>
    chatwootConversationActions({ ...p, deps: { base } });
}

// The line the dispatch list and the record keep about a run: what failed, or the answer of a success as
// the agent may read it (`ActionRun.view`), and a reply the channel did not take.
function tapDetail(
  run: ActionRun,
  sent: ReplyFate,
  attempts: number,
): string | null {
  const parts: string[] = [];
  if (attempts > 1) parts.push(`${attempts} attempts`);
  if (run.detail) parts.push(run.detail);
  // A sensitive tool's answer is never kept: it can hold the customer's own data.
  else if (run.ok && !run.sensitive && run.view)
    parts.push(clipText(run.view, 500));
  if (sent !== "sent") parts.push(UNSENT[sent]);
  // A NUL in the provider's text is refused by Postgres, and the row would stay `running`.
  return parts.length > 0 ? makeStorable(parts.join(" | ")) : null;
}

type ReplyFate = "sent" | "failed" | "withdrawn";

const UNSENT: Record<Exclude<ReplyFate, "sent">, string> = {
  failed: "the answer text could not be sent",
  withdrawn:
    "nothing more was sent: the conversation was reset, or the agent stopped answering it",
};

async function sendReply(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  text: string,
  tapId: bigint,
  stands: () => Promise<boolean>,
): Promise<ReplyFate> {
  if (!(await stands())) return "withdrawn";
  try {
    await actions.reply(
      conversation,
      text,
      `${PROACTIVE_TAP_SEND_ID_PREFIX}${tapId}:${randomUUID()}`,
    );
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
// Answers what happened, in the words of the record.
async function afterRun(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  action: Pick<ProactiveActionBehavior, "labels" | "handoffTeamId" | "resolve">,
  heldByPerson: boolean,
  stands: () => Promise<boolean>,
  answerPending: () => Promise<boolean>,
): Promise<string[]> {
  const done: string[] = [];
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
    await attempt("Conversa encerrada", () => actions.resolve(conversation));
  return done;
}

// A second tap on an option this dispatch already ran: no run, the text the first one sent sent
// again. While the first is still running (its tool, or the pauses of its retry) it stands down with
// no text: the first answers the customer when it ends, and answering here too would send it twice.
async function repeatTap(p: {
  stands: () => Promise<boolean>;
  base: PrismaClient;
  tenantId: bigint;
  tapId: bigint;
  runKey: string;
  conversation: TapConversation;
  actions: ProactiveConversationActions;
  record: (outcome: TapRecordInput["outcome"]) => Promise<void>;
  markSensitive: () => void;
}): Promise<void> {
  const first = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.findUnique({
      where: { runKey: p.runKey },
      select: {
        outcome: true,
        toolName: true,
        answerText: true,
        sensitive: true,
      },
    }),
  );
  const done = first !== null && first.outcome !== "running";
  if (first?.sensitive) p.markSensitive();
  // The answer the first run computed, sent again whether or not the first send got through.
  const text = done ? (first?.answerText ?? null) : null;
  const fate = text
    ? await sendReply(p.actions, p.conversation, text, p.tapId, p.stands)
    : null;
  const sent = fate === "sent";
  await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.proactiveTap.update({
      where: { id: p.tapId },
      data: {
        outcome: sent ? "repeated" : "repeat_unsent",
        toolName: first?.toolName ?? null,
        sensitive: first?.sensitive ?? false,
        replyText: sent ? text : null,
        answerText: text,
        detail: !done
          ? "the first tap's action was still running"
          : sent
            ? null
            : fate
              ? UNSENT[fate]
              : "the first tap kept no answer to send",
        finishedAt: new Date(),
      },
    }),
  );
  await p.record({
    kind: "action",
    toolName: first?.toolName ?? "?",
    result: !done ? "running" : sent ? "repeated" : "repeat_unsent",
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
