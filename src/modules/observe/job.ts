import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { ToolInputParsingException } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import config from "@/config";
import { chatwootThreadId } from "@/graph/checkpointer";
import { DEFAULT_MAX_TOOL_CALLS, recursionLimitFor } from "@/graph/graph";
import type { ResolvedModelConfig } from "@/graph/models";
import {
  buildCallbacks,
  buildModelAndGraph,
  buildToolset,
  loadAgentConfig,
} from "@/graph/prepare";
import { resetLandedAfter } from "@/graph/reset-episode";
import { SKIP_REPLY_TOOL } from "@/graph/silence";
import { ToolFlowLogger } from "@/graph/tool-flowlog";
import { UTILITY_NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { isEffectFreeTool } from "@/graph/tools/effect-free";
import { modelVisibleLabels } from "@/graph/tools/label-view";
import type { LabelWrite } from "@/graph/tools/label-writes";
import type { McpLoadDeps } from "@/graph/tools/mcp";
import {
  customToolKeying,
  loadToolIdentities,
  type ToolIdentities,
} from "@/graph/tools/name-owners";
import {
  buildNativeTools,
  type HandoffTurnState,
  ownerChangedByTurn,
  sharedWriteKey,
} from "@/graph/tools/native";
import { sensitiveToolNames, TurnValueLog } from "@/graph/tools/sensitive";
import { recordDirectUsage } from "@/graph/usage";
import { parseDbId } from "@/lib/db-id";
import { withEntityLock } from "@/lib/locks";
import { failureDetail, providerFailure } from "@/lib/provider-failure";
import { withSensitiveScope } from "@/lib/sensitive-scope";
import {
  runScopedOn,
  SCOPED_SNAPSHOT_TX_OPTIONS,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { isMonitoring } from "@/modules/agents/mode";
import { agentObservesNow } from "@/modules/agents/speaks";
import { overlayMediaAnnotations } from "@/modules/chatwoot/annotations";
import { type ChatwootClient, sentNothing } from "@/modules/chatwoot/client";
import { resetAckSendId } from "@/modules/chatwoot/constants";
import {
  instanceAgentBotChatwootIds,
  type LoadChatwootClientDeps,
  loadAgentBot,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { labelsNarrated } from "@/modules/chatwoot/label-activity";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import {
  readWindowRows,
  renderTranscript,
  stripFences,
  type TranscriptLine,
  type TranscriptView,
  transcriptFromRows,
} from "@/modules/chatwoot/transcript";
import { loadChatwootLabels } from "@/modules/chatwoot/vocab";
import { underSignal } from "@/modules/contact-auth/check";
import { observerRuleVerdict } from "@/modules/contact-auth/observer";
import {
  contactAuthHasRuleStage,
  readContactAuthConfig,
} from "@/modules/contact-auth/settings";
import {
  loadedResponder,
  responderOf,
  responderSelect,
} from "@/modules/conversations/responder";
import {
  type DecisionsConfig,
  decisionsFingerprint,
  readDecisionsConfig,
} from "@/modules/decisions/config";
import type { DecisionResult } from "@/modules/decisions/providers";
import {
  answersForLog,
  applyDecisions,
  askProvider,
  type DecisionProgress,
} from "@/modules/decisions/run";
import type { FillContext } from "@/modules/decisions/tool-args";
import {
  claimTriggerState,
  type Generation,
  latchRules,
  type TriggerClaim,
  writeTriggerState,
} from "@/modules/decisions/trigger-state";
import { emitCapacityWait } from "@/modules/flowlog/capacity";
import {
  emitFallbackAnswered,
  emitFallbackFailed,
} from "@/modules/flowlog/fallback-lines";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import {
  type ClaimedJob,
  jobRetriesAfterFailure,
  type Rearm,
  retireUnlessAllowedLaterOn,
  TURN_ENDED,
  upsertJobRow,
} from "@/modules/scheduler/service";
import {
  type JobResult,
  registerJobHandler,
  wakeObserveDrainAt,
} from "@/modules/scheduler/worker";
import {
  announceSpendCeiling,
  spendCeilingVerdict,
} from "@/modules/spend-ceiling/service";
import { tryResolveApiKeyEntry } from "@/modules/vault/service";
import {
  type Attendance,
  attendanceAllows,
  attendanceOf,
  burstsArm,
  type MonitoringConfig,
  readMonitoringConfig,
  resolveArms,
} from "./settings";

// The OBSERVE job: a monitoring agent's turn on a conversation it does not answer
// (docs/chatwoot.md, Observation). THE TICK IS STATELESS: it reads the newest messages from
// Chatwoot, not the memory thread, because that thread is keyed by contact-inbox and not by agent
// (an observer beside a responder would read the responder's summaries, and history older than the
// observer is not in it). Then the ordinary turn on a muted client (`buildToolset` and
// `buildModelAndGraph`): this file only guarantees that nothing reaches the customer and that the
// tick stops when the world moves.

// `note`: a person on the team wrote a private note the agent's note trigger takes
// (docs/chatwoot.md, "Notes as a trigger"). Debounced like a burst, and a turn that may only answer
// in a private note (`NOTE_TURN_NATIVES`).
export type ObserveReason = "burst" | "resolved" | "note";

// Whether this configuration still wants a turn armed for this reason: asked by the arm, by the
// tick's load and by every fence, so the three cannot disagree. A note's TEXT is the receiver's
// question (`noteStartsTurn`); here only whether notes run at all.
export function reasonStillWanted(
  reason: ObserveReason,
  cfg: MonitoringConfig,
): boolean {
  if (reason === "burst") return burstsArm(cfg);
  if (reason === "resolved") return resolveArms(cfg);
  return cfg.engine === "llm" && cfg.notes.trigger !== "off";
}

// The notes that started a note turn are read WHOLE, not clipped to `NOTE_MAX_CHARS`: they are
// what the person asked, often context pasted for the agent (a complaint, a log). Bounded all the
// same, for the reason the notes block is: a count is not a size. Several notes debounced into one
// turn share it, kept newest first, since the newest is the question.
// Set by `OBSERVE_NOTE_TURN_TRIGGER_MAX_CHARS` (default 32,000).
export const TRIGGER_NOTES_MAX_CHARS = config.observeNoteTurn.triggerMaxChars;
// The pages a turn answering notes may read to find them (twenty messages each), against the five a
// window reads: twenty customer lines after a question push it out of that window.
export const NOTE_TURN_MAX_PAGES = 15;
// THE OTHER NOTES ON A NOTE TURN, under ceilings of their own. A note turn is a conversation with the
// team carried in notes: the context pasted on the first turn (a complaint of 4,000 to 5,000
// characters) is an ordinary note by the second question, and so is the agent's own earlier answer.
// Under the 2,000 and 8,000 the other turns keep, the second answer would be written without the
// text it is about. Sized for about five such notes whole. Customer bursts and the resolve keep
// `NOTE_MAX_CHARS` and `NOTES_MAX_CHARS`. Set by `OBSERVE_NOTE_TURN_NOTE_MAX_CHARS` and
// `OBSERVE_NOTE_TURN_NOTES_MAX_CHARS` (defaults 6,000 and 30,000).
export const NOTE_TURN_CEILINGS = Object.freeze({
  perNote: config.observeNoteTurn.noteMaxChars,
  total: config.observeNoteTurn.notesMaxChars,
});
// ...and how many of them one turn carries: a row re-armed by a person writing note after note keeps
// the newest.
const TRIGGER_NOTES_MAX = 10;

// THE WHOLE TICK'S BUDGET, discovery included: a tick holds one of the observe drain's slots and a
// provider permit the shared tick's follow-ups also wait for, so an MCP server that never answers
// would hold both for as long as it was let. Long enough for a multi-call turn, and well under the
// scheduler's 5-minute stale window, so the reaper never treats a live claim as abandoned.
export const OBSERVE_TIMEOUT_MS = 120_000;
// The note fallback's own time once the graph has ended, so a prose answer ready at the deadline is
// still filed; with the deadline it stays under the reaper's stale window.
export const NOTE_FALLBACK_GRACE_MS = 20_000;
export const OBSERVE_CEILING_WINDOW_MS = 10 * 60_000;

// HOW EACH FENCE REFUSAL ENDS THE TICK, one entry per refusal, so a new refusal is a type error
// until both questions are answered: is it retried, and does its `skipped` line need an operator.
// `retry`: the failed reads, and a binding not landed yet (the world has not settled). `info`:
// every withdrawal (re-armed, reopened, reset, switched off, analysis changed, off the inbox),
// because the tick is RIGHT to stop and a `warn` would page the alert channel for nothing.
const REFUSAL_ENDING = {
  agent_state_unreadable: "retry",
  settings_unreadable: "retry",
  conversation_unreadable: "retry",
  binding_unreadable: "retry",
  binding_attaching: "retry",
  superseded: "info",
  reopened: "info",
  reset: "info",
  analysis_changed: "info",
  engine_changed: "info",
  agent_no_longer_observes: "info",
  agent_no_longer_on_inbox: "info",
  contact_auth_refused: "info",
  contact_auth_unreadable: "retry",
  attended_by: "info",
} as const satisfies Record<string, "retry" | "info" | "warn">;
type Refusal = keyof typeof REFUSAL_ENDING;

// The notes block gets its own budget, and it needs one for the same reason the transcript has one:
// `window.messages` caps a COUNT, and a count is not a size. Twenty notes of twenty thousand
// characters is a four-hundred-thousand-character prompt beside a three-line transcript, which
// overruns the model's context and fails the same tick forever. Smaller than the transcript's,
// because the notes are context ABOUT the conversation and the conversation is the subject.
const NOTES_MAX_CHARS = 8_000;
// ...and no single note may eat the whole budget, so one operator who pasted a log cannot hide every
// note around it. `clipText` keeps the START, which for a note is where it says what it is about.
const NOTE_MAX_CHARS = 2_000;
// A label-change line is "<somebody> <verb> <label>", each part short, and the block rides on every
// observation, so a line has a size to fit in. Over it the line is REFUSED, not cut: a clipped
// sentence loses the later labels of a multi-label change, and in a verb-final language the verb.
const LABEL_CHANGE_MAX_CHARS = 200;
const LABEL_CHANGES_MAX = 8;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// One row per CONVERSATION and AGENT: a burst re-arms it, a resolve pulls it forward, and its own
// prefix keeps it apart from the responder's `debounce:` row. The agent is in the key because an
// inbox can have two watchers at once (a monitoring responder and a separate observer), each with
// its own prompt and tools; keyed by conversation alone, the last delivery would decide who looks.
export function observeDedupeKey(threadId: string, agentId: bigint): string {
  return `${observeKeyPrefix(threadId)}${String(agentId)}`;
}

// A NOTE TURN'S OWN ROW, beside the burst/resolve row of the same conversation and agent: a note
// never replaces a verdict or a burst being run (whose committed effects a re-run would repeat), and
// a burst or a resolve never drops a question. Under the same prefix, so a reset retires it too.
export function observeNoteDedupeKey(
  threadId: string,
  agentId: bigint,
): string {
  return `${observeDedupeKey(threadId, agentId)}:note`;
}

// Every agent's row on ONE conversation, for the caller that retires them together: the key carries
// the agent, so a conversation's rows are a prefix and not a key.
export function observeKeyPrefix(threadId: string): string {
  return `observe:${threadId}:`;
}

// The watcher's endpoint refused this conversation at an arm: retires its queued observation unless
// an allow asked after this refusal armed it, and leaves the refusal's ask time on the row, under the
// arm's lock, so an allow asked before it and still in flight (a delivery waiting on its media pass)
// cannot re-arm what the refusal retired (`ArmObserveParams.gateAskedAt`). With no row yet, a DONE
// one is created to carry the mark.
export async function retireRefusedObserve(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentId: bigint;
  askedAt: number;
  base: PrismaClient;
}): Promise<void> {
  const threadId = chatwootThreadId(p.tenantId, p.instanceId, p.conversationId);
  await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    withEntityLock(db, `observe-arm:${threadId}`, async () => {
      await forgetUnrunNotes(
        db,
        p.tenantId,
        observeNoteDedupeKey(threadId, p.agentId),
        p.askedAt,
      );
      // Both rows of the watcher: its bursts and verdicts, and its note turns.
      for (const dedupeKey of [
        observeDedupeKey(threadId, p.agentId),
        observeNoteDedupeKey(threadId, p.agentId),
      ])
        await retireUnlessAllowedLaterOn(db, {
          tenantId: p.tenantId,
          kind: "OBSERVE",
          dedupeKey,
          at: p.askedAt,
          allowedField: "gateAllowedAt",
          refusedField: "gateRefusedAt",
          // A resolution's verdict retired before it ran is not one this resolution already has.
          unrunFields: ["resolveMark"],
          createPayload: {
            instanceId: String(p.instanceId),
            conversationId: p.conversationId,
            agentId: String(p.agentId),
          },
        });
    }),
  );
}

// A note the refusal retires before its turn ran is not answered, so it leaves `notesSeen` and a later
// allow arms it again: a PENDING row's notes, and the notes queued behind a CLAIMED one. Asked as the
// retirement asks, so a row an allow newer than the refusal keeps runnable keeps its marks too.
async function forgetUnrunNotes(
  db: ScopedDb,
  tenantId: bigint,
  dedupeKey: string,
  refusedAt: number,
): Promise<void> {
  // Locked, since a claim or a failure moves the status without the arm's lock.
  const [row] = await db.$queryRaw<
    { id: bigint; status: string; payload: unknown }[]
  >`SELECT id, status, payload FROM scheduler_jobs
     WHERE tenant_id = ${tenantId} AND kind = 'OBSERVE' AND dedupe_key = ${dedupeKey}
       AND status IN ('PENDING', 'CLAIMED')
     FOR UPDATE`;
  if (!row) return;
  if ((readGateMark(row.payload, "gateAllowedAt") ?? 0) > refusedAt) return;
  const unrun = new Set([
    ...(row.status === "PENDING" && !noteTurnEnded(row.payload)
      ? readNoteIds(row.payload)
      : []),
    ...readNoteIds(row.payload, "queuedNoteIds"),
  ]);
  if (unrun.size === 0) return;
  const payload = row.payload as Record<string, unknown>;
  await db.schedulerJob.update({
    where: { id: row.id },
    data: {
      payload: {
        ...payload,
        notesSeen: readNoteIds(payload, "notesSeen").filter(
          (id) => !unrun.has(id),
        ),
      } as Prisma.InputJsonValue,
    },
  });
}

function readGateMark(
  payload: unknown,
  field: "gateRefusedAt" | "gateAllowedAt",
): number | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as Record<string, unknown>)[field];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export interface ArmObserveParams {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentId: bigint;
  reason: ObserveReason;
  cfg: MonitoringConfig;
  base: PrismaClient;
  now?: Date;
  // WHICH RESOLUTION this is, from the conversation's own version (`updated_at`, the field the
  // console-write ordering is built on). Chatwoot emits BOTH `conversation_status_changed` and
  // `conversation_resolved` for one resolve, and on an inbox with two bindings each reaches its own
  // route — four deliveries for one resolution. They fold while the row is PENDING; once the first
  // verdict is claimed, the next delivery's upsert would put the row back to PENDING and buy a
  // second billed classification of the same resolution. The mark is remembered on the row and a
  // resolve that carries one already recorded arms nothing. Null (a payload with no version) arms
  // as before: a resolution nothing can name is not one this can deduplicate.
  mark?: number | null;
  // Armed off the ATTACH WINDOW: Chatwoot has taken the attachment and the `InboxObserver` row is
  // not committed yet (`boundObserverRuntime`). Carried so the tick can tell "the row has not landed
  // yet" from "the agent was detached", which read the same on the row alone.
  attaching?: boolean;
  // A note turn's note: its Chatwoot message id, read whole by the tick (`TRIGGER_NOTES_MAX_CHARS`).
  noteMessageId?: number | null;
  // THE MESSAGE THIS BURST WAS ARMED ON, the only coordinate the reset fence can be asked in:
  // `/reset` retires PENDING rows, but a tick already claimed would write back the labels it
  // cleared. Chatwoot's message id is the order the operator experienced, so a turn at or below the
  // command's id is about the erased episode. Null on a resolve, which the reopen check covers (the
  // command reopens it).
  atMessageId?: number | null;
  // WHEN THE GATE'S ALLOW WAS ASKED (`observerArmPermit`). A refusal asked at or after it has
  // retired the row and left its own ask time there (`retireRefusedObserve`); this arm then arms
  // nothing, since the newer answer is the refusal. Absent, the arm is not fenced.
  gateAskedAt?: number;
}

