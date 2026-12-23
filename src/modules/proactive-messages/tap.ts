import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { armIngest } from "@/graph/ingest-job";
import { DEFAULT_TIMEZONE } from "@/graph/time";
import { isUniqueViolation } from "@/lib/pg-error";
import { isDraining } from "@/lib/shutdown";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { clipText, makeStorable } from "@/lib/text";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { WHATSAPP_RECOVERY_AGE_MS } from "@/modules/chatwoot/constants";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import { readMemoryConfig } from "@/modules/memory/settings";
import {
  type ActionRun,
  type ActionToolRunner,
  actionReplyText,
  runActionTool,
  runActionWithRetry,
} from "./action";
import type {
  ProactiveConversationActions,
  ProactiveTapSignal,
  TapConversation,
} from "./channel";
import { chatwootConversationActions, chatwootTapOf } from "./chatwoot-channel";
import {
  optionForTap,
  optionKey,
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

// The messages on a page that are a fixed action's to answer: its tap has a row, or still owes one.
// No turn reads them as text nor waits for them, and a turn's settlement leaves them out, since it
// would close a lost delivery its recovery still has to run. A tap already handed to the agent stays
// the agent's, whatever the option says now. An operator's click answers over an action that ran,
// and over one the recovery will no longer run.
export async function fixedActionTaps(p: {
  tenantId: bigint;
  conversation: TapConversation;
  page: readonly ChatwootMessageRow[];
  initiatedBy: "automatic" | "operator";
  base: PrismaClient;
}): Promise<Set<number>> {
  const ids = new Set<number>();
  const now = new Date();
  const byOperator = p.initiatedBy === "operator";
  const { chatwootInstanceId, chatwootConversationId } = p.conversation;
  for (const row of p.page) {
    const tap = chatwootTapOf(row);
    if (tap === null) continue;
    const { handled, passedOn } = await runScopedOn(
      p.base,
      sysCtx(p.tenantId),
      async (db) => ({
        handled: await db.proactiveTap.findFirst({
          where: { chatwootInstanceId, chatwootMessageId: row.id },
          select: { behavior: true },
        }),
        // The responder's delivery of it, over: whatever it decided, no action is coming.
        passedOn: await db.chatwootWebhookDelivery.findFirst({
          where: {
            chatwootInstanceId,
            conversationId: chatwootConversationId,
            inboundMessageId: row.id,
            event: "message_created",
            status: "PROCESSED",
            routeObserved: false,
          },
          select: { id: true },
        }),
      }),
    );
    if (handled) {
      if (handled.behavior === "action" && !byOperator) ids.add(row.id);
      continue;
    }
    if (passedOn) continue;
    const age = now.getTime() - (row.createdAt?.getTime() ?? now.getTime());
    if (byOperator && age > WHATSAPP_RECOVERY_AGE_MS) continue;
    const target = await resolveTap({ ...p, tap, now });
    if (target?.option.behavior.type === "action") ids.add(row.id);
  }
  return ids;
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
// gives up on a message the customer has written past. Not when the tap has its row, nor when a
// `/reset` came after it.
export async function owesFixedAction(p: {
  tenantId: bigint;
  conversation: TapConversation;
  tap: ProactiveTapSignal;
  base: PrismaClient;
  now: Date;
}): Promise<boolean> {
  const target = await resolveTap(p);
  if (target?.option.behavior.type !== "action") return false;
  const { resetAtMessageId } = target.conv;
  if (resetAtMessageId !== null && resetAtMessageId > p.tap.messageId)
    return false;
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

export async function handleProactiveTap(p: {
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
}): Promise<TapVerdict> {
  const base = p.base ?? basePrisma;
  const now = p.deps?.now ?? (() => new Date());
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(base, sysCtx(p.tenantId), fn);

  const target = await resolveTap({ ...p, base, now: now() });
  if (!target) return "none";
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
  if (behavior === "action") await p.deps?.dispense?.();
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
  if (!owner) {
    await repeatTap({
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
    }
  };
  // Silent while it retries: the customer gets one text, once the outcome is known.
  const { run, attempts } = await runActionWithRetry({
    call,
    retry: action.retry,
    now,
    sleep: p.deps?.sleep ?? drainAwareSleep,
    stopping: p.deps?.stopping ?? isDraining,
  });
  sensitive = run.sensitive;
  const replyText = actionReplyText(action.reply, run);
  // What a later tap resends. A sensitive tool's answer field is not kept in clear: its fixed success
  // text stands in (docs/proactive-messages.md, "A repeated tap").
  const fromSensitiveField =
    run.sensitive && run.ok && replyText !== action.reply.success;
  const answerText = fromSensitiveField ? action.reply.success : replyText;
  const sent = await sendReply(actions, p.conversation, replyText, tapId);
  const effects = await afterRun(
    actions,
    p.conversation,
    run.ok
      ? { ...action, resolve: action.resolve && p.passed !== true }
      : { ...action.onFailure, resolve: false },
    p.heldByPerson === true || conv.assigneeType === "User",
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
          replyText: sent && !fromSensitiveField ? replyText : null,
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
    replyText: sent ? replyText : null,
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
  sent: boolean,
  attempts: number,
): string | null {
  const parts: string[] = [];
  if (attempts > 1) parts.push(`${attempts} attempts`);
  if (run.detail) parts.push(run.detail);
  // A sensitive tool's answer is never kept: it can hold the customer's own data.
  else if (run.ok && !run.sensitive && run.view)
    parts.push(clipText(run.view, 500));
  if (!sent) parts.push("the answer text could not be sent");
  // A NUL in the provider's text is refused by Postgres, and the row would stay `running`.
  return parts.length > 0 ? makeStorable(parts.join(" | ")) : null;
}

async function sendReply(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  text: string,
  tapId: bigint,
): Promise<boolean> {
  try {
    await actions.reply(
      conversation,
      text,
      `proactive-tap:${tapId}:${randomUUID()}`,
    );
    return true;
  } catch (err) {
    logger.warn(
      { err, conversation: conversation.chatwootConversationId },
      "proactive message: the answer to a tap could not be sent",
    );
    return false;
  }
}

// What an action does next, each step best-effort, in the order a person reads them: the labels, the
// hand-over and the closing. After a success these are the option's own steps, after the last failure
// its `onFailure` (labels and a team, never a closing). A hand-over is skipped while a person holds the conversation:
// assigning a team would take it from them. `heldByPerson` is what the delivery and the mirror said,
// and the conversation is asked again right before the assignment, since a person may have taken it
// while the tool ran. A read that fails counts as held. Answers what happened, in the words of the
// record.
async function afterRun(
  actions: ProactiveConversationActions,
  conversation: TapConversation,
  action: Pick<ProactiveActionBehavior, "labels" | "handoffTeamId" | "resolve">,
  heldByPerson: boolean,
): Promise<string[]> {
  const done: string[] = [];
  const attempt = async (what: string, fn: () => Promise<void>) => {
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
  if (action.resolve)
    await attempt("Conversa encerrada", () => actions.resolve(conversation));
  return done;
}

// A second tap on an option this dispatch already ran: no run, the text the first one sent sent
// again. While the first is still running (its tool, or the pauses of its retry) it stands down with
// no text: the first answers the customer when it ends, and answering here too would send it twice.
async function repeatTap(p: {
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
  const sent = text
    ? await sendReply(p.actions, p.conversation, text, p.tapId)
    : false;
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
            : text
              ? "the answer text could not be sent"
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