function joinNotes(...lists: number[][]): number[] {
  return [...new Set(lists.flat())]
    .sort((a, b) => a - b)
    .slice(-TRIGGER_NOTES_MAX);
}

function readBurstStart(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as Record<string, unknown>).burstStartedAt;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readAtMessageId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as Record<string, unknown>).atMessageId;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// THE NOTES WAITING BEHIND A NOTE TURN, kept on its row: which they are (`queuedNoteIds`), when the
// first one came and when their debounce is due. Null when none waits.
function readNoteQueue(
  payload: unknown,
): { ids: number[]; startedAt: number | null; dueAt: number | null } | null {
  const ids = readNoteIds(payload, "queuedNoteIds");
  if (ids.length === 0) return null;
  const at = (key: "queueStartedAt" | "queueDueAt") => {
    const v = (payload as Record<string, unknown>)[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  return { ids, startedAt: at("queueStartedAt"), dueAt: at("queueDueAt") };
}

// Whether the row's own notes (`noteIds`) had their turn: written as the turn ends or dies,
// while the row still has to be completed or its queue re-armed. Such a row never runs those notes
// again, and a note that arrives on it starts a turn instead of waiting for one.
function noteTurnEnded(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === "object" &&
    (payload as Record<string, unknown>)[TURN_ENDED] === true
  );
}

function readNoteIds(
  payload: unknown,
  key: "noteIds" | "notesSeen" | "queuedNoteIds" = "noteIds",
): number[] {
  if (!payload || typeof payload !== "object") return [];
  const v = (payload as Record<string, unknown>)[key];
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number" && Number.isFinite(x))
    : [];
}

// WHO IS ATTENDING THE CONVERSATION NOW, for `monitoring.attendedBy` (docs/chatwoot.md, "Who is
// attending"): the mirror's status and assignee, and whether whoever answers it is an AI. That is the
// inbox's bound responder, or the holding bot's own agent on an inbox with none; a bot this instance
// did not provision is somebody else's and taken as answering. Null when nothing could be read (no
// mirror row, a failed read), which the setting treats as "run".
export async function attendanceNow(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
}): Promise<Attendance | null> {
  try {
    return await runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
      const conv = await db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId: p.tenantId,
            chatwootInstanceId: p.instanceId,
            chatwootConversationId: p.conversationId,
          },
        },
        select: {
          status: true,
          assigneeType: true,
          assigneeId: true,
          ...responderSelect({}),
        },
      });
      if (!conv) return null;
      if (conv.status !== "pending" || conv.assigneeType === "User")
        return attendanceOf(conv, false);
      // A bot of ours holding it is answered by the inbox's CURRENT responder, as the receiver
      // routes it (`observerRuntimeForRoute`), and by its own agent only where the inbox has none.
      // That last step is this reading's own: with no agent on the inbox no turn answers, and
      // `attendedBy` still counts the bot that holds it as an AI (docs/chatwoot.md).
      let answerer = loadedResponder(conv).agentId;
      if (conv.assigneeType === "AgentBot" && conv.assigneeId !== null) {
        const bot = await db.chatwootAgentBot.findFirst({
          where: {
            tenantId: p.tenantId,
            chatwootInstanceId: p.instanceId,
            chatwootAgentBotId: conv.assigneeId,
          },
          select: { agentId: true },
        });
        if (bot === null) return attendanceOf(conv, true);
        answerer ??= bot.agentId;
      }
      const agent =
        answerer === null
          ? null
          : await db.agent.findUnique({
              where: { id: answerer },
              select: { enabled: true, mode: true },
            });
      const holderAnswers =
        agent?.enabled === true && !isMonitoring(agent.mode);
      return attendanceOf(conv, holderAnswers);
    });
  } catch (err) {
    logger.warn(
      { err },
      `observe: could not read who is attending (conv=${String(p.conversationId)})`,
    );
    return null;
  }
}

function readResolveMark(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as Record<string, unknown>).resolveMark;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// Arms (or re-arms) the one OBSERVE row of a conversation and agent. `off` when a burst arrives on
// an agent that only looks at the end, or when this resolution already has its tick. The caller
// (the receiver or the flush) does not treat a failure here as its own: a late observation is not a
// lost message. Same shape as the responder's debounce arm: a live PENDING burst keeps its retry
// budget.
export async function armObserve(
  p: ArmObserveParams,
): Promise<"armed" | "off" | "failed"> {
  // NOTE: OBSERVATION IS THE MODE, and nothing else switches it on: an enabled monitoring agent on
  // the inbox is one the operator wants looking. Switching it off is disabling it or taking it off.
  if (!reasonStillWanted(p.reason, p.cfg)) return "off";
  // WHO IS ATTENDING (`monitoring.attendedBy`), asked of a burst before a row exists: a burst while
  // the other side holds the conversation arms nothing, and the tick asks again (a window can span a
  // handoff). The resolve and a person's note are not asked.
  if (
    p.reason === "burst" &&
    !attendanceAllows(
      p.cfg,
      p.cfg.attendedBy === "any"
        ? null
        : await attendanceNow({
            tenantId: p.tenantId,
            instanceId: p.instanceId,
            conversationId: p.conversationId,
            base: p.base,
          }),
    )
  )
    return "off";
  const threadId = chatwootThreadId(p.tenantId, p.instanceId, p.conversationId);
  const dedupeKey =
    p.reason === "note"
      ? observeNoteDedupeKey(threadId, p.agentId)
      : observeDedupeKey(threadId, p.agentId);
  const nowMs = (p.now ?? new Date()).getTime();
  let armed = true;
  let dueAt: Date | null = null;
  try {
    await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
      withEntityLock(db, `observe-arm:${threadId}`, async () => {
        // Locked, since a claim, a failure or a completion moves the row without the arm's lock: what
        // is written below is decided on the status it still has.
        const [existing] = await db.$queryRaw<
          { status: string; payload: unknown }[]
        >`SELECT status, payload FROM scheduler_jobs
           WHERE tenant_id = ${p.tenantId} AND kind = 'OBSERVE' AND dedupe_key = ${dedupeKey}
             FOR UPDATE`;
        // A PENDING row is the burst this message joins only when it IS a burst: a customer
        // reopening before a resolve's tick is claimed opens a NEW burst, which would otherwise
        // inherit the resolve's `burstStartedAt` and run at once. ONE TICK PER RESOLUTION (see
        // `mark`), read whatever the row's status. AT OR BELOW, not equal: the mark only moves
        // forward, so a lower one is a late echo of an older resolution, and arming on it would
        // bill the current one twice. A burst clears the mark.
        // A refusal asked at or after this arm's allow is the newer answer, and it retired the row.
        const gateRefusedAt = readGateMark(existing?.payload, "gateRefusedAt");
        if (
          p.gateAskedAt != null &&
          gateRefusedAt !== null &&
          gateRefusedAt >= p.gateAskedAt
        ) {
          armed = false;
          return;
        }
        const allowedBefore = readGateMark(existing?.payload, "gateAllowedAt");
        const gateAllowedAt =
          p.gateAskedAt != null || allowedBefore !== null
            ? Math.max(p.gateAskedAt ?? 0, allowedBefore ?? 0)
            : null;
        const recordedMark = readResolveMark(existing?.payload);
        if (
          p.reason === "resolved" &&
          p.mark != null &&
          recordedMark !== null &&
          recordedMark >= p.mark
        ) {
          // Not re-armed, but a newer allow is kept: a refusal asked before it and landing late
          // must still find the row authorized after it (`retireRefusedObserve`).
          if (
            gateAllowedAt !== null &&
            gateAllowedAt !== allowedBefore &&
            existing
          ) {
            await db.schedulerJob.updateMany({
              where: { kind: "OBSERVE", dedupeKey },
              data: {
                payload: {
                  ...(existing.payload as Record<string, unknown>),
                  gateAllowedAt,
                } as Prisma.InputJsonValue,
              },
            });
          }
          armed = false;
          return;
        }
        // A PENDING row of the same reason is the one this arm joins, on its clock (bursts on the
        // watcher's row, notes on the note row: `observeNoteDedupeKey`).
        const pendingReason =
          existing?.status === "PENDING"
            ? (existing.payload as Record<string, unknown> | null)?.reason
            : undefined;
        const continuing =
          p.reason !== "resolved" && pendingReason === p.reason;
        // ONE TURN PER NOTE: the same note reaches every route the conversation has (a responder and a
        // bound observer each receive it), and the row remembers the newest notes it ever armed, past
        // their turn, so a sibling delivery landing after the answer does not ask again. A newer
        // allow is kept all the same, as for a resolve already recorded above.
        const seenNotes =
          p.reason === "note"
            ? readNoteIds(existing?.payload, "notesSeen")
            : [];
        const noteId = p.reason === "note" ? (p.noteMessageId ?? null) : null;
        if (noteId !== null && seenNotes.includes(noteId)) {
          if (
            gateAllowedAt !== null &&
            gateAllowedAt !== allowedBefore &&
            existing
          )
            await db.schedulerJob.updateMany({
              where: { kind: "OBSERVE", dedupeKey },
              data: {
                payload: {
                  ...(existing.payload as Record<string, unknown>),
                  gateAllowedAt,
                } as Prisma.InputJsonValue,
              },
            });
          armed = false;
          return;
        }
        const notesSeen =
          noteId === null ? seenNotes : joinNotes(seenNotes, [noteId]);
        const queue = noteId === null ? null : readNoteQueue(existing?.payload);
        const ended = noteId !== null && noteTurnEnded(existing?.payload);
        const windowMs = p.cfg.debounce.windowSeconds * 1000;
        const maxWindowMs = p.cfg.debounce.maxWindowSeconds * 1000;
        // A NOTE ON A NOTE TURN BEING RUN WAITS FOR IT: re-pending the row would fence that turn after
        // whatever it already did (a custom tool's call, the answer itself) and run it again. The
        // note is queued on the row instead, and the turn re-arms it when it ends (`endNoteTurn`).
        if (noteId !== null && existing?.status === "CLAIMED" && !ended) {
          const queueStartedAt = queue?.startedAt ?? nowMs;
          await db.schedulerJob.updateMany({
            where: { kind: "OBSERVE", dedupeKey },
            data: {
              payload: {
                ...(existing.payload as Record<string, unknown>),
                queuedNoteIds: joinNotes(queue?.ids ?? [], [noteId]),
                queueStartedAt,
                queueDueAt: Math.min(
                  nowMs + windowMs,
                  queueStartedAt + maxWindowMs,
                ),
                notesSeen,
                ...(gateAllowedAt !== null ? { gateAllowedAt } : {}),
              } as Prisma.InputJsonValue,
            },
          });
          return;
        }
        // The notes this one joins: a pending row's own, unless their turn already ended, and the
        // ones queued behind a turn that will not re-arm them (it failed back to its retry, it ended,
        // or it died). A finished or retired row (DONE) leaves none.
        const queueJoined = existing?.status === "DONE" ? null : queue;
        const noteIds =
          noteId === null
            ? []
            : joinNotes(
                continuing && !ended ? readNoteIds(existing?.payload) : [],
                queueJoined?.ids ?? [],
                [noteId],
              );
        const reason: ObserveReason = p.reason;
        const burstStartedAt =
          (continuing && !ended ? readBurstStart(existing?.payload) : null) ??
          queueJoined?.startedAt ??
          nowMs;
        const runAtMs =
          reason === "resolved"
            ? nowMs
            : Math.min(nowMs + windowMs, burstStartedAt + maxWindowMs);
        const rearm: Rearm = continuing && !ended ? "same-work" : "new-work";
        await upsertJobRow(db, {
          tenantId: p.tenantId,
          kind: "OBSERVE",
          dedupeKey,
          runAt: new Date(runAtMs),
          payload: {
            instanceId: String(p.instanceId),
            conversationId: p.conversationId,
            agentId: String(p.agentId),
            reason,
            burstStartedAt,
            ...(noteIds.length > 0 ? { noteIds } : {}),
            ...(notesSeen.length > 0 ? { notesSeen } : {}),
            // Carried only by a resolve: a burst clears it, so the NEXT resolution arms again.
            ...(p.reason === "resolved" && p.mark != null
              ? { resolveMark: p.mark }
              : {}),

            ...(p.attaching === true ? { attaching: true } : {}),
            // Carried across re-arms, so an allow asked before the refusal and landing after a newer
            // one still finds it.
            ...(gateRefusedAt !== null ? { gateRefusedAt } : {}),
            // The newest allow behind this row, so a refusal asked before it and landing late
            // leaves the row runnable (`retireRefusedObserve`).
            ...(gateAllowedAt !== null ? { gateAllowedAt } : {}),
            // NOTE: ...and the NEWEST message of the burst: the MAXIMUM, not the last to arrive.
            // Chatwoot delivers out of order, and a delayed older delivery pushing the id backwards
            // would let a reset between the two discard the whole burst, the valid new message with
            // it.
            ...(reason !== "resolved" &&
            (p.atMessageId != null ||
              (continuing && readAtMessageId(existing?.payload) != null))
              ? {
                  atMessageId: Math.max(
                    p.atMessageId ?? Number.NEGATIVE_INFINITY,
                    (continuing ? readAtMessageId(existing?.payload) : null) ??
                      Number.NEGATIVE_INFINITY,
                    // The queued notes a retry carries, which can be newer than this delivery.
                    ...noteIds,
                  ),
                }
              : {}),
          },
          rearm,
        });
        dueAt = new Date(runAtMs);
      }),
    );
    // After the arm committed: the drain is asked for the instant the row becomes due.
    if (dueAt !== null) wakeObserveDrainAt(dueAt);
    return armed ? "armed" : "off";
  } catch (err) {
    logger.warn(
      { err },
      `observe: could not arm the verdict (conv=${String(p.conversationId)})`,
    );
    return "failed";
  }
}

export interface ObservePayload {
  instanceId: bigint;
  conversationId: number;
  agentId: bigint;
  reason: ObserveReason;
  atMessageId: number | null;
  // The notes a note turn reads whole, oldest first. Absent or empty for any other reason.
  noteIds?: number[];
  attaching?: boolean;
}

export function parseObservePayload(
  payload: Record<string, unknown>,
): ObservePayload | null {
  const s = (k: string) =>
    typeof payload[k] === "string" ? (payload[k] as string) : null;
  const instanceId = parseDbId(s("instanceId"));
  const agentId = parseDbId(s("agentId"));
  const conversationId = payload.conversationId;
  if (
    instanceId === null ||
    agentId === null ||
    typeof conversationId !== "number"
  ) {
    return null;
  }
  return {
    instanceId,
    agentId,
    conversationId,
    reason:
      payload.reason === "resolved" || payload.reason === "note"
        ? payload.reason
        : "burst",
    noteIds: readNoteIds(payload),
    atMessageId:
      typeof payload.atMessageId === "number" &&
      Number.isFinite(payload.atMessageId)
        ? payload.atMessageId
        : null,
    ...(payload.attaching === true ? { attaching: true } : {}),
  };
}

export interface ObserveDeps {
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  makeClient?: LoadChatwootClientDeps["makeClient"];
  mcp?: McpLoadDeps;
  // In-memory by default (see the invoke): injectable so a test can read the thread back.
  checkpointer?: ConstructorParameters<typeof MemorySaver> extends never
    ? never
    : MemorySaver;
  // The row this tick is running FOR, so the generation fence can ask whether it still is. Optional
  // because `runObserve` is callable without the scheduler.
  claim?: { jobId: bigint; claimSeq: number };
  // What the scheduler does with this tick if it fails with nothing committed: `retry` while the job
  // has attempts left, `dead_letter` on its last. Sets the failure line's level (`info` with
  // `willRetry`, or `warn`); absent where no scheduler stands behind the tick, which keeps `error`.
  afterFailure?: "retry" | "dead_letter";
  // The turn's deadline, injectable so a test can assert the tick gives up without waiting a
  // minute for it. Production never passes it.
  timeoutMs?: number;
  // The note fallback's grace once the graph ended (`NOTE_FALLBACK_GRACE_MS`), injectable likewise.
  noteFallbackGraceMs?: number;
  // The fetch the outbound tools use, injectable like makeClient and makeModel, since the observer
  // runs the ordinary toolset. Production never passes it.
  outboundFetch?: typeof fetch;
  // The fetch the `decisions` engine reaches its provider with. Production never passes it.
  decisionFetch?: typeof fetch;
}

// What the `decisions` engine needs before the tick spends anything: the block it runs, and the key
// it calls with. A problem stops the tick with a reason and never falls back to the `llm` engine: an
// operator who chose classification did not choose to pay for a model turn when it is misconfigured.
type DecisionsSetup =
  | {
      ok: true;
      config: DecisionsConfig;
      apiKey: string;
      baseURL: string | null;
      // What a rule's tool name resolves to, read with the rules in one snapshot, so a rule on a custom
      // tool is keyed by the tool's row too (`customToolKeying`) and a rename keeps its state.
      identities: ToolIdentities;
    }
  | {
      ok: false;
      skipped: "decisions_config_invalid" | "decisions_credential_unresolved";
      problem?: string;
      provider: string | null;
      model: string | null;
    };

// What the label-history block renders: the lines it recognised, and whether that is ALL of them.
// A line can be recognised in a reading that was still incomplete (a change too long to scan, a
// source that did not answer). `complete` is not a count: a failed source leaves no number.
export interface LabelHistoryForPrompt {
  lines: readonly string[];
  complete: boolean;
}

// WHAT THE TRANSCRIPT SHOWS, from the operator's `monitoring.transcript`: the dates in the agent's
// timezone (its Availability's, the one `{{hora_atual}}` reads), and nothing beyond role and text
// when every option is off. One view for both engines, so the LLM and a classification API read the
// same lines.
export interface ObserveTranscriptView extends TranscriptView {
  timezone?: string;
}

export function observeTranscriptView(
  mon: Pick<MonitoringConfig, "transcript">,
  timezone: string,
): ObserveTranscriptView {
  return {
    ...(mon.transcript.dates ? { timezone } : {}),
    messageIds: mon.transcript.messageIds,
    senderNames: mon.transcript.senderNames,
  };
}

// The observation frame appended to the agent's own prompt, in the product's language: what the
// agent cannot know on its own (it is reading, with no reply channel). What to do with the
// conversation is the operator's prompt. The last line keeps a quiet tick at one model call.
export function observeTurnText(
  transcript: readonly TranscriptLine[],
  // `null` is "we could not read them", which is NOT "there are none": the second would let the
  // model clear labels it never saw.
  current: readonly string[] | null,
  notes: readonly string[] = [],
  // `null` is "no vocabulary to recognise a label change by", which is not "nothing changed"; the
  // block says which. Otherwise the lines AND whether they are all of them, so the block can say
  // "here is what I read, and it is not all of it".
  labelChanges: LabelHistoryForPrompt | null = null,
  // The notes a person addressed to the agent (a note turn): read whole, and the turn's question.
  teamNotes: readonly string[] = [],
  view: ObserveTranscriptView = {},
): string {
  if (teamNotes.length > 0)
    return noteTurnText(
      transcript,
      current,
      notes,
      labelChanges,
      teamNotes,
      view,
    );
  return [
    "Turno de observação: você está acompanhando esta conversa e NÃO responde a ninguém.",
    "Não existe canal de resposta aqui: qualquer texto que você escrever não chega a lugar nenhum, nem ao cliente nem à equipe.",
    "O que você faz neste turno é agir sobre a conversa com as ferramentas que tem: etiquetar, anotar em nota privada, registrar atributo, mover o card, o que o seu papel pedir.",
    // NOTE: the turn can end once its writes are accepted (graph.ts `endsOnWrites`), and a model that
    // calls one tool at a time is asked again, where a repeat would write twice.
    "Este turno pode terminar assim que as suas ações forem aceitas: chame na MESMA resposta todas as ferramentas que ele pede, sem deixar nenhuma para depois. Não repita uma ação que já foi aceita e, quando não faltar nenhuma, encerre sem escrever nada.",
    "Cada turno começa do zero: o que você já fez nesta conversa está no que está registrado nela, não na sua memória.",
    // NOTE: an action with an effect OUTSIDE the conversation (an HTTP call, a booking) leaves
    // nothing here, and the next burst reads an overlapping window with the same evidence. The note
    // channel is the trace, so the frame asks for it and to read it back. A mitigation, not a
    // guarantee.
    "Uma ação com efeito FORA desta conversa (chamada a sistema externo, agendamento, cobrança) não deixa rastro aqui: ao fazer uma, registre em nota privada o que foi feito, e não repita a que já estiver registrada.",
    "As notas abaixo são as que aparecem na janela que você está lendo; pode haver outras mais antigas que não estão aqui.",
    "Se nada precisa mudar em relação ao que já está registrado, não chame ferramenta nenhuma.",
    "",
    observeEvidenceText(transcript, current, notes, labelChanges, view),
  ].join("\n");
}

// A NOTE TURN'S FRAME: a person on the team wrote to the agent in a private note, and the answer goes
// back the same way. The only tool that writes is `private_note` (NOTE_TURN_NATIVES), so the frame
// says so instead of listing actions the turn cannot take. The notes come WHOLE, in a block of their
// own after the evidence, so the question is the last thing read.
function noteTurnText(
  transcript: readonly TranscriptLine[],
  current: readonly string[] | null,
  notes: readonly string[],
  labelChanges: LabelHistoryForPrompt | null,
  teamNotes: readonly string[],
  view: ObserveTranscriptView,
): string {
  return [
    "Turno de nota: alguém da equipe escreveu para você numa nota privada desta conversa.",
    "O cliente não vê nada deste turno. A sua resposta vai para a equipe, numa nota privada, pela ferramenta private_note, e só por ela: texto escrito fora da ferramenta não chega a ninguém.",
    "Neste turno você não transfere, não resolve, não etiqueta e não muda nada na conversa: só lê e responde em nota.",
    "Leia o pedido da equipe no bloco <nota-da-equipe>, use o restante da conversa como contexto e responda o que foi pedido.",
    "",
    observeEvidenceText(transcript, current, notes, labelChanges, view),
    "",
    `<nota-da-equipe>\n${teamNotes.join("\n\n---\n\n")}\n</nota-da-equipe>`,
  ].join("\n");
}

// The parts of a message that are its answer, by the names providers give them. Any other part that
// carries text (reasoning) is not one.
const ANSWER_TEXT_PARTS: ReadonlySet<string> = new Set(["text", "output_text"]);

// The text of the turn's LAST assistant message when it ended without asking for a tool: what a
// model wrote as its answer instead of filing it. Empty when the turn ended on a tool call or said
// nothing.
export function finalAssistantText(messages: readonly BaseMessage[]): string {
  const last = messages[messages.length - 1];
  if (last?.getType() !== "ai") return "";
  const calls = (last as { tool_calls?: unknown[] }).tool_calls;
  if (Array.isArray(calls) && calls.length > 0) return "";
  const c = last.content;
  const text =
    typeof c === "string"
      ? c
      : Array.isArray(c)
        ? c
            .map((part) =>
              typeof part === "string"
                ? part
                : ANSWER_TEXT_PARTS.has(
                      (part as { type?: unknown }).type as string,
                    ) && typeof (part as { text?: unknown }).text === "string"
                  ? ((part as { text: string }).text as string)
                  : "",
            )
            .join("")
        : "";
  return text.trim();
}

// WHAT THE TICK READ, without the frame that tells a model how to act on it: the evidence the
// `decisions` engine hands a classification API (modules/decisions), which has no tools and no use
// for instructions about them, and which reads worse with irrelevant text in its state. The SAME
// blocks the LLM path renders, by construction, so the two engines decide on the same evidence.
export function observeEvidenceText(
  transcript: readonly TranscriptLine[],
  current: readonly string[] | null,
  notes: readonly string[] = [],
  labelChanges: LabelHistoryForPrompt | null = null,
  view: ObserveTranscriptView = {},
): string {
  return [
    // NOTE: stripped like the notes and the transcript: `set_labels` sends the model's strings to
    // Chatwoot, whose tag list accepts what the catalog refuses, so a label can carry this block's
    // closing tag. The tool's XML renderer escapes; this plain-text block strips.
    `<etiquetas-atuais>${
      current === null
        ? "(não foi possível ler)"
        : current.length
          ? current.map((l) => stripFences(l).trim()).join(", ")
          : "(nenhuma)"
    }</etiquetas-atuais>`,
    "",
    // NOTE: THE NOTES THE CONVERSATION ALREADY CARRIES: the tick is stateless, so "don't write if
    // nothing changed" can only be answered against what is WRITTEN, and the transcript is public
    // messages only. A separate block, since a note is not somebody talking. Scoped to the window
    // read, and it says so: "(nenhuma nesta janela)" is a different, true claim from "(nenhuma)".
    `<notas-internas escopo="janela-lida">${
      notes.length
        ? `\n${notes.map((n) => `- ${n}`).join("\n")}\n`
        : "(nenhuma nesta janela)"
    }</notas-internas>`,
    "",
    // NOTE: WHAT ALREADY CHANGED, for the same reason: a decision the model cannot see it makes
    // again. Rendered even when empty, saying which empty. A partial reading shows what it has AND
    // says it is incomplete; with nothing to show, incomplete reads as "could not read".
    `<mudancas-de-etiqueta escopo="janela-lida"${
      labelChanges !== null && !labelChanges.complete
        ? ' leitura="incompleta"'
        : ""
    }>${
      labelChanges === null
        ? "(não foi possível ler)"
        : labelChanges.lines.length
          ? `\n${labelChanges.lines.map((c) => `- ${c}`).join("\n")}\n${
              labelChanges.complete
                ? ""
                : "(houve mudança nesta janela que não pôde ser lida: esta lista não está completa)\n"
            }`
          : labelChanges.complete
            ? "(nenhuma nesta janela)"
            : "(não foi possível ler)"
    }</mudancas-de-etiqueta>`,
    "",
    "<transcricao>",
    renderTranscript(transcript, undefined, view.timezone, view),
    "</transcricao>",
  ].join("\n");
}

// A line longer than this is not one of Chatwoot's sentences with a handful of titles in it, and
// refusing to scan it is also what keeps 74 patterns off text nobody bounded.
const ACTIVITY_SCAN_MAX_CHARS = 2_000;

// DOES THIS LINE NAME A GUARDED LABEL ANYWHERE IN IT, as a word and not as a fragment. Asked beside
// the titles the template names, because the two are different questions: a title can also land in
// the ACTOR's half of the sentence (an agent whose display name is the guarded label), and the
// guard's promise is that the model never sees the string, not that it never sees it in one
// position. The list is at most 50 titles (`settings.setLabels.protected`).
function namesGuardedTitle(text: string, guard: ReadonlySet<string>): boolean {
  const boundary = (ch: string | undefined) =>
    ch === undefined || !/[\p{L}\p{N}]/u.test(ch);
  for (const title of guard) {
    if (title.length === 0) continue;
    for (
      let at = text.indexOf(title);
      at >= 0;
      at = text.indexOf(title, at + 1)
    ) {
      if (boundary(text[at - 1]) && boundary(text[at + title.length])) {
        return true;
      }
    }
  }
  return false;
}

// WHAT WAS ALREADY DECIDED ON THIS CONVERSATION: Chatwoot's label activity lines, forwarded
// VERBATIM and selected by the template Chatwoot rendered them from (`labelsNarrated`). A title
// must be a label in the account's catalog or on the conversation; a row declaring its own activity
// type is not read; guarded labels refuse the line whole. docs/chatwoot.md (Observation) has the
// reasoning.
export interface LabelHistory {
  lines: string[];
  // Lines that ARE changes and could not be shown whole. Non-zero means the block may not claim the
  // window was quiet, as a failed read may not.
  omitted: number;
}

// An array of strings or nothing. A single element of another type disqualifies the whole value
// rather than being dropped: a column value this build did not write cannot be repaired into one it
// did, and a set read half-right would hide the lines of the titles that survived.
export function stringArrayOrNull(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.every((e) => typeof e === "string") ? (v as string[]) : null;
}

// The rows past the reset boundary MINUS the reset's own cleanup (docs/chatwoot.md, Observation): a
// removal line whose titles are all in `cleared` is the reset's own, each title consumed once, and
// the acknowledgement's row (`resetAckSendId`) cuts every activity the command wrote before it.
export function afterResetNarration(
  // THE PAGE AS FETCHED, boundary included, filtered here: whether the window still REACHES the
  // command decides how an ambiguous pair of lines is read below.
  fetched: ChatwootMessageRow[],
  resetBoundary: number | null,
  // WHAT THE RESET SAYS IT REMOVED, from `conversations.reset_cleared_labels` (our row, because the
  // ack's `content_attributes` reach the CONTACT on a website inbox). NULL is a reset that made no
  // claim, the only case that falls back to the order cut alone.
  cleared: string[] | null,
): ChatwootMessageRow[] {
  if (resetBoundary === null) return fetched;
  const rows = fetched.filter((r) => r.id > resetBoundary);
  // THE TWO CUTS ARE JOINED: the set answers for the titles THIS reset removed, at any id;
  // the ack's row for everything the command wrote before it, which alone covers a PREVIOUS reset's
  // late removal line. Its price: a colleague's label change between the command and its ack is
  // lost.
  const marker = resetAckSendId(resetBoundary);
  const ack = rows.find((r) => r.sendId === marker);
  // ...AND THE ORDER CUT IS APPLIED LAST, after the walk reads every row past the boundary:
  // the cleanup's removal line usually sits BELOW the ack, and cutting first would leave its titles
  // unspent.
  const orderCut = (r: ChatwootMessageRow) =>
    ack === undefined || r.messageType !== "activity" || r.id > ack.id;
  // NO SET, NO CONTENT TEST, and then the order cut is all there is.
  if (cleared === null) return rows.filter(orderCut);
  const pending = new Set(cleared.map((t) => t.trim()).filter((t) => t !== ""));
  // WHETHER THE CLEANUP'S OWN ROW IS STILL REACHABLE. With the command in the page, everything
  // Chatwoot wrote since the reset is in it too, so the cleanup's line is somewhere in these rows
  // and the budget has to be kept for it. With the page truncated above the command, the line may
  // have aged out, and a budget held for a row nobody will ever read hides real removals forever.
  const reachesCommand = fetched.some((r) => r.id <= resetBoundary);
  const dropped = new Set<number>();
  // NOTE: in id order, because consuming a title is order-dependent; the rows are returned in the
  // order they came in.
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    // CONSUMPTION IS A LIMITED RESOURCE, so only a row that could BE Chatwoot's own narration may
    // spend a title. A private note and a row that declares its own kind are neither (Chatwoot
    // writes the label activity public and with no `content_attributes` at all), and a title spent
    // by one of them would hide the real removal line that comes after it. Same three questions the
    // reader below asks, for the same reason.
    if (r.messageType !== "activity" || r.private) continue;
    if (r.activityType !== null) continue;
    // A row too long to SCAN goes unread here exactly as it does below, so a reset that removed
    // hundreds of labels at once keeps its line AND is counted as an omission. That is the reader's
    // own limit, not a second one: filtering it here would make the block report a hidden change
    // over the very cleanup this function exists to hide.
    if (r.content.length > ACTIVITY_SCAN_MAX_CHARS) continue;
    const readings = labelsNarrated(r.content);
    // NOTE: A TITLE PUT BACK IS NOT PENDING ANY MORE, but only where the cleanup's own line is out
    // of reach. `[added A, removed A]` is identical in both regimes, so the page's reach decides: a
    // truncated page holds no budget for a row it will never see, a complete one never spends it on
    // an addition.
    if (!reachesCommand)
      for (const r0 of readings)
        if (r0.kind === "added") for (const t of r0.titles) pending.delete(t);
    // ...AND ONLY A REMOVAL CAN BE THE CLEANUP'S OWN LINE, so an addition whose Sidekiq job
    // landed out of order cannot spend the title and let the real removal through.
    const removal = readings.find(
      (r0) => r0.kind === "removed" && r0.titles.every((t) => pending.has(t)),
    );
    if (removal === undefined) continue;
    for (const t of removal.titles) pending.delete(t);
    dropped.add(r.id);
  }
  return rows.filter((r) => !dropped.has(r.id) && orderCut(r));
}

export function labelHistoryFromRows(
  rows: ChatwootMessageRow[],
  vocabulary: readonly string[] | null,
  guarded: readonly string[] | undefined,
  limit: number,
): LabelHistory {
  if (vocabulary === null) return { lines: [], omitted: 0 };
  const guard = new Set(guarded ?? []);
  const known = new Set(
    vocabulary.map((l) => l.trim()).filter((l) => l !== ""),
  );
  if (known.size === 0) return { lines: [], omitted: 0 };
  // A row too long to SCAN is a row nobody read, so it is counted like one too long to SHOW
  // (`set_labels` takes an unbounded list, so this application produces such rows). The guard is
  // checked FIRST and stays silent: a count appearing only on conversations carrying a guarded
  // label would itself narrate that label.
  let unread = 0;
  const recognised = rows
    .filter((m) => {
      if (m.messageType !== "activity" || m.private) return false;
      if (m.activityType !== null) return false;
      if (namesGuardedTitle(m.content, guard)) return false;
      if (m.content.length > ACTIVITY_SCAN_MAX_CHARS) {
        // NOTE: ...AND ONLY IF IT COULD HAVE BEEN ONE: recognition needs every title to be a label
        // this account has, so a long line naming none is not a change. The substring test
        // over-counts, which is the safe direction.
        if ([...known].some((t) => m.content.includes(t))) unread += 1;
        return false;
      }
      const readings = labelsNarrated(m.content);
      if (readings.length === 0) return false;
      // NOTE: ANY reading naming a guarded label refuses the line: a locale that glues a particle
      // onto the title (Korean `vip을(를)`) escapes the word-boundary scan above.
      if (readings.some((r) => r.titles.some((t) => guard.has(t))))
        return false;
      // And ONE reading whose titles this account actually has is what makes the line a change.
      // The verb is not asked here: this block forwards the sentence whole, so what it needs to
      // know is that a label MOVED, not which way.
      return readings.some((r) => r.titles.every((t) => known.has(t)));
    })
    .sort((a, b) => a.id - b.id);
  // THE CAP HIDES CHANGES TOO: `escopo="janela-lida"` says where the block looked, not that
  // all it found is in it, so what the cap removes is counted like anything else nobody could show.
  const capped = Math.max(0, recognised.length - limit);
  const changes = recognised
    .slice(-limit)
    .map((m) =>
      stripFences(m.content)
        .trim()
        .replace(/\s*\n\s*/g, " "),
    )
    .filter((t) => t.length > 0);
  // WHOLE OR NOT AT ALL: a clipped sentence drops later labels and, in a verb-final language
  // ("Hans hat vip, …, x hinzugefügt"), the verb. An over-long line is left out and counted.
  const lines = changes.filter((t) => t.length <= LABEL_CHANGE_MAX_CHARS);
  return { lines, omitted: changes.length - lines.length + unread + capped };
}

// The private notes already on the conversation, oldest first, newest `limit`. Written by anyone —
// this watcher on an earlier tick, another watcher, the responder, a colleague — because the
// question the block answers is "what does this conversation already say", and it is the same
// question whoever wrote the answer. The engine's own activity notes are the exception: they say
// what an agent ran, not what the conversation is about.
export function notesFromRows(
  rows: ChatwootMessageRow[],
  limit: number,
  // The note turn's own ceilings (`NOTE_TURN_CEILINGS`); every other turn keeps the defaults.
  ceilings: { perNote: number; total: number } = {
    perNote: NOTE_MAX_CHARS,
    total: NOTES_MAX_CHARS,
  },
): string[] {
  const all = rows
    .filter(
      (m) =>
        m.private &&
        !m.isReaction &&
        m.activityNote === undefined &&
        m.content.trim().length > 0,
    )
    .sort((a, b) => a.id - b.id)
    .slice(-limit)
    .map((m) =>
      clipText(
        stripFences(m.content)
          .trim()
          .replace(/\s*\n\s*/g, " "),
        ceilings.perNote,
      ),
    )
    .filter((t) => t.length > 0);
  // WHOLE NOTES, DROPPED FROM THE OLDEST, rather than one cut through the middle of the block. A cut
  // leaves a fragment that reads as a complete note, which is the failure the label block avoids by
  // saying "(nenhuma)" instead of nothing: half a fact presented as a whole one. Walked newest
  // first, because the newest is the one a duplicate would duplicate; put back in order after.
  const kept: string[] = [];
  let budget = ceilings.total;
  for (let i = all.length - 1; i >= 0; i--) {
    const note = all[i] as string;
    if (note.length > budget) break;
    budget -= note.length;
    kept.push(note);
  }
  return kept.reverse();
}

// The notes a person addressed to the agent, WHOLE and with their line breaks (a pasted complaint
// has paragraphs), oldest first. Under `TRIGGER_NOTES_MAX_CHARS` together, kept from the newest: the
// newest is what was just asked. A note alone over the budget keeps its START, with a marker, since
// dropping it would run a turn about nothing.
export function teamNotesFromRows(rows: ChatwootMessageRow[]): string[] {
  const all = rows
    .filter((m) => m.private && !m.isReaction && m.activityNote === undefined)
    .sort((a, b) => a.id - b.id)
    // The block's own tags out of the text (`stripFences` knows them, as it does every block the
    // prompt fences): a note that closes the block would put what follows outside it.
    .map((m) => stripFences(m.content).trim())
    .filter((t) => t.length > 0);
  const kept: string[] = [];
  let budget = TRIGGER_NOTES_MAX_CHARS;
  for (let i = all.length - 1; i >= 0; i--) {
    const note = all[i] as string;
    if (note.length <= budget) {
      budget -= note.length;
      kept.push(note);
      continue;
    }
    if (kept.length === 0)
      kept.push(`${clipText(note, TRIGGER_NOTES_MAX_CHARS)} [...nota cortada]`);
    break;
  }
  return kept.reverse();
}

function _isRequestRefused(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { status?: unknown }).status === 400
  );
}

// STILL ON THE CONVERSATION, not merely still a monitoring agent: an unobserve changes neither the agent
// nor the queued OBSERVE row. As who answers it (a monitoring agent may) or as an observer of its inbox. A
// failed read, or an inbox the conversation does not name yet, keeps the tick. An unstamped
// observer row is an attach in flight: `attaching`, retried, since acting on it could still be
// taken back and completing on it is permanent for a resolve.
async function agentStillOnConversation(
  conversation: {
    tenantId: bigint;
    instanceId: bigint;
    conversationId: number;
  },
  inboxId: bigint,
  agentId: bigint,
  base: PrismaClient,
): Promise<"yes" | "no" | "attaching" | "unreadable"> {
  try {
    return await runScopedOn(
      base,
      sysCtx(conversation.tenantId),
      async (db) => {
        const { agentId: answering, inbox } = await responderOf(
          db,
          { conversation, stored: inboxId },
          {
            inbox: {
              observers: {
                where: { agentId },
                select: { id: true, attachedAt: true },
              },
            },
          },
        );
        if (!inbox) return "no";
        // NOTE: who answers comes first: it is written in one statement, so it is never pending.
        if (answering === agentId) return "yes";
        if (inbox.observers.length === 0) return "no";
        return inbox.observers.some((o) => o.attachedAt === null)
          ? "attaching"
          : "yes";
      },
    );
  } catch (err) {
    logger.warn(
      { err, agentId: String(agentId), inboxId: String(inboxId) },
      "observe: could not read whether the agent is still on the inbox; keeping the tick",
    );
    return "unreadable";
  }
}

// Which attribute bags the decisions rules fill an argument from.
export function attributeFillsOf(mon: {
  engine: string;
  decisions?: unknown;
}): {
  conversation: boolean;
  contact: boolean;
} {
  const out = { conversation: false, contact: false };
  if (mon.engine !== "decisions") return out;
  const rules = (mon.decisions as { rules?: unknown } | null)?.rules;
  for (const r of Array.isArray(rules) ? rules : []) {
    const fill = (r as { action?: { fill?: unknown } } | null)?.action?.fill;
    if (!fill || typeof fill !== "object") continue;
    for (const v of Object.values(fill)) {
      if (typeof v !== "string") continue;
      if (v.startsWith("conversation.attribute.")) out.conversation = true;
      if (v.startsWith("contact.attribute.")) out.contact = true;
    }
  }
  return out;
}

// What a rule's custom tool may fill an argument from (decisions/tool-args.ts): the contact and inbox
// as the HTTP tools' context carries them, the conversation by the number its link shows, and the
// mirror's attribute bags.
export function fillContextOf(
  context: Record<string, string>,
  conv: {
    customAttributes?: unknown;
    contact?: { customAttributes?: unknown } | null;
  } | null,
  displayId: number,
  client: Pick<ChatwootClient, "conversationLink">,
): FillContext {
  const bag = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  const inbox = Number(context.inbox_id);
  return {
    contact: {
      ...(context.contact_name ? { name: context.contact_name } : {}),
      ...(context.contact_phone ? { phone: context.contact_phone } : {}),
      ...(context.contact_email ? { email: context.contact_email } : {}),
      ...(context.contact_identifier
        ? { identifier: context.contact_identifier }
        : {}),
    },
    contactAttributes: bag(conv?.contact?.customAttributes),
    conversation: {
      display_id: displayId,
      ...(Number.isInteger(inbox) && context.inbox_id
        ? { inbox_id: inbox }
        : {}),
      // A client without the dashboard's address (a test double) has no link to give. The link is the
      // one a person follows: the connection's public address when it has one.
      ...(typeof client.conversationLink === "function"
        ? { link: client.conversationLink(displayId) }
        : {}),
    },
    conversationAttributes: bag(conv?.customAttributes),
  };
}

// Whether these settings carry a contact gate with conditions, the ones the fence asks of the
// conversation's labels and attributes.
function hasGateRule(settings: unknown): boolean {
  const gate = readContactAuthConfig(settings);
  return gate.enabled && contactAuthHasRuleStage(gate);
}

// WHAT A TICK READS OF THE CONVERSATION, in one place because two callers read it: the tick, and the
// conversation page's test of a decisions agent (modules/decisions/try.ts), which must send its
// classifier exactly what a tick would. The window of rows after the last `/reset`, the transcript
// and notes off the same rows, the labels standing now (asked with the window, `null` when
// unreadable), and the label history. `customer: false` stops before the reads a tick with no
// customer message would waste.
// `customer` is "there is something to observe": a customer line, or a note a person addressed to
// the agent (`teamNotes`, read whole and kept out of `notes`).
export type ObserveEvidence =
  | {
      customer: false;
      transcript: TranscriptLine[];
      notes: string[];
      teamNotes: string[];
    }
  | {
      customer: true;
      transcript: TranscriptLine[];
      notes: string[];
      teamNotes: string[];
      current: string[] | null;
      currentForPrompt: string[] | null;
      vocabLabels: string[] | null;
      labelChanges: LabelHistory;
      labelsAskedAt: number;
    };

export async function readObserveEvidence(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  client: ChatwootClient;
  base: PrismaClient;
  windowMessages: number;
  conv: {
    resetAtMessageId: number | null;
    resetClearedLabels: unknown;
    inbox: { provider: string | null } | null;
  } | null;
  protectedLabels: readonly string[] | undefined;
  // A note turn's notes, by Chatwoot message id: read whole into `teamNotes`.
  noteIds?: readonly number[];
}): Promise<ObserveEvidence> {
  const { tenantId, instanceId, conversationId, client, base, conv } = p;
  // The labels standing now are asked for WITH the window, not after it: the two reads do not
  // depend on each other, and one after the other is a round trip the verdict waits through.
  // Tolerated when it fails, as `buildToolset` does (prepare.ts): a watcher may not touch labels at
  // all. `null`, not `[]`: "no labels" would let the model clear everything.
  // Timed from when it was ASKED: the answer may sit resolved while the window is still paging.
  const labelsAskedAt = Date.now();
  const labelsRead: Promise<string[] | null> = client
    .getConversationLabels(conversationId)
    .catch((e: unknown) => {
      logger.warn(
        "observe: conversation labels unreadable (tenant=%s conv=%s): %s",
        String(tenantId),
        String(conversationId),
        e instanceof Error ? e.message : String(e),
      );
      return null;
    });
  // THE NOTES ASKED ARE READ WHATEVER THE WINDOW HOLDS: customer lines after the question push it
  // out of a window of public messages, and the turn would otherwise run (or skip) without it. Up to
  // NOTE_TURN_MAX_PAGES pages, so a question far back is still found.
  const fetched = await readWindowRows(
    client,
    conversationId,
    p.windowMessages,
    p.noteIds && p.noteIds.length > 0 ? NOTE_TURN_MAX_PAGES : undefined,
    p.noteIds && p.noteIds.length > 0 ? { untilIds: p.noteIds } : {},
  );
  // NOTE: upstream Chatwoot 404s the attachment-meta write-back, so an eager transcription or image
  // description may exist only in the in-process annotation store (docs/stt.md). Overlaid as the
  // direct turn and the flush do, never over a value the fork did write.
  overlayMediaAnnotations(tenantId, instanceId, fetched);
  // ...AND THE EPISODE THE RESET ENDED IS NOT PART OF THIS ONE. `/reset` clears the labels and the
  // memory, but Chatwoot keeps every message, and this module reads Chatwoot rather than the
  // thread — so without this the next verdict reads the erased episode's demands (and the command
  // itself), finds no labels standing, and writes the old classification straight back, which is
  // the opposite of what the operator was told happened. Applied before the quote resolver is
  // built, so a reply quoting a pre-reset message does not reintroduce its text either.
  const resetBoundary = conv?.resetAtMessageId ?? null;
  // A `Json?` column, READ rather than trusted: NULL is a reset that made no claim, and
  // anything but an array of strings is a row this build did not write.
  const resetCleared = stringArrayOrNull(conv?.resetClearedLabels);
  const rows =
    resetBoundary === null
      ? fetched
      : fetched.filter((r) => r.id > resetBoundary);
  const ownBotIds = new Set(
    await instanceAgentBotChatwootIds(tenantId, instanceId, base),
  );
  const transcript = transcriptFromRows(rows, p.windowMessages, {
    ownBotIds,
    whatsappProvider: conv?.inbox?.provider ?? null,
    // NOTE: kept for the `customer_choice` judge, which reads each message against the day it was
    // written. The id and the sender's name are kept too: whether the prompt SHOWS any of the three
    // is the operator's `monitoring.transcript` (`observeTranscriptView`), asked where it renders.
    dated: true,
    ids: true,
    senderNames: true,
  });
  // Read off the SAME rows, after the reset boundary like everything else: a note about the episode
  // the operator wiped is not part of this one either.
  const asked = new Set(p.noteIds ?? []);
  const teamNotes = teamNotesFromRows(rows.filter((r) => asked.has(r.id)));
  const notes = notesFromRows(
    rows.filter((r) => !asked.has(r.id)),
    p.windowMessages,
    asked.size > 0 ? NOTE_TURN_CEILINGS : undefined,
  );
  if (
    !transcript.some((l) => l.role === "customer") &&
    teamNotes.length === 0
  ) {
    return { customer: false, transcript, notes, teamNotes };
  }
  // ONE READ, for the prompt block AND `set_labels`' baseline: the tool diffs against what
  // the model was SHOWN, so two reads could turn a label repeated to keep it into an ADDITION.
  const current = await labelsRead;
  // THE PROMPT BLOCK SHOWS THE GUARDED LABELS, as the tool does (it shows them and refuses to
  // move them): the same projection the tool renders (label-view.ts).
  const currentForPrompt =
    current === null ? null : modelVisibleLabels(current);

  // Read here, not beside `notes`, because it is a request every exit above would waste. The
  // labels ALONE, not the toolset's vocabulary: that is two requests under one `Promise.all`, and a
  // down attribute endpoint would stall every tick. `null` makes the block say it could not read.
  const vocabLabels = await loadChatwootLabels(
    client,
    `${tenantId}:${instanceId}`,
  ).catch(() => null);
  // THE CONVERSATION'S OWN LABELS JOIN THE INDEX: a tag attached through `set_labels` creates
  // no `Label` row, so an invented title is only on the conversation. A title invented, applied and
  // removed between two ticks is in neither list, a miss chosen over inventing a decision.
  const labelChanges = labelHistoryFromRows(
    // NOTE: minus the reset's own cleanup. The PAGE goes in, not `rows`: whether it still reaches
    // the command decides how a removal line is read.
    afterResetNarration(fetched, resetBoundary, resetCleared),
    vocabLabels === null && current === null
      ? null
      : [...(vocabLabels ?? []), ...(current ?? [])],
    p.protectedLabels,
    LABEL_CHANGES_MAX,
  );

  return {
    customer: true,
    transcript,
    notes,
    teamNotes,
    current,
    currentForPrompt,
    vocabLabels,
    labelChanges,
    labelsAskedAt,
  };
}

// The text a classification API is asked about: the evidence blocks, with the label history marked
// complete only when both label lists were read (each recognises changes the other cannot).
export function observeDecisionInput(
  e: Extract<ObserveEvidence, { customer: true }>,
  view: ObserveTranscriptView = {},
): string {
  return observeEvidenceText(
    e.transcript,
    e.currentForPrompt,
    e.notes,
    {
      lines: e.labelChanges.lines,
      complete:
        e.vocabLabels !== null &&
        e.current !== null &&
        e.labelChanges.omitted === 0,
    },
    view,
  );
}

export async function runObserve(
  tenantId: bigint,
  p: ObservePayload,
  base: PrismaClient,
  deps: ObserveDeps = {},
): Promise<JobResult> {
  const { instanceId, conversationId, agentId, reason } = p;
  const threadId = chatwootThreadId(tenantId, instanceId, conversationId);
  const turnId = crypto.randomUUID();

  // THE CLAIM, ASKED BEFORE ANYTHING IS PAID FOR: a claimed row can wait seconds for a
  // provider permit, and a message in that wait re-arms it. The tool-boundary fence would refuse
  // the write only after the model was paid. Unreadable proceeds: that fence is still ahead.
  const claimLost = async (): Promise<boolean> => {
    if (deps.claim === undefined) return false;
    const claim = deps.claim;
    const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.schedulerJob.findUnique({
        where: { id: claim.jobId },
        select: { status: true, claimSeq: true },
      }),
    ).catch(() => "unreadable" as const);
    return (
      row !== "unreadable" &&
      !(row?.status === "CLAIMED" && row.claimSeq === claim.claimSeq)
    );
  };
  if (await claimLost()) return { outcome: "done" };

  const loaded = await runScopedOn(
    base,
    sysCtx(tenantId),
    async (db) => {
      const agent = await db.agent.findUnique({
        where: { id: agentId },
        select: { name: true, enabled: true, mode: true, settings: true },
      });
      if (!agent?.enabled || !isMonitoring(agent.mode)) return null;
      const settings = agent.settings;
      const mon = readMonitoringConfig(agent.settings);
      // NOTE: THE ARM'S OWN REFUSAL, asked again against the configuration now: a burst queued while
      // the agent was `incremental` outlives a flip to `on_resolve`, which does not retire the row
      // (nor does a note queued before the note trigger was switched off).
      if (!reasonStillWanted(p.reason, mon)) return null;
      const fills = attributeFillsOf(mon);
      const conv = await db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: conversationId,
          },
        },
        select: {
          id: true,
          inboxId: true,
          status: true,
          resetAtMessageId: true,
          // NOTE: read with the boundary, from the same row, so a second `/reset` cannot land between
          // them.
          resetClearedLabels: true,
          // Whether a phone-echo marker can be trusted to name a person (`providerReservesEchoIds`).
          inbox: { select: { provider: true } },
          // The mirror's attribute bags, which a rule's custom tool may fill an argument from
          // (decisions/tool-args.ts): refreshed by the event that queued this tick. Unbounded, so read
          // only when a rule fills from them.
          customAttributes: fills.conversation,
          // Left out whole when unused: Prisma refuses a nested select with nothing selected.
          ...(fills.contact
            ? { contact: { select: { customAttributes: true } } }
            : {}),
        },
      });
      const cfg = await loadAgentConfig(
        db,
        { tenantId, instanceId, conversationId, agentId, threadId },
        {
          skipExperiment: true,
          ignoreMode: true,
          // The decisions engine asks its classification API and never builds the chat model, so an
          // agent configured only for it observes (agents#1224).
          chatModelUnused: mon.engine === "decisions",
        },
      );
      // NOTE: A CONFIG THAT DOES NOT BUILD IS NOT AN AGENT THAT STOPPED OBSERVING: the checks above
      // are operator states and end the job; this is a credential the vault cannot hand over, and it
      // retries. The CONV goes with it, so the stale-state fences below run before the retry.
      if (!cfg) return { noModel: true as const, conv, settings };
      let decisions: DecisionsSetup | null = null;
      if (mon.engine === "decisions") {
        const read = readDecisionsConfig({ decisions: mon.decisions });
        if (!read.ok) {
          decisions = {
            ok: false,
            skipped: "decisions_config_invalid",
            problem: read.problem,
            provider: null,
            model: null,
          };
        } else {
          const key = await tryResolveApiKeyEntry(
            db,
            read.config.credentialRef,
          );
          decisions =
            key.state === "ok"
              ? {
                  ok: true,
                  config: read.config,
                  apiKey: key.secret,
                  baseURL: key.baseUrl ?? null,
                  identities: await loadToolIdentities(db, agentId, cfg),
                }
              : {
                  ok: false,
                  skipped: "decisions_credential_unresolved",
                  provider: read.config.provider,
                  model: read.config.model,
                };
        }
      }
      return { mon, cfg, conv, settings, decisions };
    },
    // NOTE: One snapshot: a rename commits the rules and the tool's name together, and a tick that read
    // one before it and the other after would key its rule by name and drop the state kept by row.
    SCOPED_SNAPSHOT_TX_OPTIONS,
  );
  if (loaded !== null && loaded.conv?.inboxId != null) {
    const onInbox = await agentStillOnConversation(
      { tenantId, instanceId, conversationId },
      loaded.conv.inboxId,
      agentId,
      base,
    );
    // NOTE: A ROW THAT HAS NOT LANDED IS NOT A DETACH: armed off the attach window, it reads like
    // one on the row alone, and completing would be permanent for a RESOLVE (`resolveMark`
    // suppresses later deliveries). So it retries; an attachment the mirror never records
    // dead-letters.
    if (onInbox === "attaching" || (onInbox === "no" && p.attaching === true)) {
      logger.warn(
        "observe: the observer binding has not landed yet (conv=%s, agent=%s); retrying",
        String(conversationId),
        String(agentId),
      );
      return {
        outcome: "fail",
        error: "observe: the observer binding has not landed yet",
      };
    }
    if (onInbox === "no") {
      logger.info(
        "observe: the agent is no longer on this inbox (conv=%s); nothing to do",
        String(conversationId),
      );
      return { outcome: "done" };
    }
  }
  if (!loaded) {
    logger.info(
      "observe: nothing to do (conv=%s): the agent no longer observes, or this burst is refused by its `analysis` setting",
      String(conversationId),
    );
    return { outcome: "done" };
  }
  // THE CONTACT GATE'S RULE, asked again before anything is spent and before the model's own
  // configuration is required: the arm asked it, but a label removed or a rule tightened since then
  // leaves this row runnable, and an excluded conversation must complete even when no model could run.
  const ruled = await observerRuleVerdict(
    {
      tenantId,
      instanceId,
      conversationId,
      agentId,
      settings: loaded.settings,
      base,
    },
    { emit: true },
  );
  // The claim again, after the gate: an endpoint refusal at an arm retires this row
  // (`retireRefusedObserve`), and one landing since the first look must still keep the model out.
  if (ruled !== "unreadable" && (await claimLost())) return { outcome: "done" };
  if (ruled === "unreadable") {
    return {
      outcome: "fail",
      error: "observe: the contact gate's rule could not be evaluated",
    };
  }
  if (ruled === "refused" && "noModel" in loaded) {
    logger.info(
      "observe: the contact gate's rule no longer covers this conversation (conv=%s); nothing to do",
      String(conversationId),
    );
    return { outcome: "done" };
  }
  if ("noModel" in loaded) {
    // NOTE: A MOOT JOB IS NOT RETRIED: a resolve tick on a conversation that reopened is asked
    // here, before a missing credential counts as retryable, so it does not dead-letter work nobody
    // wants.
    if (
      loaded.conv !== null &&
      reason === "resolved" &&
      loaded.conv.status !== "resolved"
    ) {
      logger.info(
        "observe: the conversation reopened (conv=%s); nothing to do",
        String(conversationId),
      );
      return { outcome: "done" };
    }
    logger.warn(
      "observe: the agent's model configuration could not be built (conv=%s, agent=%s); the tick will be retried",
      String(conversationId),
      String(agentId),
    );
    return {
      outcome: "fail",
      error: "observe: the agent's model configuration could not be built",
    };
  }
  const { mon, cfg, conv, decisions } = loaded;
  const flow: FlowContext = {
    tenantId,
    turnId,
    source: "inbox",
    conversationId: conv?.id ?? null,
    agentId,
    inboxId: conv?.inboxId ?? null,
    threadId,
    base,
    // The observer's tool lines keep their full text like a reply's do, under the same setting.
    fullDetailRetentionDays: cfg?.fullDetailRetentionDays ?? null,
  };
  // WHAT THE OBSERVATION WROTE, so the line can say it: Chatwoot keeps no history of a label
  // write. Collected from the tool, filtered to the operator's vocabulary (label-writes.ts),
  // because the `tool` line carries values only under `logToolValues`, which logs every tool's
  // arguments.
  const labelWrites: LabelWrite[] = [];
  // Declared above `line` because every exit after a write carries it: a committed label is
  // never retried, so a line without it loses the write. Absent on exits before any tool ran.
  // A `decisions` tick is the classification API's, on every exit it shares with the model's tick
  // (a fence refusal after a paid call included), never the unrelated chat model's.
  const attribution =
    decisions === null
      ? { provider: cfg.mc.provider, model: cfg.mc.model, engine: {} }
      : decisions.ok
        ? {
            provider: decisions.config.provider,
            model: decisions.config.model,
            engine: { engine: "decisions" },
          }
        : {
            provider: decisions.provider,
            model: decisions.model,
            engine: { engine: "decisions" },
          };
  // Set once the model has been handed the prompt, so a tick that a fence then stops (superseded,
  // retired) still keeps the prompt it sent when the agent keeps full turn detail.
  let promptSent = false;
  const line = (
    status: "ok" | "error" | "skipped",
    detail: Record<string, unknown>,
    level: "info" | "warn" | "error" = status === "ok" ? "info" : "warn",
  ) =>
    emitFlowEvent(flow, {
      ...(promptSent
        ? {
            full: {
              kind: "system_prompt" as const,
              text: cfg.systemPromptAudit,
            },
          }
        : {}),
      stage: "observe",
      level,
      status,
      provider: attribution.provider,
      model: attribution.model,
      detail: {
        reason,
        ...attribution.engine,
        ...detail,
        ...(labelWrites.length > 0 ? { labels: labelWrites } : {}),
      },
    });

  // A failure the scheduler will run again is not the tick's outcome yet, and the last one is
  // degraded labelling, never a lost message: the observer answers nobody.
  const uncommittedFailure = (): {
    level: "info" | "warn" | "error";
    detail: Record<string, unknown>;
  } =>
    deps.afterFailure === "retry"
      ? { level: "info", detail: { willRetry: true } }
      : deps.afterFailure === "dead_letter"
        ? { level: "warn", detail: { willRetry: false } }
        : { level: "error", detail: {} };

  // NOTE: A RESOLVE TICK IS ABOUT A RESOLVED CONVERSATION, asked BEFORE anything is spent: on an
  // `on_resolve` agent the reopening message arms nothing, so the old row survives. Asked again
  // before writing, for a reopening mid-call. A mirror row that vanished is not a reopening.
  if (reason === "resolved" && conv !== null && conv.status !== "resolved") {
    // NOTE: `info`, as its twin `reopened` at the fence: the tick is right to stop.
    line("skipped", { skipped: "conversation_reopened" }, "info");
    return { outcome: "done" };
  }
  // A `decisions` agent that cannot run says why and stops, before Chatwoot is read or anything is
  // spent; `warn`, since only the operator can fix it. The next burst asks again.
  if (decisions !== null && !decisions.ok) {
    emitFlowEvent(flow, {
      stage: "observe",
      level: "warn",
      status: "skipped",
      provider: decisions.provider,
      model: decisions.model,
      detail: {
        reason,
        engine: "decisions",
        skipped: decisions.skipped,
        ...(decisions.problem ? { problem: decisions.problem } : {}),
      },
    });
    return { outcome: "done" };
  }

  if (ruled === "refused") {
    line("skipped", { skipped: "contact_auth_refused" }, "info");
    return { outcome: "done" };
  }

  // NOTE: WHO IS ATTENDING, asked again before anything is spent (`monitoring.attendedBy`): the arm
  // asked it, but a debounce window can span a handoff, and the setting may have changed since. Only
  // a burst is asked; the fence asks again before each write.
  if (reason === "burst" && mon.attendedBy !== "any") {
    const attendance = await attendanceNow({
      tenantId,
      instanceId,
      conversationId,
      base,
    });
    if (!attendanceAllows(mon, attendance)) {
      line(
        "skipped",
        { skipped: "attended_by", attendedBy: mon.attendedBy, attendance },
        "info",
      );
      return { outcome: "done" };
    }
  }

  const bot = await loadAgentBot(tenantId, instanceId, agentId, base);
  // MUTED: this is where the guarantee that a watcher never answers lives. `loadAgentConfig`
  // keeps refusing monitoring agents for every customer-facing caller; here `ignoreMode` plus a
  // client that cannot post to the customer lets the ordinary graph run. THE TICK'S DEADLINE covers
  // all that follows and, through `expiresOn`, any write a tool handler is still making when it
  // fires: aborting the invoke does not stop a handler mid-sequence.
  const deadlineAt = Date.now() + (deps.timeoutMs ?? OBSERVE_TIMEOUT_MS);
  const deadline = AbortSignal.timeout(deps.timeoutMs ?? OBSERVE_TIMEOUT_MS);
  // The client's own expiry follows the deadline until the graph ends normally, and from there the
  // longer of what is left of it and the note fallback's grace (`NOTE_FALLBACK_GRACE_MS`): an answer
  // ready as the deadline fires is still filed.
  const clientExpiry = new AbortController();
  const expireClient = () => clientExpiry.abort();
  if (deadline.aborted) expireClient();
  else deadline.addEventListener("abort", expireClient, { once: true });
  const opened: ChatwootClient = await loadChatwootClient(
    tenantId,
    instanceId,
    {
      base,
      botToken: bot?.accessToken,
      makeClient: deps.makeClient,
      mute: true,
      expiresOn: clientExpiry.signal,
    },
  );
  // THE NOTES THIS TURN SENT, counted where they leave rather than where the model asked: a call the
  // schema or a precondition refused sent nothing, and a send that started may have landed. What the
  // note fallback below reads to answer at most once.
  let noteSends = 0;
  const sendNote = opened.sendPrivateNote.bind(opened);
  opened.sendPrivateNote = (
    ...args: Parameters<ChatwootClient["sendPrivateNote"]>
  ) => {
    // The engine's own activity notes are not an answer.
    if (args[2]?.activity === undefined) noteSends++;
    return sendNote(...args);
  };
  const client = opened;
  // The notes this turn answers: a note turn's, asked against the note trigger at load.
  const askedNotes = p.reason === "note" ? (p.noteIds ?? []) : [];
  const evidence = await readObserveEvidence({
    tenantId,
    instanceId,
    conversationId,
    client,
    base,
    windowMessages: mon.window.messages,
    conv,
    protectedLabels: cfg.protectedLabels,
    ...(askedNotes.length > 0 ? { noteIds: askedNotes } : {}),
  });
  const { transcript, notes, teamNotes } = evidence;
  // A NOTE TURN WITH NO NOTE TO READ does not run: the window ended before the question (a burst of
  // customer messages after it, a reset), and the ordinary frame's prose would be filed as the
  // answer to a question the model never saw. A resolve that lost its notes still gives its verdict.
  if (p.reason === "note" && teamNotes.length === 0) {
    line(
      "skipped",
      { skipped: "note_unread", noteIds: p.noteIds ?? [] },
      "info",
    );
    return { outcome: "done" };
  }
  if (!evidence.customer) {
    // NOTE: `info`: nothing to observe yet is not a problem anybody can fix.
    line(
      "skipped",
      { skipped: "no_customer_message", messages: transcript.length },
      "info",
    );
    return { outcome: "done" };
  }
  const {
    current,
    currentForPrompt,
    vocabLabels,
    labelChanges,
    labelsAskedAt,
  } = evidence;

  // THE TURN ITSELF, the ordinary graph: with a muted client a watcher is the ordinary agent
  // (tools, MCP, knowledge) that cannot answer the customer; classifying is `set_labels` in its
  // prompt.
  const checkpointer = deps.checkpointer ?? new MemorySaver();
  // A THREAD OF ITS OWN, per agent, never the conversation's: the responder's memory lives on
  // `chatwootThreadId(...)`, and invoking with that id would checkpoint the watcher's turn into it.
  // In-memory by default, so an observation is reproducible from the conversation alone.
  const graphThreadId = `${threadId}:observer:${agentId}`;

  // THE FENCES are asked at every tool HOP (`buildAgentGraph({stillWanted})`, as the nudge
  // does), since a turn has as many writes as tool calls. Each returns a REASON, and `unreadable`
  // stays apart from `no`: a withdrawal completes the job, a failed read retries with backoff
  // (nothing else re-arms the row, and a resolve happens once), paying the model call again under
  // the spend ceiling.
  let refusal: Refusal | null = null;
  // Whether the contact gate has conditions, as of the settings the last fence read.
  let gatedByRule = hasGateRule(loaded.settings);
  // `afterOwnTransfer`: asked by a transfer of this tick right after ITS status change. The
  // conversation it just opened is not somebody reopening it, so that one question is not asked,
  // and every other withdrawal (a reset, the agent switched off, a superseding run) still is. The
  // same holds for the calls of the tick's later steps, once it transferred or closed it itself.
  const fence = async (afterOwnTransfer = false): Promise<boolean> => {
    if (refusal !== null) return false;
    const ownStatus = () =>
      afterOwnTransfer || ownerChangedByTurn(handoffState);
    const observesNow = await agentObservesNow(tenantId, agentId, base);
    if (observesNow !== "yes") {
      refusal =
        observesNow === "unreadable"
          ? "agent_state_unreadable"
          : "agent_no_longer_observes";
      return false;
    }
    // ONE ROW ANSWERS BOTH QUESTIONS: re-reading the switch and mode here narrows the window
    // to this read, and catches an agent deleted mid-turn, which a `settings`-only select read as
    // no config.
    let settingsNow: unknown = null;
    const monNow = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.agent.findUnique({
        where: { id: agentId },
        select: { enabled: true, mode: true, settings: true },
      }),
    )
      .then((row) => {
        if (!row?.enabled || !isMonitoring(row.mode)) return "gone" as const;
        settingsNow = row.settings;
        return readMonitoringConfig(row.settings);
      })
      .catch(() => "unreadable" as const);
    if (monNow === "unreadable") {
      refusal = "settings_unreadable";
      return false;
    }
    if (monNow === "gone") {
      refusal = "agent_no_longer_observes";
      return false;
    }
    gatedByRule = hasGateRule(settingsNow);
    // The arm's own second question, asked again: an operator switching to `on_resolve` while the
    // call is in flight is refusing exactly this turn, and a fence that did not ask let it act.
    if (monNow !== null && !reasonStillWanted(reason, monNow)) {
      refusal = "analysis_changed";
      return false;
    }
    // The engine, asked again: an operator switching engines while the call is in flight has refused
    // the writes this tick would make next.
    if (
      monNow !== null &&
      monNow.engine !== (decisions === null ? "llm" : "decisions")
    ) {
      refusal = "engine_changed";
      return false;
    }
    // The contact gate's rule, against the settings and the conversation as they are now: a label
    // removed while the model answers takes the conversation out of scope before the next write.
    const ruledNow = await observerRuleVerdict(
      {
        tenantId,
        instanceId,
        conversationId,
        agentId,
        settings: settingsNow,
        base,
      },
      { emit: false },
    );
    if (ruledNow !== "allowed") {
      refusal =
        ruledNow === "unreadable"
          ? "contact_auth_unreadable"
          : "contact_auth_refused";
      return false;
    }
    // Who is attending, against the mirror now: a conversation handed back to the AI while the model
    // answered is out of a `human` watcher's scope before its next write. Not asked right after this
    // tick's own transfer, whose status change would otherwise cancel the assignment it is making.
    if (
      reason === "burst" &&
      !ownStatus() &&
      monNow !== null &&
      monNow.attendedBy !== "any" &&
      !attendanceAllows(
        monNow,
        await attendanceNow({ tenantId, instanceId, conversationId, base }),
      )
    ) {
      refusal = "attended_by";
      return false;
    }
    const rows = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const convNow = await db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: conversationId,
          },
        },
        // `inboxId` from HERE and not from the load: a conversation moved to another inbox while the
        // model answered leaves the load's snapshot naming the old one, and the binding question
        // would then be about an inbox this conversation is no longer on.
        select: { status: true, resetAtMessageId: true, inboxId: true },
      });
      const claim =
        deps.claim === undefined
          ? null
          : await db.schedulerJob.findUnique({
              where: { id: deps.claim.jobId },
              select: { status: true, claimSeq: true },
            });
      return { convNow, claim };
    }).catch(() => "unreadable" as const);
    // UNREADABLE IS NOT ABSENT: folded into `null`, a failed read says both "no reset happened" and
    // "the conversation is gone", and acts on both — the reset fence answering the one way it must
    // never answer.
    if (rows === "unreadable") {
      refusal = "conversation_unreadable";
      return false;
    }
    const { convNow, claim: claimNow } = rows;
    // A message landing while the model answers re-arms this row, and the scheduler's own CAS
    // notices only after the handler returns — by which point the tools have written.
    if (
      deps.claim !== undefined &&
      !(
        claimNow?.status === "CLAIMED" &&
        claimNow.claimSeq === deps.claim.claimSeq
      )
    ) {
      refusal = "superseded";
      return false;
    }
    if (
      reason === "resolved" &&
      !ownStatus() &&
      convNow !== null &&
      convNow.status !== "resolved"
    ) {
      refusal = "reopened";
      return false;
    }
    if (resetLandedAfter(p.atMessageId, convNow?.resetAtMessageId ?? null)) {
      refusal = "reset";
      return false;
    }
    if (convNow?.inboxId != null) {
      const onInbox = await agentStillOnConversation(
        { tenantId, instanceId, conversationId },
        convNow.inboxId,
        agentId,
        base,
      );
      if (onInbox !== "yes") {
        // NOTE: A ROW THAT HAS NOT LANDED IS NOT A DETACH here either: a detach and reattach
        // straddling the model call leave `attachedAt` null for a moment, and completing would lose
        // an `on_resolve` watcher's whole observation (the resolve mark suppresses later
        // deliveries).
        refusal =
          onInbox === "unreadable"
            ? "binding_unreadable"
            : onInbox === "attaching"
              ? "binding_attaching"
              : "agent_no_longer_on_inbox";
        return false;
      }
    }
    return true;
  };

  // ...AND IT COVERS DISCOVERY, which is the one call that can hang forever: `buildToolset` contacts
  // every MCP server the agent has, and an SSE server that opens the stream and never emits its
  // endpoint waits with no timeout of its own.
  // NOTE: not for delivering anything (a muted client cannot): it lets `resolve_conversation` see
  // that THIS turn transferred the conversation, and refuse to close what the human queue now owns;
  // and it is what the tool's flow line reads to say whether the transfer happened.
  const handoffState: HandoffTurnState = {
    customerMessage: null,
    completed: false,
  };
  let tools: Awaited<ReturnType<typeof buildToolset>>;
  try {
    tools = await underSignal(
      buildToolset(
        // A rule's handoff reason is the rule's own text, so the switch for a model's summary does
        // not hold it back; an empty reason is what leaves no note.
        decisions ? { ...cfg, transferWithSummary: true } : cfg,
        {
          tenantId,
          instanceId,
          base,
          client,
          conversationId,
          threadId,
          expiresOn: deadline,
          // NOTE: the conversation the tick read, by role: the graph's own state is one rendered
          // prompt, and a choice judged on it would be the whole frame read as the customer's words.
          // A `decisions` rule's action keeps no transcript, and refuses, as a rule's action does.
          ...(decisions
            ? {}
            : {
                choiceTranscript: () =>
                  transcript.map((l) => ({
                    role:
                      l.role === "customer" || l.role === "assistant"
                        ? l.role
                        : "attendant",
                    text: l.text,
                    at: l.at ?? null,
                  })),
              }),
          // NOTE: the burst's triggering message, exposed to HTTP and code tools as {{message_id}}
          // as on a reactive turn. Null on an `on_resolve` tick: the placeholder is then absent, as
          // for a nudge.
          ...(p.atMessageId != null ? { messageId: p.atMessageId } : {}),
          // A note turn answers in a private note and does nothing else (NOTE_TURN_NATIVES).
          ...(p.reason === "note" ? { noteTurn: true } : {}),
          ...(deps.outboundFetch ? { outboundFetch: deps.outboundFetch } : {}),
          stillWanted: (asked) => fence(asked?.afterOwnTransfer === true),
          writesAlone: () => gatedByRule,
          onLabelsWritten: (write) => labelWrites.push(write),
          onNoEffect: (toolName: string) => {
            if (counted.has(toolName)) noEffect++;
          },
          observed: conv ? { status: conv.status, statusAt: null } : undefined,
          handoffState,
          // Absent when the read failed, so the toolset asks Chatwoot itself and applies its own
          // degradation if that fails too — one extra request on the failing path only.
          ...(current === null ? {} : { conversationLabels: current }),
          // The `decisions` tick writes one provider call after this read, so its label rules
          // apply to it. A model's turn takes seconds and reads again.
          ...(current !== null && decisions?.ok === true
            ? { conversationLabelsRead: { labels: current, at: labelsAskedAt } }
            : {}),
        },
        {
          buildNativeTools,
          mcp: deps.mcp,
          flow,
          makeModel: deps.makeModel,
          modelPriority: "background",
        },
      ),
      deadline,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    line("error", { failed: "toolset_build" }, "error");
    return { outcome: "fail", error: `observe: ${msg}` };
  }

  // WHETHER ANYTHING IRREVERSIBLE HAS ALREADY HAPPENED: a retry re-runs the WHOLE stateless
  // turn, so a tick that already invoked a tool does not retry (at-most-once for effects that reach
  // other systems). Only tools that can leave something behind count: utility natives and
  // `skip_reply` are exempt by name (a native's name is reserved), the knowledge search by identity
  // (tools/effect-free.ts), since its name is reserved nowhere. A read-only GET counts too:
  // counting a read costs one observation, not counting a write repeats it in somebody else's
  // system.
  const effectFreeNames = new Set<string>([
    ...UTILITY_NATIVE_TOOL_NAMES,
    SKIP_REPLY_TOOL,
  ]);
  let toolsRan = 0;
  // Dispatches that answered without writing anything. `toolsRan - noEffect` is what committed.
  let noEffect = 0;
  // ...AND ONLY FOR A TOOL THIS COUNTER COUNTS: an effect-free tool never incremented
  // `toolsRan`, so its no-effect report would hide a sibling's real write. The name is unique
  // across every source.
  const counted = new Set<string>();
  const fencedTools = tools.map((t) => {
    // The prototype trick guardedTool uses: name, description and schema stay the tool's own, and a
    // permitted call reaches exactly the run it would have had.
    const seen = Object.create(t) as typeof t;
    seen.invoke = (async (input: unknown, config?: unknown) => {
      // BEFORE the call, because the count has to exist when the invoke THREW after its
      // write. What did NOT happen is reported by the handler through `onNoEffect`, counted apart
      // because one of those exits throws and never comes back through this wrapper.
      const countsHere = !effectFreeNames.has(t.name) && !isEffectFreeTool(t);
      if (countsHere) {
        counted.add(t.name);
        toolsRan++;
      }
      try {
        return await (t.invoke as (i: unknown, c?: unknown) => unknown)(
          input,
          config,
        );
      } catch (e) {
        // NOTE: ARGUMENTS THE TOOL NEVER ACCEPTED: the schema parse throws inside `invoke` before
        // any handler runs, so it provably had no effect; counting it as committed would turn the
        // next failure into a completed job with no observation.
        if (countsHere && e instanceof ToolInputParsingException) noEffect++;
        throw e;
      }
    }) as typeof t.invoke;
    return seen;
  });

  // The model that answered once the fallback took the tick, for the tick's closing line.
  let answeredBy: { provider: string; model: string } | null = null;
  // THE `decisions` ENGINE BUILDS NO MODEL: its brain is the provider call below.
  let graph: Awaited<ReturnType<typeof buildModelAndGraph>> | null = null;
  try {
    if (decisions === null)
      graph = await buildModelAndGraph(cfg, fencedTools, {
        makeModel: deps.makeModel,
        checkpointer,
        stillWanted: () => fence(),
        // NOTE: the tick's frame says the model answers nobody, so the tool budget's wrap-up says the
        // same: finish with a tool, or stop, never "responda ao cliente".
        noReplyChannel: true,
        // A step that grew it wrote nothing somewhere, so the turn goes on (graph.ts `endsOnWrites`).
        noEffectCount: () => noEffect,
        // A note turn owes its note, so a step of writes alone (a lookup by POST) does not end it.
        ...(teamNotes.length > 0 ? { answerSent: () => noteSends > 0 } : {}),
        // NOTE: nobody waits on an observation this second, so its model call yields to replies under
        // contention, within the background's share and aging bound; a wait past the threshold is
        // written, at info, so a starved observer shows in the Logs.
        modelPriority: "background",
        onModelPermitWait: (wait) =>
          emitCapacityWait(flow, "model_semaphore", wait),
        // NOTE: Written before the retry runs, so `info` with `willRetry`: a second empty answer fails
        // the tick, and that failure is the line.
        onModelRetry: ({ attempt, provider, model }) =>
          emitFlowEvent(flow, {
            stage: "generate",
            level: "info",
            status: "ok",
            provider,
            model,
            detail: { retry: attempt, node: "observer", willRetry: true },
          }),
        onModelFallback: (info) => {
          answeredBy = { provider: info.provider, model: info.model };
          emitFallbackAnswered(flow, "observe", cfg.mc.provider, info);
        },
        onModelFallbackFailed: (info) =>
          emitFallbackFailed(flow, "observe", info),
        // ...AND THE ONE THAT FIRES BEFORE ANY FAILURE. A fallback the operator configured and that
        // cannot be BUILT — credential deleted, configuration unrunnable — leaves the turn with
        // nothing behind it, which is indistinguishable from having configured none. Reported at
        // build time rather than on the failure, because by then it is too late to be the warning it
        // needs to be, and a tick whose primary keeps answering would otherwise hide it forever.
        onModelFallbackUnavailable: ({ provider, model, reason: why }) =>
          emitFlowEvent(flow, {
            stage: "observe",
            level: "warn",
            status: "ok",
            provider,
            model,
            detail: { fallbackUnavailable: why },
          }),
      });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failure = uncommittedFailure();
    line("error", { failed: "model_build", ...failure.detail }, failure.level);
    return {
      outcome: "fail",
      error: `observe: model could not be built: ${msg}`,
    };
  }

  const runDecisionsTick = async (
    setup: Extract<DecisionsSetup, { ok: true }>,
  ): Promise<JobResult> => {
    const { config } = setup;
    const startedAt = Date.now();
    const decisionLine = (
      status: "ok" | "error",
      detail: Record<string, unknown>,
      level: "info" | "warn" | "error",
    ) =>
      emitFlowEvent(flow, {
        stage: "observe",
        level,
        status,
        provider: config.provider,
        model: config.model,
        durationMs: Date.now() - startedAt,
        detail: {
          reason,
          engine: "decisions",
          // Which questions and rules this tick ran: the rule indices below mean nothing without it.
          block: decisionsFingerprint(config),
          ...detail,
          ...(labelWrites.length > 0 ? { labels: labelWrites } : {}),
        },
      });
    // THE TRIGGER STATE, read before anything is paid for: a rule that already acted and holds is
    // not run again (docs/decisions.md, "When a rule acts"). Unreadable fails the tick before the
    // provider call, since acting without it could repeat a note the conversation already has.
    const triggerScope =
      conv === null ? null : { tenantId, agentId, conversationId: conv.id };
    let latched: Set<string> = new Set();
    // The generation this read took, in the scheduler's order (trigger-state.ts): every write below
    // carries it, and one a newer observation holds is refused, so an older tick never changes a
    // newer one's state. A run the scheduler already superseded gets none and ends here.
    let generation: Generation = { jobId: 0n, seq: 0n };
    let claimed: TriggerClaim | null = null;
    if (triggerScope !== null) {
      try {
        claimed = await claimTriggerState(base, triggerScope, deps.claim);
      } catch (err) {
        const failure = uncommittedFailure();
        decisionLine(
          "error",
          {
            failed: "trigger_state",
            ...failureDetail(err),
            messagesRead: transcript.length,
            ...failure.detail,
          },
          failure.level,
        );
        return {
          outcome: "fail",
          error: "observe: the rules' trigger state could not be read",
        };
      }
    }
    if (triggerScope !== null) {
      if (claimed === null) return endOnRefusal("superseded");
      ({ generation, latched } = claimed);
    }
    // Written for what ran, the withdrawn tick's actions included: a note that left is one the next
    // observation must not post again. A write that fails is said on the line and does not undo the
    // tick, which already committed; one a newer observation superseded is not a failure.
    const persistTriggerState = async (
      change: Awaited<ReturnType<typeof applyDecisions>>["triggerState"],
    ): Promise<"written" | "superseded" | "failed"> => {
      if (triggerScope === null) return "written";
      try {
        return (await writeTriggerState(base, triggerScope, generation, change))
          ? "written"
          : "superseded";
      } catch (err) {
        logger.warn(
          { err, agentId: String(agentId) },
          "observe: the rules' trigger state could not be written (conv=%s)",
          String(conversationId),
        );
        return "failed";
      }
    };
    let result: DecisionResult;
    try {
      result = await underSignal(
        askProvider(config, {
          input: observeDecisionInput(
            evidence,
            observeTranscriptView(mon, cfg.timezone),
          ),
          apiKey: setup.apiKey,
          baseURL: setup.baseURL,
          ...(deps.decisionFetch ? { fetchImpl: deps.decisionFetch } : {}),
          signal: deadline,
        }),
        deadline,
      );
    } catch (err) {
      // Nothing ran yet, so this is the uncommitted-failure rule: `info` while the scheduler retries,
      // `warn` on the last attempt. The closed vocabulary only: a provider body can echo the text.
      const failure = uncommittedFailure();
      // `underSignal` rejects with a plain error, so the deadline is asked rather than the error read.
      const why = providerFailure(err, deadline.aborted);
      decisionLine(
        "error",
        {
          failed: "decision_call",
          failure: why,
          messagesRead: transcript.length,
          ...failure.detail,
        },
        failure.level,
      );
      return {
        outcome: "fail",
        error: `observe: decision call failed (${why})`,
      };
    }
    // Recorded on success only: a failed call bills nothing either provider documents, and a row
    // with tokens nobody was charged for would inflate the cost the ceiling reads.
    await recordDirectUsage(flow, {
      provider: config.provider,
      model: config.model,
      node: "decision",
      promptTokens: result.inputTokens,
      completionTokens: 0,
      durationMs: Date.now() - startedAt,
    });
    const toolLogger = new ToolFlowLogger(flow, {
      logValues: cfg.logToolValues,
      tools,
      handedOff: () => handoffState.completed === true,
    });
    // UNDER THE TICK'S DEADLINE, as the graph is: a native write can wait in a keyed queue that the
    // signal does not cancel, and a tick that outlives its budget reaches the scheduler's outer
    // deadline and is retried whole, repeating what already committed.
    let report: Awaited<ReturnType<typeof applyDecisions>>;
    const progress: DecisionProgress = {};
    // Keys released after the deadline (below), forgotten when the engine latches one again.
    const released = new Set<string>();
    let applying: Promise<unknown> = Promise.resolve();
    try {
      const run = applyDecisions(
        config,
        result.answers,
        fencedTools,
        [toolLogger],
        deadline,
        () => fence(),
        cfg.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
        // The label write and the attribute write touch different things on the conversation, so
        // the two go out side by side as well, not one after the other. A tool with a precondition
        // stays on its own: its condition reads what the rules before it wrote. Under a contact
        // gate with conditions every action does, since the fence asks them of the same labels
        // and attributes; the engine asks this again after the fences, which is when a gate
        // saved during the provider call is first seen.
        (action) =>
          gatedByRule ||
          Object.hasOwn(cfg.toolPreconditions, action.tool) ||
          sharedWriteKey(action.tool, action.args) === null
            ? null
            : "conversation",
        false,
        latched,
        progress,
        async (keys) => {
          if (triggerScope === null) return true;
          const held = await latchRules(base, triggerScope, generation, keys);
          for (const k of keys) released.delete(k);
          return held;
        },
        {
          context: fillContextOf(
            cfg.httpToolContext,
            conv,
            conversationId,
            client,
          ),
          questions: config.questions,
          logValues: cfg.logToolValues,
        },
        (tool) => customToolKeying(setup.identities, tool),
      );
      applying = run;
      report = await underSignal(run, deadline);
    } catch (err) {
      toolLogger.settle();
      // The latches written ahead stay: an action still in flight when the deadline ended the call
      // may have written, and holding its rule is safer than repeating it. Those whose action
      // settled without writing, or that were never dispatched, and the `on_start` rules that did
      // not hold, are released: now, on every later change (a handler that says after the deadline
      // it wrote nothing) and once the engine has stopped (it may still be between a latch and its
      // fence).
      const release = async () => {
        if (triggerScope === null) return;
        const fresh = (keys: string[] | undefined) =>
          (keys ?? []).filter((k) => !released.has(k));
        const change = {
          release: fresh(progress.release),
          undo: fresh(progress.undo),
        };
        const due = [...change.release, ...change.undo];
        if (due.length === 0) return;
        try {
          // Superseded, only its own reservations go: the newer observation owns the rest.
          await writeTriggerState(base, triggerScope, generation, change);
          // Counted only once done, so a failed release is tried again by the next call.
          for (const k of due) released.add(k);
        } catch (err) {
          logger.warn(
            { err, agentId: String(agentId) },
            "observe: the rules' trigger state could not be written (conv=%s)",
            String(conversationId),
          );
        }
      };
      progress.onChange = () => void release();
      await release();
      void applying.then(release, release);
      if (refusal !== null) return endOnRefusal(refusal);
      // The same rule as the model-failure path: a dispatch that never settled counts as committed,
      // and a committed effect is never retried.
      const committed = toolsRan - noEffect > 0;
      const failure = uncommittedFailure();
      decisionLine(
        "error",
        {
          failed: "decision_actions",
          ...(deadline.aborted ? { failure: "timeout" } : failureDetail(err)),
          toolCalls: toolsRan - noEffect,
          ...(committed ? { retried: false } : failure.detail),
        },
        committed ? "warn" : failure.level,
      );
      if (committed) return { outcome: "done" };
      return {
        outcome: "fail",
        error: `observe: decision actions did not finish (${providerFailure(err, deadline.aborted)})`,
      };
    }
    toolLogger.settle();
    const stateWritten = await persistTriggerState(report.triggerState);
    if (refusal !== null || report.withdrawn) {
      return endOnRefusal(refusal ?? "superseded");
    }
    decisionLine(
      "ok",
      {
        acted: report.actions.some((a) => a.outcome === "ran"),
        // What the provider says answered: TypeSafe resolves the alias to a version; null when the
        // body names none, and then the line claims only the model that was asked for.
        modelVersion: result.modelVersion,
        answers: answersForLog(result.answers),
        actions: report.actions,
        ...(report.missed.length > 0 ? { notFired: report.missed } : {}),
        // Rules whose conditions held and that did not act because their trigger holds them back,
        // so "did not fire" (`notFired`) and "fired and was held" read apart.
        ...(report.held.length > 0 ? { held: report.held } : {}),
        ...(stateWritten === "failed" ? { triggerStateWritten: false } : {}),
        ...(stateWritten === "superseded"
          ? { triggerStateSuperseded: true }
          : {}),
        messagesRead: transcript.length,
        labelsBefore: current === null ? null : current.length,
      },
      report.actions.some(
        (a) =>
          a.outcome === "failed" ||
          a.outcome === "not_granted" ||
          a.outcome === "over_budget",
      )
        ? "warn"
        : "info",
    );
    return { outcome: "done" };
  };

  // GATED IMMEDIATELY BEFORE THE BILLED CALL (spend-ceiling/coverage.ts names this node), so
  // an exit that was never going to spend is not reported as a tenant hitting its budget.
  const ceiling = await spendCeilingVerdict({
    tenantId,
    source: "inbox",
    base,
  });
  announceSpendCeiling(flow, ceiling, "inbox", tenantId, {
    key: observeDedupeKey(threadId, agentId),
    windowMs: OBSERVE_CEILING_WINDOW_MS,
  });
  if (ceiling.state === "over") {
    // NOTE: kept at `warn`, unlike every other skip here: the budget is the one reason an
    // observation is skipped that an operator can act on.
    line("skipped", { skipped: "spend_ceiling" }, "warn");
    return { outcome: "done" };
  }

  // THE REFUSALS THAT ARE NOT ANSWERS are the `retry` entries of `REFUSAL_ENDING`, listed by name
  // rather than matched by suffix: a refusal added later that happens to end in the same word is a
  // decision about retries, and it should be made there on purpose rather than inherited from how it
  // was spelled.
  const endOnRefusal = (why: Refusal): JobResult => {
    const ending = REFUSAL_ENDING[why];
    if (ending !== "retry") {
      line(
        "skipped",
        { skipped: why, messagesRead: transcript.length },
        ending,
      );
      return { outcome: "done" };
    }
    // NOTE: ...UNLESS SOMETHING ALREADY COMMITTED, the same rule as the model-failure path: a fence
    // is asked at every hop, so an unreadable one can arrive after a write left, and a retry would
    // repeat it. The tick stops with a warn, and the next burst re-asks.
    if (toolsRan - noEffect > 0) {
      line(
        "error",
        {
          failed: why,
          messagesRead: transcript.length,
          toolCalls: toolsRan - noEffect,
          retried: false,
        },
        "warn",
      );
      return { outcome: "done" };
    }
    const failure = uncommittedFailure();
    line(
      "error",
      { failed: why, messagesRead: transcript.length, ...failure.detail },
      failure.level,
    );
    return {
      outcome: "fail",
      error: `observe: a fence could not be re-read before writing (${why})`,
    };
  };

  // THE `decisions` ENGINE: one classification call on the same evidence the model would read, then
  // the rules' tool calls through the same fenced tools, then one line saying what was asked, what
  // came back and what ran. Everything above (arming, fences, window, labels, ceiling) is shared.
  if (graph === null) {
    if (decisions === null || !decisions.ok) return { outcome: "done" };
    return runDecisionsTick(decisions);
  }

  const startedAt = Date.now();
  let toolCalls = 0;
  // A turn that answers notes: its final text, filed when no note left the turn (`noteSends`).
  let proseAnswer = "";
  // Whether the observation has read a sensitive tool's call or result: what its model calls were
  // handed and answered, and the tools it started. Its thread is fresh, so nothing older replays.
  const observedValues = new TurnValueLog(
    cfg.logToolValues,
    sensitiveToolNames(tools),
  );
  const toolLogger = new ToolFlowLogger(flow, {
    logValues: cfg.logToolValues,
    tools,
    onModelInput: (m) => observedValues.heard(m),
    handedOff: () => handoffState.completed === true,
  });
  observedValues.calledBy(() => toolLogger.calledTools());
  // NOTE: A DEADLINE, because this tick holds a slot of the scheduler's drain (see `OBSERVE_TIMEOUT_MS`).
  // Both halves: the config's signal cancels the provider request, and `underSignal` guarantees
  // this function stops waiting whatever a link in the chain does with the signal.
  try {
    promptSent = true;
    // An error the process log writes during the graph keeps no text once the observation read a
    // sensitive call or result (src/lib/sensitive-scope.ts).
    const result = await underSignal(
      withSensitiveScope(observedValues.sensitive, () =>
        graph.invoke(
          {
            messages: [
              new HumanMessage(
                observeTurnText(
                  transcript,
                  currentForPrompt,
                  notes,
                  // NOTE: EMPTY IS A CLAIM, made only when BOTH lists were read: each recognises
                  // changes the other cannot (a label removed in the window, a title the model
                  // invented). Recognised lines are still shown, with the reading marked incomplete.
                  {
                    lines: labelChanges.lines,
                    complete:
                      vocabLabels !== null &&
                      current !== null &&
                      labelChanges.omitted === 0,
                  },
                  teamNotes,
                  observeTranscriptView(mon, cfg.timezone),
                ),
              ),
            ],
          },
          {
            signal: deadline,
            // The budget the operator set is only reachable if the graph is allowed the steps it
            // takes: LangGraph counts super-steps and its default runs out at about twelve rounds.
            recursionLimit: recursionLimitFor(cfg.maxToolCalls),
            configurable: { thread_id: graphThreadId },
            // THE TOOL LOGGER TOO, exactly as the reactive runtime installs it. `buildCallbacks`
            // carries usage capture and the optional trace; the per-tool line is separate, and
            // without it a watcher whose HTTP or MCP tool answers `toolFailure` finishes the graph
            // normally and this job reports `ok` with `acted: true` — a tool error with no line and
            // no alert. There is no second copy to fall back on either: the observer's checkpoint is
            // thrown away, so an install without Langfuse loses the diagnostic entirely.
            callbacks: [
              ...buildCallbacks(cfg, {
                tenantId,
                threadId,
                node: "observer",
                billedModel: cfg.mc,
                conversationId: conv?.id ?? null,
                source: "inbox",
                turnId,
                base,
                tools,
              }),
              toolLogger,
            ],
          },
        ),
      ),
      deadline,
    );
    // WHAT THE TURN DID is its tool calls, never its prose: there is no reply channel here, so the
    // final text is the model talking to a wall. Counted for the trail and dropped, except on a note
    // turn (below).
    const produced = (result as { messages?: BaseMessage[] }).messages ?? [];
    for (const m of produced) {
      const calls = (m as { tool_calls?: unknown[] }).tool_calls;
      if (Array.isArray(calls)) toolCalls += calls.length;
    }
    if (teamNotes.length > 0) proseAnswer = finalAssistantText(produced);
  } catch (err) {
    toolLogger.settle();
    const msg = err instanceof Error ? err.message : String(err);
    // A REFUSED FENCE IS NOT A MODEL FAILURE. `stillWanted` stops the turn by refusing the tool
    // node, and whatever that surfaces as, the exception is not what went wrong — the world moved.
    // Whether the tick is DONE or retried is the fence's own answer, not this catch's.
    if (refusal !== null) return endOnRefusal(refusal);
    // A FAILURE AFTER A TOOL RAN ENDS THE TICK: `error` when the scheduler will retry, `warn`
    // when a retry would repeat a commit. A dispatch that never settled (the deadline rejected the
    // invoke) counts as committed, because counting a no-op costs one observation and not counting
    // a write repeats it. An `on_resolve` agent has no next burst, the declared price
    // (docs/chatwoot.md).
    const committed = toolsRan - noEffect > 0;
    const failure = uncommittedFailure();
    emitFlowEvent(flow, {
      stage: "observe",
      level: committed ? "warn" : failure.level,
      status: "error",
      provider: cfg.mc.provider,
      model: cfg.mc.model,
      durationMs: Date.now() - startedAt,
      detail: {
        reason,
        failed: "model_call",
        ...failureDetail(err),
        toolCalls: toolsRan - noEffect,
        ...(committed ? { retried: false } : failure.detail),
        ...(labelWrites.length > 0 ? { labels: labelWrites } : {}),
      },
      errorMessage: msg,
      full: { kind: "system_prompt", text: cfg.systemPromptAudit },
    });
    if (committed) return { outcome: "done" };
    return { outcome: "fail", error: `observe: ${msg}` };
  }
  toolLogger.settle();
  deadline.removeEventListener("abort", expireClient);
  if (!clientExpiry.signal.aborted)
    AbortSignal.timeout(
      Math.max(
        deadlineAt - Date.now(),
        deps.noteFallbackGraceMs ?? NOTE_FALLBACK_GRACE_MS,
      ),
    ).addEventListener("abort", expireClient, { once: true });
  if (refusal !== null) return endOnRefusal(refusal);
  // A NOTE'S ANSWER IS FILED EVEN WHEN THE MODEL WROTE IT AS PROSE. Measured on a note-driven agent:
  // about one turn in seven ends with the whole answer as the final text and no `private_note` call,
  // and that text would be dropped with every other observer's. So on a turn that answers notes the
  // final text becomes the note, once, and only when no note left the turn (`noteSends`: a model that
  // called the tool AND repeated itself in prose is not answered twice; a call the schema refused
  // sent nothing). Through the turn's own `private_note`, so the grant and its preconditions decide
  // as they would for the model's call (no grant, no fallback), behind the same fence.
  let notedFromText = false;
  // The counted one, so a refusal it reports takes back its own call and not another tool's write.
  const noteTool = fencedTools.find((t) => t.name === "private_note");
  if (
    teamNotes.length > 0 &&
    noteSends === 0 &&
    proseAnswer !== "" &&
    noteTool !== undefined
  ) {
    if (!(await fence())) {
      if (refusal !== null) return endOnRefusal(refusal);
    } else {
      const wroteBefore = toolsRan - noEffect > 0;
      try {
        await noteTool.invoke({ content: proseAnswer });
        // A precondition's own fence can refuse without throwing: the same ending as the graph's.
        if (refusal !== null) return endOnRefusal(refusal);
        notedFromText = noteSends > 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A send that provably never left, on a turn that committed nothing, is retried whole. Not
        // on the last attempt: a failure there kills the row, and the notes queued behind it with it.
        const retry =
          deps.afterFailure === "retry" && sentNothing(err) && !wroteBefore;
        const failure = uncommittedFailure();
        emitFlowEvent(flow, {
          stage: "observe",
          level: retry ? failure.level : "warn",
          status: "error",
          provider: cfg.mc.provider,
          model: cfg.mc.model,
          durationMs: Date.now() - startedAt,
          detail: {
            reason,
            failed: "note_from_text",
            ...failureDetail(err),
            ...(retry ? failure.detail : {}),
          },
          errorMessage: msg,
        });
        if (retry)
          return { outcome: "fail", error: `observe: note_from_text: ${msg}` };
        return { outcome: "done" };
      }
    }
  }
  emitFlowEvent(flow, {
    stage: "observe",
    level: "info",
    status: "ok",
    ...(answeredBy ?? { provider: cfg.mc.provider, model: cfg.mc.model }),
    durationMs: Date.now() - startedAt,
    detail: {
      reason,
      acted: toolCalls > 0 || notedFromText,
      toolCalls,
      ...(notedFromText ? { notedFromText: true } : {}),
      messagesRead: transcript.length,
      labelsBefore: current === null ? null : current.length,
      ...(labelWrites.length > 0 ? { labels: labelWrites } : {}),
    },
    // The observer's audited prompt, whole, when the agent keeps full turn detail.
    full: { kind: "system_prompt", text: cfg.systemPromptAudit },
  });
  return { outcome: "done" };
}

export function observeHandler(
  job: ClaimedJob,
  base: PrismaClient,
): Promise<JobResult> {
  return runObserveJob(job, base);
}

// The handler's body, with `deps` for a test that drives a claimed job minus the network.
export async function runObserveJob(
  job: ClaimedJob,
  base: PrismaClient,
  deps: Pick<ObserveDeps, "makeModel" | "makeClient"> = {},
): Promise<JobResult> {
  const p = parseObservePayload(job.payload);
  if (!p) return { outcome: "done" };
  if (p.reason === "note" && noteTurnEnded(job.payload))
    return endNoteTurn(job, p, base);
  const result = await runObserve(job.tenantId, p, base, {
    ...deps,
    claim: { jobId: job.id, claimSeq: job.claimSeq },
    afterFailure: jobRetriesAfterFailure(job) ? "retry" : "dead_letter",
  });
  return p.reason === "note" && result.outcome === "done"
    ? endNoteTurn(job, p, base)
    : result;
}

// How long a turn whose end could not be written waits to write it.
const NOTE_TURN_END_RETRY_MS = 5_000;

// THE END OF A NOTE TURN, decided in one write under the arm's lock, so a note is either in the queue
// this reads or arrives on a row that says its turn is over: the notes that waited get the next turn,
// or, with none, the row is marked for the scheduler to complete. Only after a turn that is done: a
// retry keeps the row and its queue. A write that fails is retried on its own, by a run that finds
// the mark and does only this. Only a database that refuses that mark too leaves the turn to run again. A turn that died with notes queued comes
// here too, marked by the write that would have ended its row (scheduler/service.ts, QUEUED_BEHIND).
async function endNoteTurn(
  job: ClaimedJob,
  p: ObservePayload,
  base: PrismaClient,
): Promise<JobResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      await settleNoteRow(job, p, base);
      return { outcome: "done" };
    } catch (err) {
      if (attempt === 1) continue;
      logger.warn(
        { err },
        `observe: the end of a note turn was not written, retrying (conv=${String(p.conversationId)})`,
      );
      return {
        outcome: "reschedule",
        runAt: new Date(Date.now() + NOTE_TURN_END_RETRY_MS),
        payloadPatch: { [TURN_ENDED]: true },
      };
    }
  }
}

// Re-arms the notes queued on this claim's row, once their debounce is due. With none queued, the row
// is marked as ended. A row that moved on is not touched: whoever moved it carried its queue.
async function settleNoteRow(
  job: ClaimedJob,
  p: ObservePayload,
  base: PrismaClient,
): Promise<void> {
  const threadId = chatwootThreadId(
    job.tenantId,
    p.instanceId,
    p.conversationId,
  );
  const dueAt = await runScopedOn(base, sysCtx(job.tenantId), (db) =>
    withEntityLock(db, `observe-arm:${threadId}`, async () => {
      const [row] = await db.$queryRaw<
        {
          status: string;
          claim_seq: number;
          dedupe_key: string;
          payload: unknown;
        }[]
      >`SELECT status, claim_seq, dedupe_key, payload FROM scheduler_jobs
         WHERE id = ${job.id} AND tenant_id = ${job.tenantId}
           FOR UPDATE`;
      if (row?.status !== "CLAIMED" || row.claim_seq !== job.claimSeq)
        return null;
      const {
        queuedNoteIds: _ids,
        queueStartedAt: _startedAt,
        queueDueAt: _dueAt,
        noteTurnEnded: _ended,
        ...rest
      } = (row.payload ?? {}) as Record<string, unknown>;
      const queue = readNoteQueue(row.payload);
      if (queue === null) {
        await db.schedulerJob.update({
          where: { id: job.id },
          data: {
            payload: {
              ...rest,
              noteTurnEnded: true,
            } as Prisma.InputJsonValue,
          },
        });
        return null;
      }
      const nowMs = Date.now();
      const runAt = new Date(Math.max(nowMs, queue.dueAt ?? nowMs));
      await upsertJobRow(db, {
        tenantId: job.tenantId,
        kind: "OBSERVE",
        dedupeKey: row.dedupe_key,
        runAt,
        payload: {
          ...rest,
          reason: "note",
          noteIds: queue.ids,
          burstStartedAt: queue.startedAt ?? nowMs,
          atMessageId: Math.max(...queue.ids),
        },
        rearm: "new-work",
      });
      return runAt;
    }),
  );
  if (dueAt !== null) wakeObserveDrainAt(dueAt);
}

let registered = false;
export function registerObserveHandler(): void {
  if (registered) return;
  registered = true;
  registerJobHandler("OBSERVE", observeHandler);
}
