import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import {
  mayCloseConversation,
  postedOutcomeFor,
  silenceIsUnexplained,
} from "@/graph/close-intent";
import { modelTelemetry } from "@/graph/model-telemetry";
import { AppError } from "@/lib/errors";
import { withKeyedQueue } from "@/lib/locks";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import { failsUntilAccountFixed } from "@/lib/provider-failure";
import { withLateSensitiveScope } from "@/lib/sensitive-scope";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { agentStillSpeaks } from "@/modules/agents/speaks";
import type { ReplyInDoubt } from "@/modules/availability/resume";
import {
  overlayMediaAnnotations,
  stashMediaAnnotation,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { newReplyKey, replySendId } from "@/modules/chatwoot/constants";
import {
  describeClosedGate,
  type GateCloseDetail,
} from "@/modules/chatwoot/gate-close";
import { conversationOwnershipNow } from "@/modules/chatwoot/human-takeover";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import { literalForChatwoot } from "@/modules/chatwoot/liquid";
import {
  buildQuoteResolver,
  parseChatwootMessages,
  pendingIncoming,
} from "@/modules/chatwoot/messages";
import {
  awaitsTranscription,
  firstAudioAttachment,
  incomingRenderable,
  isIncomingMessage,
  messageHadTheWords,
  shouldBotHandle,
} from "@/modules/chatwoot/normalize";
import { botsOf, type OurBots } from "@/modules/chatwoot/our-bots";
import { recordSends } from "@/modules/chatwoot/record-sends";
import { lateParts, renderInboundMessage } from "@/modules/chatwoot/render";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import type { AuthContext } from "@/modules/contact-auth/check";
import { withAuthContextSection } from "@/modules/contact-auth/context";
import { postToolsUsedNote } from "@/modules/conversation-notes/tools-used";
import {
  postTurnErrors,
  TurnErrors,
} from "@/modules/conversation-notes/turn-errors";
import { recordConversationError } from "@/modules/conversations/error";
import { oweLostTurn } from "@/modules/conversations/failure-note";
import { CUT_TURN_NOTE, passCutTurnOn } from "@/modules/conversations/held";
import { armNothingToAnswer } from "@/modules/conversations/nothing-to-answer";
import {
  type ObservedConversation,
  observeBeforeClose,
  recordResolutionOrigin,
} from "@/modules/conversations/record-resolution";
import { responderOf } from "@/modules/conversations/responder";
import { handedOverHere, inTurnOf } from "@/modules/conversations/turn-scope";
import {
  type ClosingOwed,
  type OwedEnd,
  passedOn,
  passedOnToAnother,
  type ReplyingAs,
  settleClaimed,
} from "@/modules/debounce/owed";
import {
  advanceHandledWatermark,
  claimReplyBurst,
  foreignReplyBoundary,
  peekReplyClaim,
  type ReplyClaimLoss,
  type ReplyClaimPeek,
  type ReplyInitiator,
  readAlsoAnswerable,
  readSelectionState,
  selectOpenMessages,
} from "@/modules/debounce/watermark";
import { approvalNoticesForTurn } from "@/modules/documents/approval";
import {
  emitFlowEvent,
  type FlowContext,
  withFlowStage,
} from "@/modules/flowlog/service";
import { ourSideHasSpoken } from "@/modules/followups/eligibility";
import { openAttendance } from "@/modules/guardrails/context";
import {
  buildExternalCheck,
  type ExternalCallDeps,
  turnToolCalls,
} from "@/modules/guardrails/external";
import {
  buildGuardrailGate,
  chatwootNoteSink,
  type GuardrailDecision,
  type GuardrailReport,
  guardrailTripped,
  screenedByOperator,
  screenedText,
} from "@/modules/guardrails/gate";
import { buildGroundingGate } from "@/modules/guardrails/grounding-gate";
import {
  applyGuardrailHandoff,
  GuardrailHandoffFailedError,
} from "@/modules/guardrails/handoff";
import {
  buildTurnReviewGate,
  turnRuleExcusers,
} from "@/modules/guardrails/turn-review";
import type { ImageFetchDeps } from "@/modules/images/fetch";
import { armCompaction } from "@/modules/memory/compact";
import {
  otherInboxesFlowEvent,
  withOtherInboxesContext,
} from "@/modules/other-inboxes/context";
import { fixedActionTaps } from "@/modules/proactive-messages/tap";
import { quietTyping } from "@/modules/read-receipt/typing";
import { signatureFor } from "@/modules/signature/service";
import { deliverReply, type ReplyDelivery } from "@/modules/split/service";
import type { transcribeInboundAudio } from "@/modules/stt/service";
import type { TtsCheckConfig } from "@/modules/tts/check";
import { plannedReplyIsAudio, spokenNoticeFor } from "@/modules/tts/modality";
import { synthesizeReply } from "@/modules/tts/service";
import { shouldReplyWithAudio } from "@/modules/tts/settings";
import { logTextInsteadOfAudio, planAudioReply } from "@/modules/tts/speakable";
import {
  applyTurnLimitHandoff,
  TurnLimitHandoffFailedError,
} from "@/modules/turn-limit/handoff";
import {
  markTurnLimitTripped,
  recordTurnDelivery,
  turnLimitLogMessage,
  turnLimitNoteText,
  turnLimitSettingsUrl,
  turnLimitVerdict,
} from "@/modules/turn-limit/service";
import { ownTurnView } from "./agent-view";
import {
  hiddenNotesDetail,
  hiddenNotesThisTurn,
} from "./anthropic-progress-notes";
import { thinkingDroppedThisTurn } from "./anthropic-thinking-binding";
import {
  attendanceHasStarted,
  claimAttendanceBoundary,
  needsAttendanceStartProbe,
} from "./attendance-boundary";
import {
  chatwootThreadId,
  getCheckpointer,
  resolveGraphThreadId,
} from "./checkpointer";
import { fallbackStandDown } from "./fallback-stand-down";
import {
  lastAssistantText,
  recoveredDraftOf,
  recursionLimitFor,
  replyWrittenThisTurn,
  type SilenceRetryOutcome,
  type UnwrittenReplacement,
} from "./graph";
import { owesHandbackNote } from "./handback";
import {
  clearTurnInFlight,
  markTurnInFlight,
  type TurnReservation,
} from "./inflight";
import { threadHoldsWords } from "./ingest-dedup";
import { drainPendingIngest } from "./ingest-drain";
import { closingLineHeldForJson, emitJsonHeldBack } from "./json-held-back";
import {
  burstStartStamp,
  conversationDividerMessage,
  conversationStamp,
  humanHandbackMessage,
  isSystemMarker,
  type LatePart,
  messageIdsStamp,
  pendingPartsStamp,
  sentAtStamp,
  sourceStamp,
  stampedConversationId,
  stampedMessageIds,
  turnWasCalledOff,
  undeliveredReplyNote,
} from "./markers";
import type { ResolvedModelConfig } from "./models";
import { withOwnershipFence } from "./ownership-fence";
import {
  type AgentConfig,
  buildCallbacks,
  buildModelAndGraph,
  buildSpeechNormalizer,
  buildToolset,
  loadAgentConfig,
  PersonaTokenUnreadableError,
} from "./prepare";
import {
  actedToolNames,
  rememberSaidInCalls,
  rememberWhatWasSent,
  rollBackRefusedTurn,
  type SentForCall,
  type Settled,
  settlement,
  turnActed,
  turnActedBeforeItsReply,
  undoRefusedTurn,
  writeUnwrittenReplacements,
} from "./refused-turn";
import { burstReopenedResolved } from "./reopened-by-burst";
import { stillInSameEpisode } from "./reset-episode";
import {
  applyResolveLabels,
  type ResolveLabelsResult,
  resolveLabelsFor,
} from "./resolve-labels";
import {
  chosenSilence,
  customerFacingReply,
  inertToolsFor,
  silenceWasChosen,
} from "./silence";
import { applySkipHandover, skipHandoverKind } from "./skip-handover";
import { AgentStatusReporter } from "./status";
import {
  clearTurnOwning,
  markTurnOwning,
  type ThreadOwner,
  type TurnHold,
  type turnOwnsThread,
  turnWaitDeadline,
  WAIT_AGAIN,
  waitForTurnToClear,
} from "./thread-claim";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "./thread-state";
import { ToolFlowLogger } from "./tool-flowlog";
import type { McpLoadDeps } from "./tools/mcp";
import {
  type AnswerDelivery,
  answerDeliveryOf,
  buildNativeTools,
  type HandoffRecord,
  type HandoffTurnState,
  handoffAnsweredTheTurn,
  handoffDeclaredSilence,
  handoffLanded,
  ownerChangedByTurn,
  ownTransfer,
  type TurnState,
  transferUnderClaim,
  turnDeliveredToCustomer,
  turnReachedTheCustomer,
} from "./tools/native";
import { isReadOnlyTool } from "./tools/reads";
import type { ReplyChoice } from "./tools/reply-as-text";
import { sensitiveToolNames, TurnValueLog } from "./tools/sensitive";
import { turnInputId } from "./turn-input-id";
import type { UsagePersist } from "./usage";

// The agent runtime: resolve the inbox's agent config, build the model, run the LangGraph thread,
// re-check the live owner, post the reply via the bot token. Network I/O stays outside every
// transaction; scoped reads are short and DB-only. `runLoadedTurn` is the tail shared by the direct
// webhook path and the debounce flush, whose `shouldPost` hook can suppress the reply at the last
// moment so the re-armed flush answers the whole burst once. See docs/graph.md, "Pieces".

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// What the post gate saw, not what the turn did: its two refusals have opposite bookkeeping (more
// is coming vs. it is over), so a boolean would make each caller rebuild the difference.
// `postBlocked` translates the fact into an outcome.
export type PostVerdict =
  | "post"
  // A newer message arrived mid-turn: becomes `superseded`, and its flush answers the whole burst.
  | "newer-message"
  // A person answered this burst and nothing follows: becomes the terminal `answered-elsewhere`.
  | "answered-by-other";

export type RunAgentTurnOutcome =
  | "posted"
  // Part of the turn reached the customer and the rest is not coming. Read like "posted" (burst
  // consumed, watermark advanced, ledger settled: a re-run would send that part twice), except it
  // must not clear the operator's error badge, hence its own word. Produced by `postedOutcomeFor`.
  | "posted-partial"
  | "skipped"
  // No agent is bound to this inbox (the mirror creates a row for any inbox with traffic); the
  // caller reports it. Its sibling below is a binding that exists and cannot answer.
  | "no-agent"
  // Bound, but the config would not load (agent switched off, or its row gone), or the agent was
  // switched off or set to monitoring while the turn ran (`agentStillSpeaks` at the send fence).
  // Not "stale", whose bookkeeping is /reset's (burst left unmarked): this one asks the caller to
  // read the agent again and, for an observer, fold the burst into memory and mark it handled.
  | "agent-unavailable"
  | "empty"
  | "taken-over"
  // The run was called off while it worked (/reset retired its job, or `agentStillSpeaks` said no
  // at a send fence). Unlike "superseded", which a newer message re-answers, the burst was withdrawn
  // with the thread: one bit for both would have a caller re-arm work the operator cancelled.
  | "stale"
  // The thread was already held when this turn took the claim and the caller asked to stand down
  // (`standDownIfThreadHeld`). Nothing was written and the claim is released; the burst is still
  // owed. A read cannot tell two simultaneous starts apart: only the acquiring statement in
  // ./thread-claim.ts sees the other one, and reports it as `heldBefore`.
  | "thread-busy"
  // A person took the conversation over while this turn waited for the thread, so it stopped
  // before the invoke with nothing written, and the customer message is still owed. Unlike
  // `taken-over` (invoke ran, message in the channel, only the send suppressed), the message is in
  // no memory yet: so this word stays out of the watermark advance, and the receiver treats it like
  // the observer (no settlement at the gate, ingestion takes the message, then the row closes).
  | "taken-over-unread"
  // The inbox changed agents while the turn worked and the conversation left this one, for either of
  // the two words above. The message is owed by the background pass over the inbox, armed before this
  // is said (`passCutTurnOn`): the new agent answers it, or the team gets it when a tool that writes
  // outside had already run. So it stays out of the watermark advance.
  | "agent-changed"
  | "superseded"
  // Someone other than us answered the burst. Shaped like `superseded` (nothing posted, turn
  // undone) with the opposite bookkeeping: nobody comes after, so leaving the ledger `PROCESSING`
  // would make it eligible for recovery, which replays the turn on an answered conversation
  // (`recover-delivery.ts` only refuses a replay before a newer CUSTOMER message). So it stays out of
  // `coalesceAndRunTurn`'s exclusion list: it advances the mark and settles as `consumed`, never
  // `answered`.
  | "answered-elsewhere"
  | "blocked";

// Who knows of an owed message (../modules/debounce/owed.ts) when its turn ends in each word. Null is a word
// that decided nothing about it, so it stays owed. A person who took the conversation settles it in the
// database, and one that was only being opened here may come back.
const OWED_END: Record<RunAgentTurnOutcome, OwedEnd | null> = {
  posted: "answered",
  "posted-partial": "answered",
  "answered-elsewhere": "answered",
  empty: "agent",
  blocked: "agent",
  "taken-over": null,
  "taken-over-unread": null,
  "agent-changed": null,
  "agent-unavailable": null,
  "no-agent": null,
  skipped: null,
  stale: null,
  superseded: null,
  "thread-busy": null,
};

export function closingOwedAs(
  as: ReplyingAs,
  outcome: RunAgentTurnOutcome,
): ClosingOwed {
  const knows = OWED_END[outcome];
  return knows === null ? {} : { as, knows };
}

// The words that, after the model call, can only mean the generated reply never reached the
// customer, so `settled` refuses them at compile time. `empty` is not one: an empty turn with nothing
// to take back settles on it too.
type TurnRefusalOnly =
  | "stale"
  | "agent-unavailable"
  | "taken-over"
  | "agent-changed"
  | "superseded"
  | "answered-elsewhere"
  | "blocked";
export const turnSettlement = settlement<
  RunAgentTurnOutcome,
  TurnRefusalOnly
>();
const { refused, settled } = turnSettlement;

export interface RuntimeDeps {
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  // The external check's network half (modules/guardrails/external.ts). Tests inject.
  externalCheck?: ExternalCallDeps;
  makeClient?: (
    cfg: ConstructorParameters<typeof ChatwootClient>[0],
  ) => Promise<ChatwootClient>;
  checkpointer?: BaseCheckpointSaver;
  persistUsage?: UsagePersist;
  mcp?: McpLoadDeps;
  // Injectable fetch for the TTS provider (tests); real fetch in production.
  ttsFetch?: typeof fetch;
  // The corrupted-audio check (tests): its settings in place of `config.ttsCheck`, and its own fetch
  // so the detector is faked apart from the TTS provider.
  ttsCheck?: TtsCheckConfig;
  ttsCheckFetch?: typeof fetch;
  // Injectable fetch for the contact-authorization check (tests); real fetch in production.
  contactAuthFetch?: typeof fetch;
  // Injectable fetch for the vision provider (tests); real fetch in production.
  visionFetch?: typeof fetch;
  // Injectable fetch for the STT provider (tests); real fetch in production.
  sttFetch?: typeof fetch;
  // Injectable transcriber (tests): the whole voice-note transcription (download, provider, write-back)
  // in place of `transcribeInboundAudio`, for a test whose subject is what the words do after.
  transcribe?: typeof transcribeInboundAudio;
  // Injectable durable ownership read of the re-engage gate (tests), in place of `turnOwnsThread`: a
  // test holds it open to commit a competing write between the read and the gate's own mark.
  reengageOwnershipRead?: typeof turnOwnsThread;
  // How long a debounce flush waits for a voice note of its burst whose transcription is still in
  // flight (tests shorten it); `FLUSH_TRANSCRIPTION_WAIT_MS` otherwise.
  transcriptionWaitMs?: number;
  // Injectable download + SSRF assertion for send_image (tests); the real ones in production.
  imageDeps?: ImageFetchDeps;
  // Injectable for tests: where a document tool writes and reads its rendered PDF.
  documentsStorageDir?: string;
  // Injectable LLM speech normalizer (tests); production builds one from the agent's model when the
  // agent enables tts.normalize. Best-effort: synthesizeReply falls back to raw text on failure.
  normalizeSpeech?: (text: string) => Promise<string>;
  // Injectable sleep for the split/typing pacing (tests pass a no-op); real setTimeout otherwise.
  sleep?: (ms: number) => Promise<void>;
  // Injectable cap on the reply's wait for its read receipt (`READ_BEFORE_REPLY_MS` in production).
  readBeforeReplyMs?: number;
  // Injectable clock (tests); `new Date()` otherwise. The proactive path reads it only for the 24h
  // service window, which tests assert on both sides of a model call: real time cannot cross that
  // boundary reliably.
  now?: () => Date;
  // The ceiling on waiting for the thread, read by the nudge. Injectable because past it the
  // proactive turn proceeds beside the reader, minutes away on the wall clock. Production uses
  // `turnWaitDeadline`.
  turnWaitDeadline?: () => number;
  // The ownership read after the thread wait, injectable because the case it covers is its own
  // failure. Production uses `conversationOwnershipNow`, the webhook's reader.
  ownershipRead?: (p: {
    tenantId: bigint;
    instanceId: bigint;
    conversationId: number;
    ourAgentBotId: OurBots;
    base: PrismaClient;
  }) => Promise<
    // `closed` rides with `false` because the caller writes the `handoff` line from it; a
    // second read would describe another moment (the rule `describeClosedGate` states).
    | { ours: true; handoverId?: bigint | null }
    | { ours: false; closed: GateCloseDetail | null }
  >;
}

// The error badge for a delivery that ended incomplete, written wherever the turn returns
// "posted-partial". The callers cannot write it: they read the outcome as an answer and
// clear the badge. The cause stays in the flow log (`stage: "split"`); best-effort like
// `recordConversationError`, so a delivered half-answer never becomes a thrown turn.
async function notePartialDelivery(params: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
  // Whether the loss is a fact or a doubt: after a send timeout the message may already be in the
  // conversation, and "part did not arrive" would have the operator post a duplicate by hand.
  unproven?: boolean;
}): Promise<void> {
  await recordConversationError({
    tenantId: params.tenantId,
    instanceId: params.instanceId,
    chatwootConversationId: params.conversationId,
    error: new Error(
      params.unproven
        ? "não foi possível confirmar a entrega: o envio foi rejeitado e o Chatwoot não respondeu à releitura, então parte da resposta pode ou não ter chegado ao cliente. Confira a conversa antes de reenviar."
        : "a entrega ficou incompleta: parte do que o turno prometeu não chegou ao cliente, e não será reenviada",
    ),
    base: params.base,
  });
}

export interface RunLoadedTurnParams {
  loaded: AgentConfig;
  // The signal of the scheduler job this turn runs for. When the job's deadline ends it,
  // the graph's model call and tool boundary stop, and the turn writes nothing outward from then on
  // (no send, no silence, no receipt) unless its first send had already been claimed.
  signal?: AbortSignal;
  // Whether the customer's message ended up in the thread: called at most once, right after the
  // invoke returns. The outcome word cannot stand in (the input guardrail answers `posted` before
  // the invoke, the output guardrail `blocked` after it). The caller writes it to the ledger here,
  // since a later TTS or send failure skips the settlement. Awaited and best-effort.
  onFoldedIn?: () => void | Promise<void>;
  // Called as each tool call starts, before it can act. Past the first, the turn may have acted
  // outside the database, so a caller must not run it again on its own; a model call alone has not.
  onToolStart?: () => void;
  // Called at most once, on the way out of the turn (a throw included), with whether an answer reached
  // the customer: `delivered` for a reply balloon, a transfer's closing line or an attachment, and
  // `unconfirmed` when nothing was confirmed but a refused send may still have landed (its
  // reconciliation read failed). A slow tool's acknowledgement is neither: it says an answer is
  // coming. Not called when nothing was sent. Awaited before the durable claim is released, so what the
  // caller records about it is in place before another worker can take the thread. Best-effort.
  onAnswerDelivery?: (delivery: AnswerDelivery) => void | Promise<void>;
  // A reservation the caller holds on this turn's thread keys (a delivery recovery's), handed to
  // the rewrites of the channel at the end of the turn so they do not read it as another invoke
  // (`TurnReservation` in ./inflight.ts). The caller releases it.
  reservation?: TurnReservation;
  // What the authorization endpoint said about this contact on the check that let THIS turn happen,
  // or null when the gate is off (or this path has no verdict of its own). Required, not optional:
  // every path that reaches here asks the gate immediately before it, and a path that forgot to
  // forward the answer would silently drop the block from the prompt instead of failing.
  authContext: AuthContext | null;
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentBotId: number | null;
  threadId: string;
  // What happens to this turn if `graph.invoke` throws, from the caller that would run it again.
  // `retry`: the debounce job has attempts left and runs the burst again. `dead_letter`: this is the
  // job's last attempt, and its death writes the line that says the customer went unanswered
  // (../modules/debounce/handler.ts, `announceDeadDebounceFlush`). Either way the `generate` failure
  // line is `info`, so a turn the next run answers pages nobody and the lost one pages once. Absent
  // (a direct turn, the re-engage): nothing runs the turn again, and the line stays `error`.
  afterThrow?: "retry" | "dead_letter";
  // Optional turn correlation id. The debounce flush passes the same id it used for its own
  // `debounce` flow line, so the coalescing and the turn's stages group together in the logs.
  turnId?: string;
  // The user text to feed the graph (a single message, or the coalesced burst from a debounce flush).
  text: string;
  // Chatwoot id of the triggering message, surfaced to HTTP tools as {{message_id}}. Direct path: the
  // incoming message id; debounce flush: the burst watermark. Omitted ⇒ {{message_id}} stays unset.
  messageId?: number;
  // Every inbound message this turn answers, for the WhatsApp read receipt (empty: no receipt).
  // Required so a new coalescing entry point cannot compile while acknowledging only the newest.
  readMessageIds: number[];
  // The messages whose words this turn's input carries (a voice note waiting on STT is only a
  // placeholder), stamped on the input so a later reply that reads it knows what it answers.
  inputMessageIds: number[];
  // The messages this input carries only in part, with the parts they still lack (a voice note read
  // as a placeholder, a file that could not be read), stamped so a later delivery of one adds only
  // what the input did not have.
  inputPendingParts?: Readonly<Record<number, readonly LatePart[]>>;
  // Whether the customer's turn included a voice note; drives the "mirror" TTS reply mode.
  userSentAudio?: boolean;
  base?: PrismaClient;
  deps?: RuntimeDeps;
  // Optional last-moment gate, after the assignee re-check and before the post. Anything but
  // `"post"` suppresses the reply and decides the outcome, since only the gate knows which of its
  // two refusals it is. Supersede only: the at-most-once claim is `claimReply` below.
  shouldPost?: () => Promise<PostVerdict>;
  // Which burst this turn claims; required and nullable because it is what makes two posting paths
  // exclusive (`null`: nothing anyone else could post, e.g. the playground). Claimed here, not by
  // the caller, so one column decides for every path that sends.
  claimReply: {
    conversationDbId: bigint;
    toMessageId: number;
    // The ids this turn is exclusive over, one row each; disjoint lists do not exclude each other.
    // `toMessageId` is where the scalar column moves to, for readers below the per-message floor.
    messageIds: readonly number[];
    // The newest message that is not a reaction, the one a chosen silence answers; null when there is
    // only a reaction, and `toMessageId` when left out.
    silenceUpTo?: number | null;
    // Who asked, forwarded to the claim, which decides from it whether a deliberate silence may be
    // overturned (`ReplyInitiator`).
    initiatedBy: ReplyInitiator;
    // The claim is this turn's, one statement before its first send. It is never given back.
    onWon?: () => void;
    // Why the claim was lost. The outcome word cannot carry it: every loss stands down the same way,
    // but a partial conflict leaves messages nobody claimed and nothing scheduled for them.
    onLost?: (reason: "claimed" | "handled" | "dispensed" | "partial") => void;
    // How far the handled watermark may have moved with the claim still standing, checked under the
    // claim's row lock so a skip cannot land between the read and the claim. The direct turn and the
    // flush pass `toMessageId - 1`; the manual re-engage (which answers a tail the mark covers)
    // passes the mark it read on the way in, where null means "no mark was there", not "no ceiling".
    maxHandledAllowed: number | null;
    // The newest message on the page the last gate before the send read, when it read one.
    newestSeen?: () => number | null;
    // Whether this reply also answers the older messages whose words its model read: a message whose
    // own turn was superseded is answered by the reply of the turn that superseded it, so the claim
    // covers it too, without deciding it, and a redelivery of it finds it answered.
    coversHistoryInputs?: boolean;
    // Told which of those older messages the won claim wrote, so the caller can settle their
    // deliveries once the reply is out.
    onAlsoClaimed?: (messageIds: number[]) => void;
    // Told that the turn stood down before its model because another turn's reply had claimed the
    // burst: nothing was read, so this delivery is a duplicate. `replied` says a reply claim covers
    // every member, so another turn read them; a dispensal or a mark alone says nothing of the kind.
    onAnsweredElsewhere?: (how: { replied: boolean }) => void;
    // Whether every loss stands the turn down before its model, a loss from the handled mark or a
    // dispensal range and a dispensal whose words the thread lacks included: the claim at the send would
    // refuse the reply anyway, and the model's tools would act on a message nobody is to answer. The
    // caller keeps the burst in memory by ingestion where the thread has it; a conversation-keyed
    // thread has none, so the burst stays out of it.
    standsDownOnEveryLoss?: boolean;
  } | null;
  // Whether the run that queued this turn is still wanted, asked inside the `ingest:` section and
  // before each post. `strict` (inside the section, before any write) stops the run on an unreadable
  // answer, since "still wanted" there recreates what /reset cleared; elsewhere it guards a send and
  // an unreadable answer continues, fenced by the final CAS. Required and nullable so each caller
  // answers; `null` for a webhook turn, which no job can call off.
  stillWanted: ((opts: { strict: boolean }) => Promise<boolean>) | null;
  // Stand down as "thread-busy", writing nothing, when the claim reports another invoke already
  // reading the thread (`heldBefore`). Optional because only the debounce flush can defer; the
  // exclusion is not in `markTurnOwning` because that claim counts on purpose (appends and
  // compaction reservations share a thread with a turn). See docs/graph.md, "Pieces".
  standDownIfThreadHeld?: boolean;
  // Wait out an invoke already on the thread, then read a channel holding its answer: of two
  // overlapping invokes, the one finishing second undoes the first. Opt-in because the debounce
  // flush defers instead; `runAgentTurn` sets it. The nudge waits too, unflagged (./nudge.ts).
  // See docs/graph.md, "Pieces" (the thread-claim entries).
  waitForThreadTurn?: boolean;
  // Whether the ownership gate after the wait acts (absent or `true`: whenever a wait happened).
  // Separate from `waitForThreadTurn`: the wait is about the thread, the gate about what it cost.
  recheckOwnershipAfterWait?: boolean;
  // This turn already waited before arriving here for something other than the thread queue (the
  // re-engage extracting unopened attachments, up to 60s each). The ownership gate exists for that
  // window: the post-generation recheck suppresses the send but cannot undo a tool's side effects.
  waitedBeforeInvoke?: boolean;
}

// What the hand-over asks of the conversation row, read live at the end of the turn:
// whether anyone on our side has ever spoken in it (the predicate the follow-up gate uses,
// `ourSideHasSpoken`; a human reply that landed while the model ran counts), and whether the bot
// still owns it. The second is the post-generation recheck asked AGAIN, because moderation and
// attachment delivery sit between that recheck and here, and an operator who resolved or snoozed the
// conversation in that window must not see it reopened. A row that cannot be found answers "spoken"
// and "not ours", the reading that changes nothing.
export async function handoverRow(
  base: PrismaClient,
  tenantId: bigint,
  conversationDbId: bigint | null,
  ourBot: OurBots,
): Promise<{ spoken: boolean; ours: boolean }> {
  if (conversationDbId === null) return { spoken: true, ours: false };
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findUnique({
      where: { id: conversationDbId },
      select: {
        lastRepliedMessageId: true,
        chatwootFirstReplyAt: true,
        lastProactiveAt: true,
        assigneeType: true,
        assigneeId: true,
        status: true,
      },
    }),
  );
  if (!row) return { spoken: true, ours: false };
  return {
    spoken: ourSideHasSpoken(row),
    ours: shouldBotHandle(
      {
        assigneeType: row.assigneeType,
        assigneeId: row.assigneeId,
        status: row.status,
      },
      { ourAgentBotId: ourBot },
    ),
  };
}

// Whether this turn answers the customer messages that reopened a resolved conversation, read off
// Chatwoot's activity trail on a fresh page (./reopened-by-burst.ts). An unreadable page answers no.
export async function answersTheReopen(
  client: Pick<ChatwootClient, "getMessages">,
  conversationId: number,
  messageIds: readonly number[] | undefined,
): Promise<boolean> {
  if (!messageIds || messageIds.length === 0) return false;
  try {
    const page = parseChatwootMessages(
      await client.getMessages(conversationId),
    );
    return burstReopenedResolved(page, messageIds);
  } catch (err) {
    logger.warn(
      { err, conversationId },
      "reopen check: page read failed; leaving the conversation as it is",
    );
    return false;
  }
}

// Same line the tool's side-effect reporter writes (prepare.ts onSideEffectError), so the Logs page
// and the alert see the deferred close's label trouble where they see the immediate one's.
function reportResolveLabels(flow: FlowContext, result: ResolveLabelsResult) {
  const warn = (
    phase: string,
    detail: Record<string, unknown>,
    msg: string,
    level: "warn" | "info" = "warn",
  ) =>
    emitFlowEvent(flow, {
      stage: "tool",
      level,
      status: "error",
      detail: { ...detail, tool: "resolve_conversation", phase },
      errorMessage: msg,
    });
  if (result.unknown.length > 0)
    warn(
      "resolve_labels_unknown",
      { labels: result.unknown },
      `resolve labels not in the account: ${result.unknown.join(", ")}`,
    );
  if (result.outcome === "failed" || result.heldBy === "unread")
    warn(
      "resolve_labels",
      {},
      result.error instanceof Error
        ? result.error.message
        : String(result.error),
      // NOTE: Held back on a contact whose open case could not be ruled out: the close went through,
      // so `info`, the same split the immediate close makes.
      result.outcome === "failed" ? "warn" : "info",
    );
}

// Applies a deferred resolve_conversation intent after the reply is delivered: toggling mid-turn
// would make the recheck read our own resolve as a takeover, and posting reopens it anyway.
// Called only on "posted" and "empty". Failures inside are caught and reported as a flow warn,
// leaving the conversation pending. Answers whether the toggle landed.
async function applyDeferredResolve(
  client: ChatwootClient,
  conversationId: number,
  turnState: TurnState,
  flow: FlowContext,
  origin: {
    tenantId: bigint;
    instanceId: bigint;
    base: PrismaClient;
    // What the ownership recheck saw, status and version together. Read from the row BEFORE the
    // toggle, because after it the mirror may already carry our own close and a re-read could not
    // tell it from somebody else's.
    observed: ObservedConversation;
    // The run's ownership-aware fence (a takeover as well as a withdrawal). The label write is a wait
    // after the caller's last ask, so it is asked inside the label queue and again before the toggle.
    stillWanted?: () => Promise<boolean>;
    // The conversation is another agent's by now, and closing it would end the handover and what it left owed.
    wentToAnother: () => Promise<boolean>;
  },
): Promise<boolean> {
  if (!turnState.resolveRequested) return false;
  // Read before the intent is cleared: it is what says the labels belong to this close.
  const labels = resolveLabelsFor(turnState);
  turnState.resolveRequested = false;
  let closed = false;
  try {
    if (await origin.wentToAnother()) return false;
    // Read live, not from `origin.observed` (taken before a slow delivery): a close landing in
    // that window would otherwise be credited to the agent.
    const observed = await observeBeforeClose(
      client,
      conversationId,
      origin.observed,
    );
    // NOTE: Labels go before the toggle, since Chatwoot reads the survey rules on the status change.
    // A label that could not be written does not keep the conversation open.
    reportResolveLabels(
      flow,
      await applyResolveLabels({
        client,
        tenantId: origin.tenantId,
        conversationId,
        // NOTE: Somebody else's close already landed; a label would claim it for the agent.
        labels: observed.status === "resolved" ? [] : labels,
        caseHold: turnState.resolveCaseHold,
        stillWanted: origin.stillWanted,
      }),
    );
    // NOTE: Only a close that waited on labels asks again.
    if (
      labels.length > 0 &&
      origin.stillWanted &&
      !(await origin.stillWanted())
    ) {
      return false;
    }
    await client.toggleStatus(conversationId, "resolved");
    // NOTE: Closed from here on, whatever the bookkeeping below does.
    closed = true;
    // NOTE: The Resolution funnel counts this close as the agent's; every other path to "resolved"
    // records its own origin, or none outside our code.
    await recordResolutionOrigin({
      tenantId: origin.tenantId,
      conversation: {
        chatwootInstanceId: origin.instanceId,
        chatwootConversationId: conversationId,
      },
      origin: "agent",
      observed,
      base: origin.base,
    });
    emitFlowEvent(flow, {
      stage: "handoff",
      status: "ok",
      detail: { outcome: "resolved" },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn(
      "deferred resolve failed (conv=%s): %s",
      String(conversationId),
      msg,
    );
    emitFlowEvent(flow, {
      stage: "handoff",
      level: "warn",
      status: "error",
      detail: { outcome: "resolved" },
      errorMessage: msg,
    });
  }
  return closed;
}

// What a batch of queued attachments did. Several fields rather than one bit because "nothing
// arrived" has distinct causes: a failed send is a turn error the operator is told about, a
// revocation is their own click, and a called-off run is the conversation being cleared.
interface AttachmentDelivery {
  // Something reached the customer.
  sent: boolean;
  // At least one attachment was attempted and did not get through. Neither a revocation nor a
  // called-off run is a failure: nothing was attempted for either.
  failed: boolean;
  // The run was retired part-way through the batch. Read with `sent`: reporting "stale" after a
  // picture already left would hand the burst to the next flush, which sends it again.
  calledOff: boolean;
  // Another turn holds the reply claim on this burst, so the batch never started. Always with
  // `sent: false`: the ask is one statement before the first send, and the gate is memoized, so a
  // batch that delivered anything had already won the claim.
  lostClaim: boolean;
}

// Delivers the files the agent queued this turn after the reply's gates, best-effort per file.
// Called only on the "posted" and "empty" outcomes; other outcomes drop the queue.
async function deliverPendingAttachments(
  client: ChatwootClient,
  conversationId: number,
  turnState: TurnState,
  flow: FlowContext,
  // Takes each caption that went out, with the call that wrote it. Filled here and not returned, so
  // no caller can deliver a caption and lose it.
  sentForCalls: SentForCall[],
  document?: { tenantId: bigint; base: PrismaClient },
  // Asked before each attachment: a run called off after the second file must not post the third.
  calledOff: () => Promise<boolean> = async () => false,
  // Asked right before the first send, so a batch that sends nothing never marks the burst
  // answered. Memoized by the caller.
  claimBeforeSend: () => Promise<boolean> = async () => true,
  // What the messages of this reply name themselves by, where one can be owed.
  replyClaim: string | null = null,
): Promise<AttachmentDelivery> {
  // Sorted by the model's tool-call order, not by the order the downloads finished in: the
  // batch runs concurrently, and a caption only makes sense next to the picture it was written for.
  const queued = turnState.pendingAttachments
    .splice(0)
    .sort((a, b) => a.order - b.order);
  let sent = false;
  let failed = false;
  let stopped = false;
  let lostClaim = false;
  for (const file of queued) {
    // NOTE: A queued document is bytes, so revocation is re-read right before the send. The instant
    // between this read and the HTTP call stays open on purpose: a lock across a Chatwoot call would
    // make revocation wait behind the system it stops, and a late revoke still kills the link.
    if (file.documentId && document) {
      // Fails closed and locally: a database error must not throw out of the loop and cost the
      // customer the reply.
      const live = await runScopedOn(
        document.base,
        { tenantId: document.tenantId, userId: null, role: "TENANT_ADMIN" },
        (db) =>
          db.issuedDocument.findUnique({
            where: { id: file.documentId as bigint },
            select: { revoked: true },
          }),
      ).catch((e: unknown) => {
        logger.warn(
          "document %s: revocation recheck failed before delivery — not sending: %s",
          String(file.documentId),
          e instanceof Error ? e.message : String(e),
        );
        return null;
      });
      if (live?.revoked !== false) {
        // `revoked` is the operator's decision; anything else (lookup failed, row gone) is a
        // failure. The caller's bit and the operator's line are decided here together so they agree.
        const revoked = live?.revoked === true;
        if (!revoked) failed = true;
        emitFlowEvent(flow, {
          stage: "tool",
          ...(revoked
            ? {
                status: "skipped" as const,
                detail: { tool: file.tool, outcome: "revoked_before_delivery" },
              }
            : {
                level: "warn" as const,
                status: "error" as const,
                detail: { tool: file.tool, outcome: "revocation_unknown" },
                errorMessage:
                  "could not confirm whether this document was revoked; it was not sent",
              }),
        });
        continue;
      }
    }
    // NOTE: Asked after the revocation lookup: no I/O may sit between an ask and the write it guards
    // (the rule in ./nudge.ts).
    if (await calledOff()) {
      stopped = true;
      break;
    }
    // NOTE: The claim goes last, one statement before the send that answers an attachment-only turn.
    if (!(await claimBeforeSend())) {
      lostClaim = true;
      break;
    }
    try {
      await client.sendFileAttachment(
        conversationId,
        file.bytes,
        file.fileName,
        file.mime,
        // NOTE: The caption is the model's text, escaped for Chatwoot's Liquid.
        {
          caption:
            file.caption === undefined
              ? undefined
              : literalForChatwoot(file.caption),
          ...(replyClaim === null
            ? {}
            : { sendId: replySendId(newReplyKey(replyClaim)) }),
        },
      );
      sent = true;
      if (file.callKey && file.caption)
        sentForCalls.push({ callKey: file.callKey, text: file.caption });
      emitFlowEvent(flow, {
        stage: "tool",
        status: "ok",
        // NOTE: The queueing tool, not a constant, so the operator finds the line under the tool
        // they granted.
        detail: { tool: file.tool, outcome: "sent" },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.warn(
        "%s delivery failed (conv=%s): %s",
        file.tool,
        String(conversationId),
        msg,
      );
      emitFlowEvent(flow, {
        stage: "tool",
        level: "warn",
        status: "error",
        detail: { tool: file.tool, outcome: "failed" },
        errorMessage: msg,
      });
      failed = true;
    }
  }
  return { sent, failed, calledOff: stopped, lostClaim };
}

function describeClaimLoss(reason: ReplyClaimLoss): string {
  return reason === "handled"
    ? "the burst was already handled"
    : reason === "dispensed"
      ? "the burst was deliberately dispensed"
      : reason === "partial"
        ? "another turn holds part of this burst"
        : "another turn holds the reply claim";
}

// Takes the reply claim, here because the direct turn, the debounce flush and the manual re-engage
// all share this tail, and at-most-once holds only while they claim the same column. The claim is
// never given back: a failed send leaves the burst marked, trading a lost reply (surfaced by
// `lastError` and the re-engage button) for never sending a duplicate. A release on failure would
// change that trade for every posting path. See docs/graph.md, "The reply claim".
export function runLoadedTurn(
  params: RunLoadedTurnParams,
): Promise<RunAgentTurnOutcome> {
  return inTurnOf(params.loaded.conversationDbId, () =>
    runClaimingTurn(params),
  );
}

async function runClaimingTurn(
  params: RunLoadedTurnParams,
): Promise<RunAgentTurnOutcome> {
  const target = params.claimReply;
  if (!target) return runTurnBody(params);
  const base = params.base ?? basePrisma;
  // The older messages this reply answers: the members of every input of this conversation below
  // the trigger in the history any model round of this turn read (`noteHistoryRead`, after the
  // ceiling), so a template sent before the invoke reads none, and text a round wrote beside an
  // earlier call keeps what that round read. The claim writes only the ones no row or dispensal
  // decides yet and that sit above the per-message floor.
  const historyInputs = new Set<number>();
  const alsoAnswers = (): number[] =>
    [...historyInputs].filter((id) => !target.messageIds.includes(id));
  const noteHistoryRead = (history: readonly BaseMessage[]): void => {
    for (const m of history) {
      if (
        m.getType() !== "human" ||
        stampedConversationId(m) !== params.conversationId
      ) {
        continue;
      }
      for (const id of stampedMessageIds(m)) {
        if (id < target.toMessageId) historyInputs.add(id);
      }
    }
  };
  // Memoized and asked by the first site one statement before a real send, not by the
  // supersede gate: turns that then say nothing (guardrail, empty reply, revoked document) must
  // leave the column untouched. Two racing turns still meet in one atomic CAS.
  let decided: boolean | null = null;
  // What this reply's messages name themselves by, in a conversation where one can be owed
  // (../modules/debounce/owed.ts).
  const replyClaim =
    params.loaded.handoverId == null ? null : crypto.randomUUID();
  // The older messages a won claim wrote; null while no claim was won.
  let alsoClaimed: number[] | null = null;
  const claimBeforeSend = async (): Promise<boolean> => {
    if (decided !== null) return decided;
    const claim = await claimReplyBurst({
      tenantId: params.tenantId,
      conversationDbId: target.conversationDbId,
      toMessageId: target.toMessageId,
      maxHandledAllowed: target.maxHandledAllowed,
      messageIds: target.messageIds,
      initiatedBy: target.initiatedBy,
      alsoAnswers: alsoAnswers(),
      as: params.loaded,
      reply: replyClaim,
      newestSeen: target.newestSeen?.() ?? null,
      base,
    });
    if (claim.won) alsoClaimed = claim.alsoClaimed ?? [];
    if (claim.won) target.onWon?.();
    if (claim.won && claim.alsoClaimed)
      target.onAlsoClaimed?.(claim.alsoClaimed);
    if (!claim.won) {
      target.onLost?.(claim.reason);
      logger.info(
        "turn: %s (conv=%s target=%s), deferring",
        describeClaimLoss(claim.reason),
        String(params.conversationId),
        String(target.toMessageId),
      );
    }
    decided = claim.won;
    return decided;
  };
  // The closing line of a completed transfer, asked only after the ordinary claim lost: the same
  // burst, claimed past the silences (a dispensal, a moved mark) that the hand-over itself caused, and
  // still refused by any claim another turn holds. Memoized, so one turn sends one line.
  let transferDecided: boolean | null = null;
  const claimForTransfer = async (): Promise<boolean> => {
    if (transferDecided !== null) return transferDecided;
    const claim = await claimReplyBurst({
      tenantId: params.tenantId,
      conversationDbId: target.conversationDbId,
      toMessageId: target.toMessageId,
      maxHandledAllowed: target.maxHandledAllowed,
      messageIds: target.messageIds,
      initiatedBy: "transfer",
      alsoAnswers: alsoAnswers(),
      as: params.loaded,
      reply: replyClaim,
      newestSeen: target.newestSeen?.() ?? null,
      base,
    });
    if (claim.won) alsoClaimed = claim.alsoClaimed ?? [];
    if (claim.won) target.onWon?.();
    if (claim.won && claim.alsoClaimed)
      target.onAlsoClaimed?.(claim.alsoClaimed);
    transferDecided = claim.won;
    return transferDecided;
  };
  // The older messages this reply answers besides its burst: the ones the claim wrote, or before it is
  // asked the ones it would write.
  const alsoAnswered = async (): Promise<number[]> =>
    alsoClaimed ??
    (await readAlsoAnswerable({
      tenantId: params.tenantId,
      conversationDbId: target.conversationDbId,
      messageIds: alsoAnswers(),
      base,
    }));
  // Read-only: what the claim above would answer now.
  const peek = (): Promise<ReplyClaimPeek> =>
    peekReplyClaim({
      tenantId: params.tenantId,
      conversationDbId: target.conversationDbId,
      toMessageId: target.toMessageId,
      maxHandledAllowed: target.maxHandledAllowed,
      messageIds: target.messageIds,
      initiatedBy: target.initiatedBy,
      as: params.loaded,
      base,
    });
  // Once the claim was asked its answer stands.
  const claimAlreadyLost = async (): Promise<boolean> => {
    if (decided !== null) return !decided;
    return (await peek()).loss !== null;
  };
  // Before the model: a burst whose messages carry the rows the claim at the send refuses on (another
  // turn's reply claim, or a dispensal written by id, say by the ownership gate while a person held the
  // conversation) stands down here, so its model and tools never run. A dispensal does not say the
  // message was read, so its members must already be in the thread (`wordsHeld`). Not a loss from the
  // mark or a dispensal range alone: that turn still reads its messages in before losing at the send,
  // unless the caller stands down on every loss (`standsDownOnEveryLoss`). Reported as the claim at the send reports it. The claim itself stays at the send.
  const claimLostBeforeInvoke = async (
    wordsHeld: (ids: readonly number[]) => Promise<boolean>,
    opts: { report?: boolean } = {},
  ): Promise<boolean> => {
    const { loss, decided, dispensedIds } = await peek();
    if (loss === null) return false;
    // NOTE: With part of the burst still open, only a loss the caller retries comes back for it (the
    // flush reschedules on `partial`): otherwise the turn reads it in and loses at the send.
    if (decided === "some" && (loss !== "partial" || !target.onLost)) {
      return false;
    }
    // NOTE: A caller that stands down on every loss needs no proof the thread holds the burst.
    if (!target.standsDownOnEveryLoss) {
      if (decided === "none") return false;
      if (dispensedIds.length > 0 && !(await wordsHeld(dispensedIds))) {
        return false;
      }
    }
    // NOTE: A read made only to skip work reports nothing: the read that stands the turn down does.
    if (opts.report === false) return true;
    target.onLost?.(loss);
    target.onAnsweredElsewhere?.({
      replied: decided === "all" && dispensedIds.length === 0,
    });
    logger.info(
      "turn: %s before the model (conv=%s target=%s), standing down",
      describeClaimLoss(loss),
      String(params.conversationId),
      String(target.toMessageId),
    );
    return true;
  };
  try {
    return await runTurnBody({
      ...params,
      claimBeforeSend,
      claimForTransfer,
      claimAlreadyLost,
      claimLostBeforeInvoke,
      alsoAnswered,
      replyClaim,
      ...(target.coversHistoryInputs ? { noteHistoryRead } : {}),
    });
  } finally {
    // The owed messages this reply took are over with it. Left claimed, a process that stops later would
    // leave them looking like the ones of a turn it died in.
    const also = alsoClaimed as number[] | null;
    if (also !== null && params.loaded.handoverId != null)
      await runScopedOn(base, sysCtx(params.tenantId), (db) =>
        settleClaimed(db, {
          conversationDbId: target.conversationDbId,
          messageIds: [...target.messageIds, ...also],
          reply: replyClaim,
        }),
      ).catch((err) => {
        logger.warn(
          { err, conv: params.conversationId },
          "turn: could not settle the owed messages its reply took",
        );
      });
  }
}

// `RunLoadedTurnParams` plus the claim gate the wrapper above built. Not on the public type because
// no caller may supply it; absent (the playground, no triggering message), it answers yes.
type RunTurnBodyParams = RunLoadedTurnParams & {
  claimBeforeSend?: () => Promise<boolean>;
  claimForTransfer?: () => Promise<boolean>;
  claimAlreadyLost?: () => Promise<boolean>;
  claimLostBeforeInvoke?: (
    wordsHeld: (ids: readonly number[]) => Promise<boolean>,
    opts?: { report?: boolean },
  ) => Promise<boolean>;
  noteHistoryRead?: (history: readonly BaseMessage[]) => void;
  alsoAnswered?: () => Promise<number[]>;
  replyClaim?: string | null;
};

// Whether a read receipt on this channel can reach anything. Unknown counts as WhatsApp: the
// mirrored `channelType` stays null until a sync, and the cost of guessing wrong is one request
// Chatwoot answers 200 and drops for channels without `read_messages`, while the strict check would
// silently drop the tick on a real WhatsApp conversation.
function channelCanReadReceipt(channelType: string | null): boolean {
  return channelType === null || channelType === "Channel::Whatsapp";
}

// How long a reply waits for the read receipt that has to reach Chatwoot before it.
const READ_BEFORE_REPLY_MS = 3_000;

// Builds the client, tools and graph from an already-loaded AgentConfig, invokes the thread,
// re-checks the live assignee, consults `shouldPost`, then posts via the bot token.
// The whole turn runs inside a sensitive scope that asks its TurnValueLog once one exists, so an error
// the process log writes after the turn read a sensitive call or result keeps no text, wherever in the
// turn it is written (the audio reply's speech rewrite included).
async function runTurnBody(
  params: RunTurnBodyParams,
): Promise<RunAgentTurnOutcome> {
  const cut = { settled: false };
  const outcome = await withLateSensitiveScope((bindSensitive) =>
    runScopedTurnBody(params, bindSensitive, cut),
  );
  // NOTE: Whatever stood down without asking did it before the agent's model (a gate, the turn limit,
  // the input guardrail), so no tool ran and nothing holds the thread.
  return !cut.settled &&
    (outcome === "taken-over-unread" ||
      outcome === "taken-over" ||
      outcome === "agent-unavailable") &&
    (await cutTurn(params, {
      acted: false,
      silenced: outcome === "agent-unavailable",
    })) === "owed"
    ? "agent-changed"
    : outcome;
}

// Whether the conversation is another agent's by now, handed over by this turn or since it began.
async function wentToAnother(
  {
    base,
    tenantId,
    loaded: { conversationDbId, handoverId, agentId },
  }: RunTurnBodyParams,
  ask = passedOn,
  // The conversation's last handover, when the caller has just read it. Null is one never handed over.
  last?: bigint | null,
): Promise<boolean> {
  if (conversationDbId === null) return false;
  if (handedOverHere(conversationDbId) !== null) return true;
  if (last === null) return false;
  return runScopedOn(base ?? basePrisma, sysCtx(tenantId), (db) =>
    ask(db, { conversationDbId, as: { agentId, handoverId } }),
  );
}

// `passCutTurnOn` for this turn.
function cutTurn(
  params: RunTurnBodyParams,
  how: { acted: boolean; silenced: boolean; failed?: boolean },
): ReturnType<typeof passCutTurnOn> {
  return runScopedOn(params.base ?? basePrisma, sysCtx(params.tenantId), (db) =>
    passCutTurnOn(db, {
      tenantId: params.tenantId,
      instanceId: params.instanceId,
      conversationId: params.conversationId,
      agentId: params.loaded.agentId,
      ...how,
    }),
  );
}

async function runScopedTurnBody(
  params: RunTurnBodyParams,
  bindSensitive: (sensitive: () => boolean) => void,
  // Set once the turn asked what a change of agent leaves of it.
  cut: { settled: boolean },
): Promise<RunAgentTurnOutcome> {
  // The turn's wall time starts here, before the config is read.
  const turnStartedAt = performance.now();
  // The closing line is owed to a turn that reached a model or left a message, not to one a
  // gate stopped first.
  let reachedModel = false;
  // Every real send here is one statement after an ask on this; the default sends.
  const askClaim = params.claimBeforeSend ?? (async () => true);
  // Once a send is claimed the burst is this turn's, and a reply on its way finishes past the
  // deadline.
  let sendClaimed = false;
  // Set further down. A completed transfer is as spent as a send: a retry would find the
  // conversation a person's, so its promised line is this run's to deliver.
  let handoffOf: HandoffTurnState | undefined;
  // Whether the job's deadline has ended this run for what is still unsent.
  const pastDeadline = (): boolean =>
    params.signal?.aborted === true &&
    !sendClaimed &&
    handoffOf?.completed !== true;
  const claimBeforeSend = async (): Promise<boolean> => {
    // NOTE: A run past its deadline was failed and its retry answers this burst. Asked before the
    // first send only: once claimed, the retry finds the burst taken, and stopping a split reply
    // halfway would leave a truncated answer no retry can complete.
    if (pastDeadline()) {
      logger.info(
        "turn: the job's deadline ended this run (conv=%s), not sending",
        String(params.conversationId),
      );
      return false;
    }
    const won = await askClaim();
    if (!won) return false;
    sendClaimed = true;
    await readBeforeReply();
    return true;
  };
  // The claim for the closing line of a transfer this turn completed, asked only once it landed.
  // Once the conversation is a person's no later turn speaks for the burst, so a claim lost to the
  // silence the hand-over caused (a gate exit's dispensal, a mark moved past it) is asked again past
  // it. Another turn's claim still refuses it. See docs/graph.md, "The reply claim".
  const claimTransferLine = async (): Promise<boolean> => {
    if (await claimBeforeSend()) return true;
    if (!(await params.claimForTransfer?.())) return false;
    await readBeforeReply();
    return true;
  };
  // Applied before anything reads the config, so the model, the output guardrail and the
  // audited row all see the same prompt.
  const { tenantId, instanceId, conversationId, agentBotId, threadId, text } =
    params;
  const base = params.base ?? basePrisma;
  const withAuth = withAuthContextSection(params.loaded, params.authContext);
  // The summaries the other-inbox block finds owed, armed once the turn is past every stand-down ahead
  // of the model: a billed job armed for a prompt a stood-down turn never sends.
  const owedSummaries: Array<() => Promise<void>> = [];
  // The other-inbox block reads Chatwoot and can arm billed summaries, so a turn the turn limit is about
  // to refuse does not build it. The gate below still decides; this only reads the same verdict early,
  // and a verdict that cannot be read builds the block as before.
  const turnLimitAhead =
    withAuth.otherInboxesConfig.enabled &&
    withAuth.maxTurnsPerHour > 0 &&
    withAuth.conversationDbId !== null
      ? await turnLimitVerdict({
          tenantId,
          conversationDbId: withAuth.conversationDbId,
          limit: withAuth.maxTurnsPerHour,
          base,
        }).catch(() => null)
      : null;
  const loaded =
    turnLimitAhead?.over || turnLimitAhead?.handoverPending
      ? withAuth
      : await withOtherInboxesContext(
          withAuth,
          { tenantId, instanceId, conversationId },
          {
            base,
            loadClient: (t, i) =>
              loadChatwootClient(t, i, {
                base,
                makeClient: params.deps?.makeClient,
              }),
            defer: (arm) => owedSummaries.push(arm),
          },
        );

  // One turnId correlates every stage; source "inbox" means warn/error may page an alert.
  const flow: FlowContext = {
    tenantId,
    turnId: params.turnId ?? crypto.randomUUID(),
    source: "inbox",
    conversationId: loaded.conversationDbId,
    agentId: loaded.agentId,
    inboxId: loaded.inboxDbId,
    threadId,
    base,
    fullDetail: loaded.fullDetail,
    fullDetailRetentionDays: loaded.fullDetailRetentionDays,
  };
  if (loaded.otherInboxesReport) {
    emitFlowEvent(flow, otherInboxesFlowEvent(loaded.otherInboxesReport));
  }

  // The bot token is the persona's, so replies are attributed to its Agent Bot. Wrapped so the
  // turn knows which messages it created, whoever sent them.
  const recorded = recordSends(
    quietTyping(
      await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: params.deps?.makeClient,
        botToken: loaded.agentBotToken ?? undefined,
      }),
      loaded,
    ),
  );
  const client = recorded.client;

  // Asked at each outward write, never upstream of it: a round trip grows between an ask and
  // its effect. It also carries the operator switching the agent off or to monitoring, since the
  // loaded config is waits old by the last send. `silenced` latches which refusal it was ("stale"
  // leaves the burst unmarked, "agent-unavailable" has the caller re-read the agent); the episode
  // is asked first, so a run that lost both answers "stale". See docs/graph.md, "Asked at the write".
  let silenced = false;
  // Whose bots are ours where this turn asks if the conversation is still its own. A turn that handed it
  // over goes on until its last line, whichever bot of ours has it by then: only a person stops it.
  const ourBotsHere = (): OurBots =>
    handedOverHere(loaded.conversationDbId)?.ourBots ??
    botsOf(loaded) ??
    agentBotId;
  const writeCalledOff = async (): Promise<boolean> => {
    if (
      params.stillWanted !== null &&
      !(await params.stillWanted({ strict: false }))
    ) {
      return true;
    }
    if (!(await agentStillSpeaks(tenantId, loaded.agentId, base))) {
      silenced = true;
      return true;
    }
    // NOTE: Past its deadline, any write (a silence, a guardrail refusal, a receipt) would settle the
    // burst its retry answers, so it reads as a withdrawal. Read after the reads above, where the
    // deadline can fire; not once a send was claimed.
    return pastDeadline();
  };
  const standDown = (): "stale" | "agent-unavailable" =>
    silenced ? "agent-unavailable" : "stale";

  // Who owns the conversation per the mirror right now; the receiver's answer is old by the
  // time a write lands, and no later recheck can unwrite a message. Throws when it cannot answer:
  // `botOwnsItNow` reads a failure as "not ours" (the hand-back note stays owed), while the
  // guardrail's transfer wants the opposite default and decides for itself.
  const ownershipNow = async (): Promise<boolean> =>
    await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const conv = await db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: conversationId,
          },
        },
        select: { assigneeType: true, assigneeId: true, status: true },
      });
      return shouldBotHandle(
        {
          assigneeType: conv?.assigneeType ?? null,
          assigneeId: conv?.assigneeId ?? null,
          status: conv?.status ?? null,
        },
        { ourAgentBotId: ourBotsHere() },
      );
    });
  const botOwnsItNow = async (): Promise<boolean> =>
    await ownershipNow().catch((err) => {
      logger.warn(
        { err, conv: conversationId },
        "hand-back note: ownership read failed; leaving the note owed",
      );
      return false;
    });

  // The WhatsApp read receipt, in the tail both entry points share, sent once the turn is past every
  // stand-down ahead of the model: a turn past them reads the messages, and the tick promises no
  // reply. Not driven by `lastHandledMessageId`, which also moves for bursts nobody read. As an
  // outward write it asks, at the write: a real conversation (the playground is id 0), a channel that
  // can show it, `writeCalledOff`, `botOwnsItNow` (fail-closed), and `markRead` skips an empty list.
  // Never the reply claim: a receipt observes, it does not consume. Best-effort. See docs/graph.md,
  // "The read receipt".
  const acknowledgeRead = async (): Promise<void> => {
    if (
      loaded.readReceiptMode !== "on_read" ||
      params.conversationId <= 0 ||
      !channelCanReadReceipt(loaded.channelType) ||
      (await writeCalledOff()) ||
      !(await botOwnsItNow())
    ) {
      return;
    }
    // NOTE: try/catch, not `.catch()`: a client that predates the method throws TypeError
    // synchronously while invoking, which `.catch()` does not see.
    try {
      await client.markRead(params.conversationId, params.readMessageIds);
    } catch {
      // NOTE: Swallowed on purpose: see above.
    }
  };

  // The `on_typing` receipt: awaited (up to a cap) right before the first thing the customer sees of the
  // reply, once per turn, so a turn that says nothing marks nothing. A won claim calls it, which covers
  // every send; split balloons claim after their typing pause, so `deliverText` calls it before the
  // indicator. Who owns the conversation is not asked: a transfer's closing line leaves after it moved.
  // One promise for every caller: the tools of one step run at once, and each waits for the same receipt.
  let receipt: Promise<void> | null = null;
  const readBeforeReply = async (): Promise<void> => {
    if (
      loaded.readReceiptMode !== "on_typing" ||
      params.conversationId <= 0 ||
      !channelCanReadReceipt(loaded.channelType)
    ) {
      return;
    }
    receipt ??= sendReceipt();
    await receipt;
  };
  const sendReceipt = async (): Promise<void> => {
    const read = async (): Promise<void> => {
      // The burst is marked even when the older messages it also answers cannot be read.
      const older = (await params.alsoAnswered?.().catch(() => [])) ?? [];
      await client.markRead(params.conversationId, [
        ...new Set([...older, ...params.readMessageIds]),
      ]);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      // NOTE: Best-effort, like `acknowledgeRead`.
      read().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          resolve,
          params.deps?.readBeforeReplyMs ?? READ_BEFORE_REPLY_MS,
        );
      }),
    ]);
    clearTimeout(timer);
  };

  // The gates before a post (the fences are the asks at the sends). `writeCalledOff` goes
  // first because `shouldPost` can advance the handled watermark, so a retired run would mark a burst
  // it never answered. Asked again after it: `shouldPost` is a Chatwoot round trip, and a /reset on
  // the entry conversation retires the widget's flush with nothing new on the widget's page. A burst
  // retired in that window is consumed unanswered, accepted over posting into a reset conversation.
  const postBlocked = async (
    // True when the caller asked `writeCalledOff` itself, with no I/O since.
    fenceJustAsked = false,
  ): Promise<
    "stale" | "agent-unavailable" | "superseded" | "answered-elsewhere" | null
  > => {
    if (!fenceJustAsked && (await writeCalledOff())) return standDown();
    if (params.shouldPost) {
      // The gate reports what it saw; this is the one place that maps it to an outcome.
      const verdict = await params.shouldPost();
      if (verdict === "newer-message") return "superseded";
      if (verdict === "answered-by-other") return "answered-elsewhere";
    }
    if (await writeCalledOff()) return standDown();
    return null;
  };

  // Per-turn mutable state shared with the native tools (deferred resolve intent).
  const turnState: TurnState = {
    resolveRequested: false,
    pendingAttachments: [],
    imagesInFlight: 0,
    documentsInFlight: 0,
    attachmentsSeq: 0,
  };
  // The reply's modality is planned once, before the model runs, and the model is told from
  // it. Delivery re-asks with the preference at the end of the turn and logs a `tts` line when the
  // two differ.
  const plannedAudio = plannedReplyIsAudio(loaded.ttsConfig, {
    userSentAudio: params.userSentAudio ?? false,
    contactVoiceReply: loaded.contactVoiceReply,
    channelType: loaded.channelType,
  });
  const replyChoice: ReplyChoice = { textChosen: false };
  // The modality right now, for each round's notice: the plan until `set_voice_preference` or
  // a text choice changes it, so the instruction never contradicts what the model was just told.
  let audioNow = plannedAudio;
  const handoffState: HandoffTurnState = {
    customerMessage: null,
    completed: false,
    declinedToSpeak: false,
  };
  handoffOf = handoffState;
  // The tool boundary's fence is the same `writeCalledOff` every send reads (the agent switch
  // and mode can change under any turn), plus whether the conversation is still the bot's against
  // its owner at turn start (./ownership-fence.ts says when it asks).
  const ownershipFence = withOwnershipFence(
    async () => !(await writeCalledOff()),
    {
      // NOTE: Unreadable is not ours: the fence then never asks, so a failing read lets tools run.
      ownedAtStart: await ownershipNow().catch(() => false),
      ownerChangedByThisTurn: () => ownerChangedByTurn(handoffState),
      // NOTE: The shared reader, which carries the closed gate's detail with its "no".
      ownsNow: () =>
        conversationOwnershipNow({
          tenantId,
          instanceId,
          conversationId,
          ourAgentBotId: ourBotsHere(),
          base,
        }),
      conversationId,
    },
  );
  const stillWantedFence = ownershipFence.ask;

  // Built by `setUpInvoke`, since building it asks every MCP server for its tools.
  const loadTools = () =>
    buildToolset(
      loaded,
      {
        tenantId,
        instanceId,
        base,
        client,
        conversationId,
        threadId,
        checkpointer: params.deps?.checkpointer,
        // NOTE: The slow-tool ack's send is a wait after the graph's ask at the tool boundary.
        stillWanted: stillWantedFence,
        ...(loaded.readReceiptMode === "on_typing"
          ? { beforeCustomerSend: readBeforeReply }
          : {}),
        messageId: params.messageId,
        imageDeps: params.deps?.imageDeps,
        documentsStorageDir: params.deps?.documentsStorageDir,
        turnState,
        handoffState,
        replyChoice,
        replyIsAudioWith: (voiceReply) => {
          audioNow = plannedReplyIsAudio(loaded.ttsConfig, {
            userSentAudio: params.userSentAudio ?? false,
            contactVoiceReply: voiceReply,
            channelType: loaded.channelType,
          });
          return audioNow && !replyChoice.textChosen;
        },
        // NOTE: The gate and the transfer are built below; a tool only runs inside the invoke, after
        // both exist. A `handoff` verdict takes the reply's own transfer, with the policy's line as the
        // handoff's closing line.
        screenCustomerText: async (text) => {
          const d = await runGuardrail("output", text);
          if (!guardrailTripped(d)) return "send";
          if (d.kind !== "handed-off") return "drop";
          const handed = await ownTransfer(
            handoffState,
            () =>
              handOverForGuardrail("output", {
                line: d.reply,
                byOperator: true,
                silent: d.reply === null,
              }),
            (r) => r === "handed",
          );
          // NOTE: A transfer that did not land is not a dropped line: the case must not open (nor
          // `resolveOrigin` close the origin) as if no person had been asked for.
          if (handed === "failed") return "failed";
          if (handed !== "handed") return "drop";
          return "handed";
        },
      },
      {
        buildNativeTools,
        mcp: params.deps?.mcp,
        flow,
        makeModel: params.deps?.makeModel,
        persistUsage: params.deps?.persistUsage,
        signal: params.signal,
      },
    );

  // Whether an unexplained silence was asked once more, for the warn that still fires when
  // the second answer said nothing too.
  let silenceRetried = false;
  let silenceRetryOutcome: SilenceRetryOutcome | null = null;
  // Whether the fallback model wrote this turn's reply, for the external check's request.
  let fallbackAnswered = false;
  // The model that answered once the fallback took the turn, for the stage's closing line.
  let answeredBy: { provider: string; model: string } | null = null;
  // What this turn survives, for the turn-errors message the closing block posts.
  const turnErrors = new TurnErrors();
  const telemetry = modelTelemetry(flow, loaded.mc.provider);
  // The turn's sensitive tool names, filled by `setUpInvoke` once it built the tools. Every reader
  // (the gates below, `turnValues`) asks from the input screening on, which runs after it.
  const sensitiveTools = new Set<string>();
  // The tools of the turn review's closed list that this toolset built from the source the list
  // means, filled once the tools are built (`turnRuleExcusers`).
  const turnRuleExcuserNames = new Set<string>();
  // The factual-grounding check, asked by the graph on the answer that would end the turn. A
  // `template` or `handoff` trip waits in `pending()` for the output gate below.
  const grounding = buildGroundingGate({
    cfg: loaded.guardrails,
    reviewer: loaded.groundingReviewer,
    reference: loaded.groundingReference,
    flow,
    logValues: loaded.logToolValues,
    sensitiveTools,
    sensitiveRead: () => turnValues.sensitive(),
    announce: async (r) => {
      turnErrors.guardrail(r);
      await chatwootNoteSink(client, conversationId)(r);
    },
    clock: { now: loaded.promptOpts.now, timezone: loaded.timezone },
    makeModel: params.deps?.makeModel,
    signal: params.signal,
    persistUsage: params.deps?.persistUsage,
    langfuseCfg: loaded.langfuseCfg,
  });
  // The turn review, asked by the graph on each write call before it runs and on the final answer.
  // A step still flagged past the attempts does not happen: its decision waits in `pending()` for
  // the output gate below, ahead of the factual-grounding one.
  // Its private notes, and the turn's error record of them, wait for the decision to pass the write
  // fence at delivery (`writeCalledOff`), so a turn that lost the conversation meanwhile, or whose
  // completed transfer came first, leaves neither: the verdict is in the flow log.
  const turnReviewNotes: GuardrailReport[] = [];
  const turnReview = buildTurnReviewGate({
    cfg: loaded.guardrails,
    reviewer: loaded.turnReviewer,
    systemPrompt: loaded.systemPrompt,
    flow,
    logValues: loaded.logToolValues,
    sensitiveTools,
    sensitiveRead: () => turnValues.sensitive(),
    announce: async (r) => {
      turnReviewNotes.push(r);
    },
    clock: { now: loaded.promptOpts.now, timezone: loaded.timezone },
    makeModel: params.deps?.makeModel,
    signal: params.signal,
    persistUsage: params.deps?.persistUsage,
    langfuseCfg: loaded.langfuseCfg,
    transferred: () => handoffState.completed,
    excusers: turnRuleExcuserNames,
  });
  // What the agent node decided to take out of the thread before a failure threw its update away.
  let unwrittenReplacements: UnwrittenReplacement[] = [];
  const loadGraph = (
    tools: StructuredToolInterface[],
    standingNotices: Awaited<ReturnType<typeof approvalNoticesForTurn>>,
  ) =>
    buildModelAndGraph(loaded, tools, {
      // A write after a completed transfer is still reviewed: the graph goes on, and the ownership
      // fence admits a call once this very turn handed the conversation over. Only the reply, which
      // nobody reads after a transfer, skips the review.
      reviewCall: turnReview?.reviewCall,
      reviewsCall: turnReview?.reviewsCall,
      reviewTurnReply: turnReview
        ? (turn, reply, opts) =>
            handoffState.completed
              ? Promise.resolve(null)
              : turnReview.reviewReply(turn, reply, opts)
        : undefined,
      turnReviewHalted: turnReview?.halted,
      // A completed transfer answers the turn (or silences it) and the model's text is dropped,
      // so nothing is reviewed after one: no bill, no rewrite, no note about a reply nobody reads.
      // Nor once the turn review decided the output: that decision wins at delivery.
      reviewReply: grounding
        ? (turn, reply) =>
            handoffState.completed || turnReview?.pending()
              ? Promise.resolve(null)
              : grounding.review(turn, reply)
        : undefined,
      revisionPlan: grounding?.revisionPlan,
      onReplyRevised: grounding?.revised,
      onUnwrittenReplacements: (r) => {
        unwrittenReplacements = r;
      },
      // The recovery's own condition below, minus the empty final answer the graph checks itself.
      recoversReply: () =>
        !handoffState.completed &&
        !turnDeliveredToCustomer(turnState, handoffState),
      standingNotices,
      // NOTE: Asked by the graph when the silence retry would run. A completed transfer or something
      // already delivered is not a silence: the same facts `silenceIsUnexplained` reads at the end.
      retrySilence: () =>
        loaded.retrySilence &&
        !handoffState.completed &&
        !turnDeliveredToCustomer(turnState, handoffState),
      // NOTE: Written after the invoke: a retry that called tools only declared silence once
      // `skip_reply` ran and left its mark.
      onSilenceRetry: ({ outcome }) => {
        silenceRetried = true;
        silenceRetryOutcome = outcome;
      },
      onJsonHeldBack: () => emitJsonHeldBack(flow),
      makeModel: params.deps?.makeModel,
      checkpointer: params.deps?.checkpointer,
      spokenNotice: () =>
        spokenNoticeFor(loaded.ttsConfig, audioNow && !replyChoice.textChosen),
      // NOTE: The one ask inside the invoke, at the tool boundary, so tools do not write onto a
      // conversation a /reset just cleared. Non-strict, like `writeCalledOff`: it guards a write to the
      // world, and an unreadable mark is not a withdrawal. See docs/graph.md, "The tool boundary,
      // when the turn was called off".
      stillWanted: stillWantedFence,
      ...telemetry,
      onHistoryRead: params.noteHistoryRead,
      onThreadRead: (thread) => turnValues.read(thread),
      // NOTE: To the graph's model call and tool boundary, never to `graph.invoke` (see
      // BuildAgentGraphParams.signal).
      signal: params.signal,
      onModelRetry: (info) => {
        telemetry.onModelRetry?.(info);
        turnErrors.modelRetried();
      },
      // NOTE: the shared telemetry, plus the turn's own record of which model answered.
      onModelFallback: (info) => {
        fallbackAnswered = true;
        answeredBy = { provider: info.provider, model: info.model };
        telemetry.onModelFallback?.(info);
        turnErrors.fallbackAnswered(info);
      },
    });
  const callbacksFor = (tools: StructuredToolInterface[]) =>
    buildCallbacks(loaded, {
      tenantId,
      threadId,
      base,
      persistUsage: params.deps?.persistUsage,
      // NOTE: Same id as the ExecutionLog turn, so the Langfuse trace correlates 1:1 with our Logs.
      turnId: flow.turnId,
      tools,
    });

  // The graph thread is per contact-inbox; the per-conversation `threadId` stays the
  // flow/debounce/watermark key.
  const graphThreadId = resolveGraphThreadId(
    tenantId,
    instanceId,
    conversationId,
    loaded.contactInboxId,
  );

  // One reader for the two surfaces that label a silence (the trail and the live bubble).
  // Only the silence tool's line and live step ask it, so `silenceAsked` records whether this turn
  // owes the closing fact below.
  let silenceAsked = false;
  const turnDelivered = () => {
    silenceAsked = true;
    return turnDeliveredToCustomer(turnState, handoffState);
  };
  // The live "agent is working" indicator; `finished` in the finally clears it on every exit.
  const status = new AgentStatusReporter({
    tenantId,
    conversationDbId: loaded.conversationDbId,
    turnDelivered,
  });
  // Whether text this turn wrote may be logged with its values (sensitive.ts, TurnValueLog). Its
  // called tools come from the flow logger once `setUpInvoke` built it.
  const turnValues = new TurnValueLog(loaded.logToolValues, sensitiveTools);
  bindSensitive(turnValues.sensitive);
  turnValues.calledBy(() => invokeSetup.toolLogger?.calledTools() ?? []);
  // Logs each tool call under this turn's flow group, once `setUpInvoke` built the tools.
  const invokeSetup: {
    toolLogger?: ToolFlowLogger;
    acknowledged?: Promise<void>;
    readOnlyTools: string[];
  } = { readOnlyTools: [] };
  // The tools and graph, built once and only by a turn the claim read ahead of the model let through:
  // building them asks every MCP server for its tools. See docs/graph.md, "The reply claim".
  let setUp: ReturnType<typeof buildInvoke> | null = null;
  const setUpInvoke = () => {
    setUp ??= buildInvoke();
    return setUp;
  };
  // True: the message is the new agent's to answer, or the team's.
  const settleCutTurn = async (
    acted: boolean,
    silenced: boolean,
    failed = false,
  ): Promise<boolean> => {
    cut.settled = true;
    const left = await cutTurn(params, { acted, silenced, failed });
    if (left === "opened")
      await client
        .sendPrivateNote(conversationId, CUT_TURN_NOTE)
        .catch((err: unknown) =>
          logger.warn(
            { err, conv: conversationId },
            "turn: could not leave the note of a turn cut after an action",
          ),
        );
    return left === "owed";
  };
  // Whether a turn that wrote outside leaves its message to the team: nothing answered the customer, and
  // nobody was given the conversation. A slow tool that told them to wait wrote outside, even a GET
  // (./tools/http.ts): the channel shows that as a reply, so nobody would look at the message again.
  const owedToTeam = (wrote: boolean): boolean =>
    wrote &&
    !handoffState.completed &&
    answerDeliveryOf({
      balloons: deliveredBalloons,
      attachment: sentAttachment,
      answeredOutsideTheReply: turnState.answeredOutsideTheReply,
      sendUnconfirmed,
    }) === null;
  // The message this turn chose not to answer, for whoever later asks whether its customer waits
  // (../modules/conversations/held-evidence.ts). Unwritten, the answer is yes, and the team gets it.
  const rememberSilence = async (): Promise<void> => {
    const claim = params.claimReply;
    const upTo =
      claim?.silenceUpTo === undefined ? claim?.toMessageId : claim.silenceUpTo;
    if (!claim || upTo == null) return;
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.update({
        where: { id: claim.conversationDbId },
        data: { settledMessageId: upTo },
      }),
    ).catch((err: unknown) =>
      logger.warn(
        { err, conv: conversationId },
        "turn: could not record the message the agent chose not to answer",
      ),
    );
  };
  const buildInvoke = async () => {
    const tools = await loadTools();
    for (const name of sensitiveToolNames(tools)) sensitiveTools.add(name);
    for (const name of turnRuleExcusers(tools)) turnRuleExcuserNames.add(name);
    // Read after the discovery, which can be slow, so a document a person sent meanwhile is not
    // announced as still waiting.
    const standingNotices = await approvalNoticesForTurn(
      tenantId,
      { conversationId: loaded.conversationDbId, threadId },
      base,
    );
    const graph = await loadGraph(tools, standingNotices);
    const toolLogger = new ToolFlowLogger(flow, {
      logValues: loaded.logToolValues,
      tools,
      onModelInput: (m) => turnValues.heard(m),
      turnDelivered,
      handedOff: () => handoffState.completed === true,
      ...(params.onToolStart ? { onToolStart: params.onToolStart } : {}),
    });
    invokeSetup.toolLogger = toolLogger;
    invokeSetup.readOnlyTools = tools.filter(isReadOnlyTool).map((t) => t.name);
    return { graph, callbacks: callbacksFor(tools), toolLogger };
  };

  // One guardrail gate, shared with the proactive path. A trip logs a `guardrail` line and
  // posts a private note, so a blocked or replaced reply is never invisible.
  const runGuardrail = buildGuardrailGate({
    cfg: loaded.guardrails,
    apiKey: loaded.guardrailsApiKey,
    credentialBaseUrl: loaded.guardrailsCredentialBaseUrl,
    announce: async (r) => {
      turnErrors.guardrail(r);
      await chatwootNoteSink(client, conversationId)(r);
    },
    flow,
    systemPrompt: loaded.systemPrompt,
    logValues: turnValues.logged,
    sensitiveRead: turnValues.sensitive,
    sensitiveTools,
    // NOTE: The raw inbound text, never a system marker the customer did not write.
    customerMessage: text,
    // NOTE: Read when the input screening runs, before this turn's invoke writes the burst into the
    // thread, so the window holds only what came before it.
    inputContext: async () =>
      (
        (
          await buildThreadStateGraph(
            params.deps?.checkpointer ?? (await getCheckpointer()),
          ).getState({ configurable: { thread_id: graphThreadId } })
        ).values as { messages?: BaseMessage[] } | undefined
      )?.messages ?? [],
    // The window is the open attendance's; the whole thread decides whether it is traced with content.
    contextScope: (thread) => openAttendance(thread, conversationId),
    makeModel: params.deps?.makeModel,
    // NOTE: The same usage sink as the turn's own callbacks.
    persistUsage: params.deps?.persistUsage,
    langfuseCfg: loaded.langfuseCfg,
  });
  // The operator's own endpoint, asked after the built-in output screening (./external.ts). Null
  // when guardrails are off or no endpoint is configured.
  const runExternalCheck = buildExternalCheck({
    cfg: loaded.guardrails,
    ctx: {
      tenantId,
      agentId: loaded.agentId,
      conversationId: loaded.conversationDbId,
      chatwootConversationId: conversationId,
      turnId: flow.turnId,
      customerMessage: text,
    },
    secret: loaded.guardrailsExternalSecret,
    secretMissing: loaded.guardrailsExternalSecretMissing,
    logValues: turnValues.logged,
    flow,
    announce: async (r) => {
      turnErrors.guardrail(r);
      await chatwootNoteSink(client, conversationId)(r);
    },
    deps: params.deps?.externalCheck,
  });
  // The transfer a guardrail `handoff` verdict asks for, gated after the judge's model call:
  // not called off, not superseded, still the bot's. Not the reply claim, which means "answered";
  // two racing transfers are harmless, and only the line takes the claim, where it is sent. The
  // resolve falls with the verdict, and a landed transfer is marked so the silence hand-over does
  // not write a second note.
  // `record`: the line the transfer leaves for the customer, when the caller has one.
  const handOverForGuardrail = async (
    direction: "input" | "output",
    record?: HandoffRecord,
  ): Promise<
    | "handed"
    | "failed"
    | "stale"
    | "agent-unavailable"
    | "superseded"
    | "answered-elsewhere"
    | "taken-over"
  > => {
    turnState.resolveRequested = false;
    const blocked = await postBlocked();
    if (blocked) return blocked;
    // NOTE: A failed read lets the transfer go ahead: the policy asked for a person.
    if (!(await ownershipNow().catch(() => true))) return "taken-over";
    // NOTE: Asked again after that read: no later check can undo the status change below.
    if (await writeCalledOff()) return standDown();
    // Under the turn's one reservation: a turn that already transferred sends nothing more, and
    // a transfer still in flight beside this one is not a transfer yet (`handoffLanded`).
    const handed = handoffLanded(
      await transferUnderClaim(handoffState, record, () =>
        applyGuardrailHandoff({
          client,
          conversationId,
          instanceId,
          handoff: loaded.handoffConfig,
          direction,
          flow,
          stillWanted: async () => !(await writeCalledOff()),
        }),
      ),
    );
    if (await writeCalledOff()) return standDown();
    return handed ? "handed" : "failed";
  };

  // Counted only on a real inbox conversation with a mirror row; the playground (id 0) and a turn
  // with no row have nothing to count against. `blocked` consumes the burst: the person who now owns
  // the conversation answers it, and the next message never reaches the agent while they do.
  const turnLimitGate = async (): Promise<RunAgentTurnOutcome | null> => {
    const limit = loaded.maxTurnsPerHour;
    const convDbId = loaded.conversationDbId;
    if (limit <= 0 || convDbId === null || flow.source !== "inbox") return null;
    const verdict = await turnLimitVerdict({
      tenantId,
      conversationDbId: convDbId,
      limit,
      base,
    });
    // NOTE: Already handed over by an earlier turn, and the mirror has not caught up: the person who
    // holds it gets the message, with no second transfer and no second note, whatever the count.
    if (verdict.handoverPending) return "taken-over-unread";
    if (!verdict.over) return null;
    const blocked = await postBlocked();
    if (blocked) return blocked;
    // NOTE: A failed read lets the transfer go ahead, as the guardrail's does. Before the invoke, so a
    // person who took it over meanwhile gets the message unread (docs/graph.md).
    if (!(await ownershipNow().catch(() => true))) return "taken-over-unread";
    if (await writeCalledOff()) return standDown();
    const handed = handoffLanded(
      await transferUnderClaim(handoffState, undefined, () =>
        applyTurnLimitHandoff({
          client,
          conversationId,
          instanceId,
          handoff: loaded.handoffConfig,
          flow,
          stillWanted: async () => !(await writeCalledOff()),
        }),
      ),
    );
    if (handed)
      await markTurnLimitTripped({
        tenantId,
        conversationDbId: convDbId,
        fromMark: verdict.ownershipMark,
        base,
      });
    // NOTE: Asked again at the note: a /reset during the transfer gave the conversation back to the
    // agent, and a note announcing the hand-over would then be false.
    if (await writeCalledOff()) return standDown();
    await client
      .sendPrivateNote(
        conversationId,
        turnLimitNoteText({
          count: verdict.count,
          limit,
          handedOff: handed,
          settingsUrl: turnLimitSettingsUrl(tenantId, loaded.agentId),
        }),
      )
      .catch((err) =>
        logger.warn(
          { err, conversationId: String(conversationId) },
          "turn limit: the private note was not posted",
        ),
      );
    emitFlowEvent(flow, {
      stage: "turn_limit",
      level: "error",
      status: "error",
      detail: {
        outcome: handed ? "handed_off" : "handoff_failed",
        limit,
        count: verdict.count,
      },
      errorMessage: turnLimitLogMessage(verdict.count, limit, handed),
    });
    logger.info(
      "turn: turn limit reached (conv=%s count=%d limit=%d handed=%s)",
      String(conversationId),
      verdict.count,
      limit,
      String(handed),
    );
    if (!handed) {
      turnLimitHandoffFailed = true;
      return "empty";
    }
    return "blocked";
  };

  // The `tts` line of a reply that leaves its planned modality. Written from `deliverText`,
  // which a turn reaches once (a transfer's closing line takes the reply's place).
  const noteSentAsText = (reason: "contact_preference" | "model_choice") =>
    emitFlowEvent(flow, {
      stage: "tts",
      level: "info",
      status: "skipped",
      detail: { sentAsText: reason },
    });
  // One piece of customer-facing text, as audio when the modality calls for it, otherwise as
  // typing-paced balloons. Returns the balloons that landed (1 for audio) and whether part is
  // missing, since `deliverReply` reports a partial send without throwing. A synthesis failure
  // falls back to text.
  const deliverText = async (
    text: string,
    voiceReply: boolean | null,
    // NOTE: False when the text is the operator's (a guardrail's template or hand-over message).
    modelText = true,
    claim: () => Promise<boolean> = claimBeforeSend,
    // The gate split balloons take after the first one's typing pause, in place of `claim`.
    claimAfterPause: () => Promise<boolean> = claim,
  ): Promise<ReplyDelivery | "stale" | "superseded"> => {
    const asked = shouldReplyWithAudio(
      loaded.ttsConfig.mode,
      params.userSentAudio ?? false,
      voiceReply,
    );
    // NOTE: The reply leaves its planned modality when the customer's preference changed during the
    // turn (it wins) or the model chose text.
    if (plannedAudio && !asked) noteSentAsText("contact_preference");
    const chosenText = asked && replyChoice.textChosen;
    if (chosenText) noteSentAsText("model_choice");
    const wantAudio = asked && !chosenText;
    // The quote `quote_message` recorded goes on the first message of the model's reply, voice
    // note included (the fork quotes an attachment as it quotes text). Never on the operator's words
    // standing in for the reply: those answer something else.
    const inReplyTo = modelText ? (turnState.quote?.messageId ?? null) : null;
    const nextReplyKey = (): string => {
      const key = newReplyKey(params.replyClaim ?? null);
      sentReply.keys.push(key);
      return key;
    };
    // A URL or an e-mail address is never said: it follows the voice note in writing, or the
    // whole reply goes as text when only its introduction would be said, or when it is built to be
    // read (too long, a list, a run of prices).
    const spoken = planAudioReply(text, loaded.ttsConfig);
    if (wantAudio) logTextInsteadOfAudio(flow, spoken);
    if (wantAudio && !spoken.textOnly) {
      try {
        // Its callbacks are built fresh (same usage/trace identity, different node and model),
        // giving a nested Langfuse generation instead of a second root update.
        const normalizeSpeech =
          params.deps?.normalizeSpeech ??
          buildSpeechNormalizer(loaded, {
            makeModel: params.deps?.makeModel,
            callbacks: {
              tenantId,
              threadId,
              base,
              persistUsage: params.deps?.persistUsage,
              turnId: flow.turnId,
            },
            flow,
          });
        const tts = await synthesizeReply({
          tenantId,
          cfg: loaded.ttsConfig,
          text: spoken.speech,
          channelType: loaded.channelType,
          base,
          deps: {
            fetchImpl: params.deps?.ttsFetch,
            normalizeSpeech,
            checkFetchImpl: params.deps?.ttsCheckFetch,
          },
          flow,
          check: params.deps?.ttsCheck,
          // NOTE: A regeneration after the audio check is one more billed synthesis and one more
          // wait, not worth paying for a reply this turn will not send.
          shouldStop: writeCalledOff,
        });
        // NOTE: Asked again after the normalizer's model call and the synthesis.
        if (await writeCalledOff()) return "stale";
        if (tts) {
          if (!(await claim())) return "superseded";
          // One reply: the voice note and the text that follows it share the key. A text sent in its place
          // has its own, or the resend of a refused voice note would not see that text.
          const replyKey = nextReplyKey();
          const audioSendId = replySendId(replyKey);
          if (spoken.written.length === 0) sentReply.parts.push([audioSendId]);
          const sent = await client.sendAudioMessage(
            conversationId,
            tts.audio,
            tts.fileName,
            tts.mime,
            {
              transcribedText: spoken.speech,
              // NOTE: What the channel gets as text if it refuses the audio: the speech has holes
              // where the items were, and the reply does not.
              ...(spoken.speech === text ? {} : { replyText: text }),
              // NOTE: The operator's words keep Chatwoot's Liquid in that text.
              ...(modelText ? {} : { byOperator: true }),
              ...(inReplyTo != null ? { inReplyTo } : {}),
              sendId: audioSendId,
            },
          );
          // Upstream Chatwoot drops `attachments_metadata` and `content` cannot carry a caption
          // on WhatsApp audio, so the words go to the same overlay the inbound STT pass writes: a
          // flush or recovery re-reading the page then sees the reply as words.
          const sentId =
            sent && typeof sent === "object" && "id" in sent
              ? Number((sent as { id?: unknown }).id)
              : Number.NaN;
          if (Number.isSafeInteger(sentId)) {
            stashMediaAnnotation(
              { tenantId, instanceId, messageId: sentId },
              { transcribedText: spoken.speech },
            );
          }
          logger.info(
            "chatwoot agent replied (audio): conv=%s thread=%s len=%d",
            String(conversationId),
            threadId,
            text.length,
          );
          // NOTE: The voice note landed (a rejected one falls back to text below), so a stand-down
          // from here still reports it delivered. `deliverReply` with split off never asks
          // `calledOff`, so the check is made here.
          if (spoken.written.length === 0 || (await writeCalledOff())) {
            return { delivered: 1, failed: false, unproven: false };
          }
          // One balloon, unsigned: it is the rest of the voice note, not a reply of its own.
          const items = await deliverReply(
            client,
            conversationId,
            spoken.written.join("\n"),
            { ...loaded.splitConfig, enabled: false },
            params.deps?.sleep,
            flow,
            writeCalledOff,
            Number.isSafeInteger(sentId) ? sentId : null,
            null,
            modelText,
            replyKey,
          );
          if (items.wholeWith) sentReply.parts.push(items.wholeWith);
          return { ...items, delivered: 1 + items.delivered };
        }
      } catch (e) {
        logger.warn(
          "tts failed (conv=%s), falling back to text: %s",
          String(conversationId),
          e instanceof Error ? e.message : String(e),
        );
      }
    }
    const sig = signatureFor(
      loaded.signatureConfig,
      loaded.promptVars,
      loaded.promptOpts,
    );
    const signed = sig
      ? {
          text: sig,
          position: loaded.signatureConfig.position,
          separator: loaded.signatureConfig.separator,
          frequency: loaded.signatureConfig.frequency,
        }
      : null;
    // A gate of its own is asked inside, after the first balloon's typing pause. The plain claim
    // stays here, before the indicator, so a turn that lost it shows the customer nothing.
    const gatedAfterPause =
      loaded.splitConfig.enabled && claimAfterPause !== claim;
    // A burst another turn already holds is stood down here, before the indicator, through the claim
    // itself, which loses without writing and reports the loss as it always has.
    const claimLostBeforePause =
      gatedAfterPause && ((await params.claimAlreadyLost?.()) ?? false);
    // NOTE: Asked again for the text path (reached directly or after a failed TTS attempt), after the
    // peek's read, so the ask is the last thing before the indicator.
    if (await writeCalledOff()) return "stale";
    if ((!gatedAfterPause || claimLostBeforePause) && !(await claim()))
      return "superseded";
    if (gatedAfterPause) await readBeforeReply();
    // NOTE: The receipt is a round trip between the ask above and the reply, so it is asked again.
    if (loaded.readReceiptMode === "on_typing" && (await writeCalledOff()))
      return "stale";
    const balloons = await deliverReply(
      client,
      conversationId,
      text,
      loaded.splitConfig,
      params.deps?.sleep,
      flow,
      writeCalledOff,
      // NOTE: Where the read-back stops when the first send fails: the message this turn answers.
      params.claimReply?.toMessageId ?? null,
      // NOTE: The operator's signature, attached inside `deliverReply` after the cut (both separators
      // are what the splitter cuts on). The reply and the handoff's closing line carry it; audio does
      // not. See docs/signature.md.
      signed,
      modelText,
      nextReplyKey(),
      gatedAfterPause ? claimAfterPause : null,
      inReplyTo,
    );
    if (balloons.heldBack) return "superseded";
    if (balloons.wholeWith) sentReply.parts.push(balloons.wholeWith);
    logger.info(
      "chatwoot agent replied: conv=%s thread=%s len=%d balloons=%d partial=%s",
      String(conversationId),
      threadId,
      text.length,
      balloons.delivered,
      String(balloons.failed),
    );
    return balloons;
  };

  // Balloons the reply was delivered as, surfaced on `finished` so the UI can hold a
  // "delivering" indicator. 1 for audio or a single send; null on no post.
  let deliveredBalloons: number | null = null;
  // Whether a file reached the customer; an attachment-only turn leaves the balloons null.
  let sentAttachment = false;
  // What went out for a call of this turn, kept on its result before the thread is released.
  const sentForCalls: SentForCall[] = [];
  // A send refused with nothing confirmed and its reconciliation read failed: it may have landed.
  let sendUnconfirmed = false;
  // What this turn handed to Chatwoot, by which a send in doubt is settled later.
  const sentReply: ReplyInDoubt = { keys: [], parts: [], partial: false };
  // The reply is text an earlier message of this turn carried; it rides on the closing line
  // only if it reached the customer.
  let replyRecovered = false;
  // The reply came from a message that also called a tool, whether or not that text went out: a
  // rewrite of the thread has to take it out of that message too.
  let draftWasRecovered = false;
  // The operator's or the screening's text that went out in the model's reply's place. Written into
  // the thread in the `finally`, after the claims a rewrite stands down on are released.
  let sentInDraftsPlace: string | null = null;
  let replacedProduced: BaseMessage[] | null = null;

  // The contact's voice preference now: `set_voice_preference` writes it during the invoke.
  // Best-effort, falling back to the snapshot, because the closing line must leave even when the
  // database will not answer.
  const currentVoiceReply = async (): Promise<boolean | null> => {
    if (loaded.contactDbId == null) return loaded.contactVoiceReply;
    try {
      const c = await runScopedOn(base, sysCtx(tenantId), (db) =>
        db.contact.findUnique({
          where: { id: loaded.contactDbId as bigint },
          select: { voiceReply: true },
        }),
      );
      return c?.voiceReply ?? null;
    } catch {
      return loaded.contactVoiceReply;
    }
  };

  // The sentence the transfer promised, delivered on the way out of the turn whatever that
  // way is: once the tool set `open`, every retry stops at its ownership gate. Two exclusive call
  // sites (the failure path rethrows); a third would own the at-most-once question.
  // `messages` are the turn's, for the external check's tool calls; empty when the graph threw.
  const deliverHandoffPromise = async (
    messages: BaseMessage[] = [],
  ): Promise<void> => {
    if (!handoffAnsweredTheTurn(handoffState)) return;
    const line = handoffState.customerMessage;
    if (
      closingLineHeldForJson(line, {
        byOperator: handoffState.lineByOperator === true,
        allowJsonReply: loaded.allowJsonReply,
        flow,
      })
    )
      return;
    try {
      let guarded = await runGuardrail("output", line);
      // NOTE: A trip here drops the queued images too, as the main gate below does: a verdict on
      // this turn's customer-facing text applies to every artefact.
      if (guardrailTripped(guarded)) turnState.pendingAttachments.length = 0;
      let screened = screenedText(guarded, line);
      if (screened === null) return;
      let byOperator = guardrailTripped(guarded)
        ? screenedByOperator(guarded)
        : handoffState.lineByOperator === true;
      // The closing line the model wrote is a reply too, so the operator's endpoint judges it. The
      // transfer already happened: a block only replaces or silences the line, it hands over nothing.
      if (runExternalCheck && !byOperator) {
        guarded = await runExternalCheck({
          text: screened,
          attachments: [],
          model: fallbackAnswered ? "fallback" : "primary",
          toolCalls: turnToolCalls(
            messages,
            loaded.guardrails.external.sendToolValues,
          ),
        });
        if (guardrailTripped(guarded)) {
          turnState.pendingAttachments.length = 0;
          byOperator = screenedByOperator(guarded);
        }
        screened = screenedText(guarded, screened);
        if (screened === null) return;
      }
      const delivered = await deliverText(
        screened,
        await currentVoiceReply(),
        !byOperator,
        claimTransferLine,
      );
      // NOTE: This line leaves before the later gates, so a called-off run stops here; the transfer
      // stays done. A partial send is not raised (the delivery is best-effort), and "superseded"
      // means another turn holds the claim, so nothing was sent.
      if (delivered === "stale" || delivered === "superseded") return;
      if (delivered.delivered === 0) {
        if (delivered.unproven) sendUnconfirmed = true;
        return;
      }
      deliveredBalloons = delivered.delivered;
      if (handoffState.callKey)
        sentForCalls.push({
          callKey: handoffState.callKey,
          text: screened,
          closing: true,
        });
    } catch (e) {
      // NOTE: Best-effort: the transfer succeeded, so an error would stamp lastError on a thread a
      // human already owns, and on the failure path would mask the error that ended the turn.
      logger.warn(
        "handoff closing line failed to deliver (conv=%s): %s",
        String(conversationId),
        e instanceof Error ? e.message : String(e),
      );
      emitFlowEvent(flow, {
        stage: "split",
        status: "error",
        level: "warn",
        detail: { outcome: "handoff_closing_line_undelivered" },
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }
  };

  status.started();
  // NOTE: In-flight, so a concurrent follow-up backs off; cleared in the finally (./inflight.ts).
  markTurnInFlight(threadId);
  // The durable claim against a concurrent append, taken inside the try below so the `finally`
  // releases it even when the checkpointer, divider or marker throws; a leaked claim backs off
  // every follow-up and compaction for the contact until restart.
  let graphOwner: ThreadOwner | null = null;
  let graphHold: TurnHold | null = null;
  // A flag, not a throw: the `ingest:` section has to finish before this function returns.
  let calledOff = false;
  // Set by the stand-down inside the `ingest:` section; like `calledOff`, nothing was written.
  let threadBusy = false;
  // The same shape, for a takeover during the wait; nothing was written.
  let takenOverUnread = false;
  // The same shape, for a burst another turn's reply claimed while this turn waited; nothing was written.
  let claimedElsewhere = false;
  // What a token-silenced turn produced, rolled back in the `finally` after the in-flight flag
  // the rollback refuses on is released.
  let silenceProduced: BaseMessage[] | null = null;
  // A guardrail hand-over that did not land: the turn ends through its ordinary refusal and
  // throws on the way out, after every release, since only a throw keeps the message owed.
  let handoffFailed: "input" | "output" | null = null;
  // The same for a tripped turn limit whose hand-over did not land: neither a reply nor a person
  // reached the customer, so the message stays owed.
  let turnLimitHandoffFailed = false;
  // The hand-back note was owed but an older invoke was reading the channel, so it rides in
  // this turn's own invoke input: the durable write waits, the correction does not.
  let handbackDeferred = false;
  // A turn that throws is retried or lost, and a lost one writes the failure note: neither says
  // anything here.
  let turnThrew = false;
  // Resolved in the `finally` once both claims are released, on every exit: the refused turn's
  // rollback takes its place in the `ingest:` queue inside the `try` and reads the thread only then.
  let releaseRollback: () => void = () => {};
  // The queued rollback, awaited before a throw at the end of the `finally` replaces the outcome.
  let queuedRollback: Promise<RunAgentTurnOutcome> | null = null;
  const claimsReleased = new Promise<void>((resolve) => {
    releaseRollback = resolve;
  });
  try {
    // NOTE: Attendance boundary. A new conversation on this thread is claimed inside the `ingest:`
    // section ingestion also takes: the divider is written as its own message and the marker
    // advances together, then the replaced attendance is armed for compaction. See docs/graph.md,
    // "Pieces" (the attendance boundary entry).
    if (loaded.contactInboxId != null) {
      const contactInboxId = loaded.contactInboxId;
      // Barrier: a queued ingestion job may still hold a message this thread lacks, so it is
      // drained before the section and the claim (the drain takes the same key). Its outcome is
      // discarded here and at the nudge, where a customer waits; compaction refuses to read on it.
      const checkpointerForDivider =
        params.deps?.checkpointer ?? (await getCheckpointer());
      const dividerGraph = buildThreadStateGraph(checkpointerForDivider);
      const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
      // One deadline across every attempt, armed before the first wait, so a turn that loses
      // the acquiring race does not get a fresh budget.
      let turnWaitUntil = params.waitForThreadTurn ? turnWaitDeadline() : null;
      // Serialized by the process-local queue, not a transaction-scoped advisory lock: the
      // section spans the checkpointer's separate pool, and a Prisma transaction held across it
      // drains the main pool. Reads and the write are short transactions of their own.
      let closedConversationId: number | null = null;
      // Whether the claim read ahead of the setup found the burst lost, so the setup is skipped.
      let lostBeforeSetUp = false;
      // Per-thread marker (AgentThread keyed by contact-inbox), so a multi-channel contact never gets
      // a divider from activity on another channel.
      const key = {
        tenantId_chatwootInstanceId_contactInboxId: {
          tenantId,
          chatwootInstanceId: instanceId,
          contactInboxId,
        },
      };
      const heldInThread = async (ids: readonly number[]) => {
        const [state, row] = await Promise.all([
          dividerGraph.getState({
            configurable: { thread_id: graphThreadId },
          }),
          runScopedOn(base, sysCtx(tenantId), (db) =>
            db.agentThread.findUnique({
              where: key,
              select: { recentSyncedMessageIds: true },
            }),
          ),
        ]);
        return threadHoldsWords(
          (state.values as { messages?: BaseMessage[] } | undefined)
            ?.messages ?? [],
          row?.recentSyncedMessageIds ?? [],
          ids,
        );
      };
      for (;;) {
        // NOTE: Waited out here, outside the `ingest:<thread>` queue: the previous turn's rollback
        // takes that key after releasing the thread, and waiting inside it would starve the rollback,
        // so this turn would load the undone answer or silence token as history.
        if (turnWaitUntil !== null)
          await waitForTurnToClear(owner, base, turnWaitUntil);
        // NOTE: A burst already claimed elsewhere skips the setup, which asks every MCP server for its
        // tools. The reads inside the section decide and report, the ownership check first, as when
        // no setup ran ahead of them.
        if (!setUp && !lostBeforeSetUp) {
          // A dispensed member whose words are still a queued ingestion reads as held once the queue
          // is drained, so the drain runs here only when the words are missing.
          const heldOnceDrained = async (ids: readonly number[]) => {
            if (await heldInThread(ids)) return true;
            await drainPendingIngest(tenantId, graphThreadId, base);
            return heldInThread(ids);
          };
          // NOTE: Only a skip: a read that fails leaves the verdict to the reads in the section.
          if (
            await params
              .claimLostBeforeInvoke?.(heldOnceDrained, { report: false })
              .catch(() => false)
          ) {
            lostBeforeSetUp = true;
          } else if (!loaded.modelCredentialUnavailable) {
            // The setup is not a wait for the thread, so it does not spend the wait's budget.
            const setUpStarted = Date.now();
            await setUpInvoke();
            if (turnWaitUntil !== null)
              turnWaitUntil += Date.now() - setUpStarted;
          }
        }
        // NOTE: After the wait and the setup: draining before either reads a thread already stale.
        await drainPendingIngest(tenantId, graphThreadId, base);
        const attempt = await withKeyedQueue(
          `ingest:${graphThreadId}`,
          async (): Promise<number | null | typeof WAIT_AGAIN> => {
            // NOTE: Asked here because everything below writes (the divider, the compaction arm, the
            // invoke's channel): a run whose job /reset retired must not recreate the cleared thread.
            // Inside the critical section; no transaction encloses it, so the ask opens its own scope.
            if (
              params.stillWanted &&
              !(await params.stillWanted({ strict: true }))
            ) {
              calledOff = true;
              return null;
            }
            // NOTE: Claimed for every turn inside the section a compaction rewrite also enters, so the
            // two exclude each other; taken in the row too, for other replicas, and it waits out an
            // append in flight (./thread-claim.ts). Released in the `finally` on every exit.
            graphHold = await markTurnOwning(owner, base);
            graphOwner = owner;
            // NOTE: The acquiring statement decides the wait: of two turns that both read "free",
            // exactly one gets `heldBefore` false, and the other gives its hold back (kept, it would
            // stop the winner's release reaching zero) and waits again. Past the deadline it proceeds
            // beside whoever is there (./thread-claim.ts).
            if (
              turnWaitUntil !== null &&
              graphHold.heldBefore &&
              Date.now() < turnWaitUntil
            ) {
              const giveBack = graphHold;
              graphHold = null;
              graphOwner = null;
              await clearTurnOwning(owner, base, giveBack);
              return WAIT_AGAIN;
            }
            // NOTE: Only the acquiring UPDATE sees a simultaneous start. Nothing is written yet and
            // the `finally` releases the claim, so standing down costs a reschedule.
            if (params.standDownIfThreadHeld && graphHold.heldBefore) {
              threadBusy = true;
              return null;
            }
            // NOTE: Asked again because the claim can wait on an append's lease and on the row lock
            // /reset takes, which releases straight into this waiter: without this the turn would
            // rewrite the divider and marker over the clear. `graphOwner` is set, so the `finally`
            // releases the claim.
            if (
              params.stillWanted &&
              !(await params.stillWanted({ strict: true }))
            ) {
              calledOff = true;
              return null;
            }
            let lastHandover: bigint | null | undefined;
            // NOTE: Who owns the conversation, after a wait that can last the whole ceiling: the model
            // and its tools run below, and the post-generation recheck cannot undo their side effects.
            // Only where a wait can happen (`turnWaitUntil`, not a count of waits, since
            // `markTurnOwning` blocks uncounted), and fail-open, unlike `botOwnsItNow`, since a flaky
            // read must not drop the reply. See docs/graph.md, "Ownership after the thread wait".
            if (
              (turnWaitUntil !== null || params.waitedBeforeInvoke === true) &&
              params.recheckOwnershipAfterWait !== false
            ) {
              const posse = await (
                params.deps?.ownershipRead ?? conversationOwnershipNow
              )({
                tenantId,
                instanceId,
                conversationId,
                ourAgentBotId: ourBotsHere(),
                base,
              }).catch((err: unknown) => {
                logger.warn(
                  { err, conv: conversationId },
                  "turn: ownership after the wait could not be read; carrying on rather than standing the turn down",
                );
                return { ours: true as const, handoverId: undefined };
              });
              if (!posse.ours) {
                // NOTE: The same `handoff` line every closed ownership gate writes, from the detail
                // that came with the read. Null `closed` (another AgentBot, no bot id on this route)
                // declares no outcome, and `gate-close.test.ts` forbids inventing one.
                if (posse.closed !== null) {
                  emitFlowEvent(flow, {
                    stage: "handoff",
                    status: "ok",
                    detail: posse.closed,
                  });
                }
                takenOverUnread = true;
                return null;
              }
              lastHandover = posse.handoverId;
            }
            // NOTE: Handed over by the turn it waited for, the message is the new agent's to answer, with
            // its words or, a voice note, without them. Fail-open, as above.
            if (
              (turnWaitUntil !== null || params.waitedBeforeInvoke === true) &&
              (await wentToAnother(
                params,
                passedOnToAnother,
                lastHandover,
              ).catch((err: unknown) => {
                logger.warn(
                  { err, conv: conversationId },
                  "turn: whether the conversation was handed over during the wait could not be read; carrying on",
                );
                return false;
              }))
            ) {
              takenOverUnread = true;
              return null;
            }
            // NOTE: After the wait and the setup, where the turn this one waited for has claimed by now,
            // and before the attendance writes below: a duplicate of a message another conversation's
            // turn answered must not move this thread back to that conversation. Also before the turn
            // limit, the input guardrail and the invoke, which can all act or call a model.
            if (await params.claimLostBeforeInvoke?.(heldInThread)) {
              claimedElsewhere = true;
              return null;
            }
            // Read after the claim: `markTurnOwning` can wait out an append that writes these
            // markers, and a stale row written back walks `lastSyncedMessageId` backwards. Whether
            // another invoke is reading comes from the claim (./thread-claim.ts).
            const existing = await runScopedOn(base, sysCtx(tenantId), (db) =>
              db.agentThread.findUnique({
                where: key,
                select: {
                  lastConversationId: true,
                  lastSyncedMessageId: true,
                },
              }),
            );
            const anotherInvokeIsReading = graphHold.heldBefore;
            const prev = existing?.lastConversationId ?? null;
            const alreadyStarted = needsAttendanceStartProbe(
              prev,
              conversationId,
              anotherInvokeIsReading,
            )
              ? attendanceHasStarted(
                  (
                    (
                      await dividerGraph.getState({
                        configurable: { thread_id: graphThreadId },
                      })
                    ).values as { messages?: BaseMessage[] } | undefined
                  )?.messages ?? [],
                  conversationId,
                )
              : false;
            const claim = claimAttendanceBoundary({
              previousConversationId: prev,
              conversationId,
              anotherInvokeIsReading,
              attendanceAlreadyStarted: alreadyStarted,
            });
            if (claim.writeDivider) {
              await dividerGraph.updateState(
                { configurable: { thread_id: graphThreadId } },
                { messages: [conversationDividerMessage(conversationId)] },
                THREAD_STATE_NODE,
              );
            }
            // The hand-back note, owed when the bot has the conversation back while the thread
            // reads as a person's. Written here: it lands before the customer's message, inside the
            // section guarding the divider. Derived from the channel (./handback.ts), never a column.
            const channelNow = (
              (
                await dividerGraph.getState({
                  configurable: { thread_id: graphThreadId },
                })
              ).values as { messages?: BaseMessage[] } | undefined
            )?.messages;
            // NOTE: Deferred while another invoke reads, like the divider (it would save over the
            // note); nothing is lost, since the next turn derives the same answer.
            if (
              owesHandbackNote(channelNow ?? []) &&
              // NOTE: Asked again as late as possible: the claim counts rather than excludes, and a
              // second copy of the note is an announcement the model would repeat.
              (anotherInvokeIsReading ||
                owesHandbackNote(
                  (
                    (
                      await dividerGraph.getState({
                        configurable: { thread_id: graphThreadId },
                      })
                    ).values as { messages?: BaseMessage[] } | undefined
                  )?.messages ?? [],
                )) &&
              // NOTE: Asked last, after every checkpointer read: the note says the human attendance
              // ended, and a stale answer would leave a false history no later gate can take back.
              (await botOwnsItNow())
            ) {
              if (anotherInvokeIsReading) {
                handbackDeferred = true;
              } else {
                await dividerGraph.updateState(
                  { configurable: { thread_id: graphThreadId } },
                  { messages: [humanHandbackMessage(conversationId)] },
                  THREAD_STATE_NODE,
                );
              }
            }
            // The turn records the inbound id it handled, on every handled turn (only
            // `lastConversationId` is conditional): ingestion compares an out-of-order message with it
            // (`movesAttendanceFrontier`) for both the boundary and the attendance stamp. The scalar
            // only: `recentSyncedMessageIds` lists what ingestion folded in, and a turn's message is
            // never ingested. See docs/graph.md, "The inbound frontier".
            const inboundId = params.messageId;
            const markedId =
              inboundId === undefined
                ? null
                : Math.max(existing?.lastSyncedMessageId ?? 0, inboundId);
            if (claim.advanceMarker || markedId !== null) {
              await runScopedOn(base, sysCtx(tenantId), (db) =>
                db.agentThread.upsert({
                  where: key,
                  create: {
                    tenantId,
                    chatwootInstanceId: instanceId,
                    contactInboxId,
                    threadId: graphThreadId,
                    lastConversationId: conversationId,
                    ...(markedId === null
                      ? {}
                      : { lastSyncedMessageId: markedId }),
                  },
                  update: {
                    ...(claim.advanceMarker
                      ? { lastConversationId: conversationId }
                      : {}),
                    ...(markedId === null
                      ? {}
                      : { lastSyncedMessageId: markedId }),
                  },
                }),
              );
            }
            return claim.closedConversationId;
          },
        );
        if (attempt !== WAIT_AGAIN) {
          closedConversationId = attempt;
          break;
        }
      }
      // NOTE: Read after the `ingest:` section finished; on these exits it wrote nothing.
      if (threadBusy) {
        logger.info(
          "turn: thread %s was already held by another invoke when this turn claimed it (conv=%s), standing down without writing",
          graphThreadId,
          String(conversationId),
        );
        return "thread-busy";
      }
      if (calledOff) {
        logger.info(
          "turn: the run was retired while it worked (conv=%s), standing down",
          String(conversationId),
        );
        return "stale";
      }
      if (claimedElsewhere) return "superseded";
      if (takenOverUnread) {
        logger.info(
          "turn: a person took conversation %s over while this turn waited for the thread, standing down before the invoke; the message is still owed",
          String(conversationId),
        );
        return "taken-over-unread";
      }
      if (closedConversationId !== null) {
        // NOTE: Outside the section: this opens its own transaction.
        await armCompaction({
          tenantId,
          instanceId,
          contactInboxId,
          conversationId: closedConversationId,
          agentId: loaded.agentId,
          reason: "new_attendance",
          enabled: loaded.memoryCompaction,
          base,
        });
      }
    } else {
      // The conversation-keyed fallback thread has no barrier, claim or divider, but a handoff
      // is written by the turn's own invoke on any thread, so the hand-back note applies here too.
      // Best-effort: with no claim the note can be erased, and the next turn derives it again.
      const fallbackGraph = buildThreadStateGraph(
        params.deps?.checkpointer ?? (await getCheckpointer()),
      );
      const readChannel = async () =>
        (
          (
            await fallbackGraph.getState({
              configurable: { thread_id: graphThreadId },
            })
          ).values as { messages?: BaseMessage[] } | undefined
        )?.messages;
      // The withdrawal and, after a wait, the ownership, read quietly: the flow line of a takeover is
      // written only when the takeover is the verdict.
      const standDownReads = async () => {
        const withdrawn =
          params.stillWanted !== null &&
          !(await params.stillWanted({ strict: false }));
        if (
          withdrawn ||
          params.waitedBeforeInvoke !== true ||
          params.recheckOwnershipAfterWait === false
        ) {
          return { withdrawn, closed: null, takenOver: false };
        }
        const posse = await (
          params.deps?.ownershipRead ?? conversationOwnershipNow
        )({
          tenantId,
          instanceId,
          conversationId,
          ourAgentBotId: ourBotsHere(),
          base,
        }).catch((err: unknown) => {
          logger.warn(
            { err, conv: conversationId },
            "turn: ownership after the wait could not be read; carrying on rather than standing the turn down",
          );
          return { ours: true as const };
        });
        return posse.ours
          ? { withdrawn, closed: null, takenOver: false }
          : { withdrawn, closed: posse.closed, takenOver: true };
      };
      // What `fallbackStandDown` decided, applied: logged, and a takeover's flow line written.
      const applied = (
        reads: {
          withdrawn: boolean;
          takenOver: boolean;
          closed: GateCloseDetail | null;
        },
        claimLost: boolean,
      ) => {
        const verdict = fallbackStandDown({
          withdrawn: reads.withdrawn,
          takenOver: reads.takenOver,
          claimLost,
        });
        if (verdict === "stale") {
          logger.info(
            "turn: the run was retired before the invoke (conv=%s), standing down",
            String(conversationId),
          );
        } else if (verdict === "taken-over-unread") {
          if (reads.closed !== null) {
            emitFlowEvent(flow, {
              stage: "handoff",
              status: "ok",
              detail: reads.closed,
            });
          }
          logger.info(
            "turn: a person took conversation %s over while this turn waited, standing down before the invoke; the message is still owed",
            String(conversationId),
          );
        }
        return verdict;
      };
      // The same claim read as inside the section above, before the setup and again after it,
      // before the hand-back note. Nothing waits on this thread, so it catches only a reply that
      // already claimed, including one that claimed while the setup ran. It comes after the withdrawal
      // and the ownership at both points: before the setup, which asks every MCP server for its tools,
      // and after it, ahead of the hand-back note, the read receipt and the owed summaries.
      const early = applied(
        await standDownReads(),
        (await params.claimLostBeforeInvoke?.(async (ids) =>
          threadHoldsWords((await readChannel()) ?? [], [], ids),
        )) ?? false,
      );
      if (early !== "go-on") return early;
      if (!loaded.modelCredentialUnavailable) await setUpInvoke();
      const afterSetUp = await standDownReads();
      const channelNow = await readChannel();
      const late = applied(
        afterSetUp,
        (await params.claimLostBeforeInvoke?.(async (ids) =>
          threadHoldsWords(channelNow ?? [], [], ids),
        )) ?? false,
      );
      if (late !== "go-on") return late;
      if (owesHandbackNote(channelNow ?? []) && (await botOwnsItNow())) {
        await fallbackGraph.updateState(
          { configurable: { thread_id: graphThreadId } },
          { messages: [humanHandbackMessage(conversationId)] },
          THREAD_STATE_NODE,
        );
      }
    }

    // Past every stand-down, so a message somebody else answers calls nobody, and ahead of the tools and
    // the model, which cannot be built.
    if (loaded.modelCredentialUnavailable) {
      // Switched off or set to monitor during the wait, it owes nobody an answer.
      if (await writeCalledOff()) return standDown();
      throw new ModelCredentialUnavailableError();
    }
    const { graph, callbacks, toolLogger } = await setUpInvoke();

    // The per-conversation turn limit, before any model call: past it the other side is most likely
    // automated, so the turn hands the conversation to a person instead of answering. See
    // docs/graph.md, "Turn limit".
    const turnLimit = await turnLimitGate();
    if (turnLimit) return turnLimit;

    // NOTE: Past every stand-down ahead of the model, so a turn that stood down neither arms a billed
    // summary nor sends a receipt for messages it leaves to another turn. Not awaited here: a round
    // trip between the last claim read and the model widens the window a duplicate runs its tools in.
    // The `finally` awaits it.
    invokeSetup.acknowledged = Promise.all([
      ...owedSummaries.map((arm) => arm()),
      acknowledgeRead(),
    ]).then(
      () => {},
      (err: unknown) => {
        logger.warn(
          { err, conv: conversationId },
          "turn: the read receipt or an owed summary failed",
        );
      },
    );

    // Input guardrail, before the agent runs. A trip sends the template or a safe reply, or
    // stays silent; anything short of a trip proceeds, including a screening that could not run.
    const inGuard = await runGuardrail("input", text);
    if (inGuard.kind !== "not-run") reachedModel = true;
    // NOTE: Asked after the screening's model call, since its silent branch returns "blocked", which
    // consumes the burst.
    if (await writeCalledOff()) return standDown();
    if (guardrailTripped(inGuard)) {
      const inReply = screenedText(inGuard, text);
      // NOTE: A hand-over passes the same gates a post does; the transfer comes first and the
      // sentence after it, as `handoff_to_human` does.
      if (inGuard.kind === "handed-off") {
        const handed = await handOverForGuardrail("input");
        if (handed !== "handed" && handed !== "failed") return handed;
        // NOTE: The line promises a person, so it goes out only when the transfer landed. A failed
        // one throws on the way out: every outcome word settles the message.
        if (handed === "failed") {
          handoffFailed = "input";
          return "empty";
        }
        if (inReply === null) return "blocked";
        if (!(await claimTransferLine())) return "superseded";
        await client.sendMessage(conversationId, inReply, {
          sendId: replySendId(newReplyKey(params.replyClaim ?? null)),
        });
        deliveredBalloons = 1;
        return "posted";
      }
      if (inReply !== null) {
        // The guardrail reply passes the same gates as any post; the claim goes last, one
        // statement before the send.
        const blocked = await postBlocked();
        if (blocked) return blocked;
        if (!(await claimBeforeSend())) return "superseded";
        await client.sendMessage(conversationId, inReply, {
          sendId: replySendId(newReplyKey(params.replyClaim ?? null)),
        });
        deliveredBalloons = 1;
        return "posted";
      }
      return "blocked";
    }

    // NOTE: This ask guards the invoke, which persists the channel; the one inside the section
    // guards the divider and claim, and does not run at all without a contact-inbox.
    if (params.stillWanted && !(await params.stillWanted({ strict: false }))) {
      logger.info(
        "turn: the run was retired before the invoke (conv=%s), standing down",
        String(conversationId),
      );
      return "stale";
    }

    // NOTE: The same ownership gate for a conversation-keyed thread that waited before the invoke,
    // where the gate inside the section never runs. Fail-open for the same reason, and the same
    // `taken-over-unread`: nothing was written, so the message is still owed.
    if (
      loaded.contactInboxId == null &&
      params.waitedBeforeInvoke === true &&
      params.recheckOwnershipAfterWait !== false
    ) {
      const posse = await (
        params.deps?.ownershipRead ?? conversationOwnershipNow
      )({
        tenantId,
        instanceId,
        conversationId,
        ourAgentBotId: ourBotsHere(),
        base,
      }).catch((err: unknown) => {
        logger.warn(
          { err, conv: conversationId },
          "turn: ownership after the wait could not be read; carrying on rather than standing the turn down",
        );
        return { ours: true as const };
      });
      if (!posse.ours) {
        if (posse.closed !== null) {
          emitFlowEvent(flow, {
            stage: "handoff",
            status: "ok",
            detail: posse.closed,
          });
        }
        logger.info(
          "turn: a person took conversation %s over while this turn read the attachments, standing down before the invoke; the message is still owed",
          String(conversationId),
        );
        return "taken-over-unread";
      }
    }

    // Re-derived right before the invoke: the invoke this deferred to may have appended the
    // note itself. This narrows the window without closing it; the leftover case is two identical
    // system notes that nothing consumes.
    const inputKey =
      params.messageId === undefined ? null : `turn:${params.messageId}`;
    const before =
      handbackDeferred || inputKey !== null
        ? ((
            (
              await buildThreadStateGraph(
                params.deps?.checkpointer ?? (await getCheckpointer()),
              ).getState({ configurable: { thread_id: graphThreadId } })
            ).values as { messages?: BaseMessage[] } | undefined
          )?.messages ?? [])
        : [];
    const carriedHandback = handbackDeferred && owesHandbackNote(before);
    // The thread as it stood, for what this turn's own text may log, when the line above read it. What
    // each model call is actually handed is heard as it starts (the flow logger's `onModelInput`).
    if (handbackDeferred || inputKey !== null) turnValues.read(before);
    // This invoke's own message, named, so the error path can ask whether these words reached the
    // channel: a count cannot, since another turn on the shared thread can grow it. A retry of the
    // same message reuses the id, so the reducer replaces the copy a failed attempt left.
    const inputMessageId = turnInputId(
      inputKey,
      before,
      (m) => m.getType() === "human" && !isSystemMarker(m),
    );
    // Reported the moment the message is in the thread, and awaited, so a later throw cannot
    // lose it (the rule `settleDelivery` follows in ../modules/chatwoot/webhook.ts).
    let reportedFoldedIn = false;
    const reportFoldedIn = async (): Promise<void> => {
      if (reportedFoldedIn) return;
      reportedFoldedIn = true;
      try {
        await params.onFoldedIn?.();
      } catch (e) {
        // NOTE: Best-effort: a failed report leaves the null the reader falls back on.
        logger.warn(
          { err: e, conversationId: String(conversationId) },
          "turn: could not report that the message was folded in",
        );
      }
    };
    reachedModel = true;
    const result = await withFlowStage(
      flow,
      "generate",
      {
        provider: loaded.mc.provider,
        model: loaded.mc.model,
        // A model call that read a sensitive tool's result can fail quoting it back.
        errorTextAllowed: () => !turnValues.sensitive(),
        // NOTE: The resolved prompt of this turn is audited, since it is where the contact's data
        // entered (./prompt-audit.ts).
        detail: { systemPrompt: loaded.systemPromptAudit },
        // NOTE: Whole, beside the cut copy above, when the agent keeps full turn detail.
        full: { kind: "system_prompt", text: loaded.systemPromptAudit },
        labelsOf: () => answeredBy,
        ...(params.afterThrow
          ? {
              failureOf: (err: unknown) => ({
                level: "info" as const,
                detail: {
                  willRetry:
                    params.afterThrow === "retry" &&
                    !failsUntilAccountFixed(err),
                },
              }),
            }
          : {}),
      },
      () =>
        graph.invoke(
          {
            messages: [
              // NOTE: The deferred hand-back note, before the customer's message, as the model reads
              // it. If this write does not survive, the next turn derives it again.
              ...(carriedHandback
                ? [humanHandbackMessage(conversationId)]
                : []),
              // NOTE: The conversation stamp is what the compaction cut reads. The sent-at stamp is
              // the instant `{{idade_ultima_mensagem}}` reads (a burst's newest member); unknown
              // stays unstamped, never the turn's clock.
              new HumanMessage({
                id: inputMessageId,
                content: text,
                additional_kwargs: {
                  ...conversationStamp(conversationId),
                  ...messageIdsStamp(params.inputMessageIds),
                  ...pendingPartsStamp(params.inputPendingParts ?? {}),
                  ...sentAtStamp(loaded.promptOpts.messageAt),
                  ...burstStartStamp(loaded.burstStartedAt),
                  ...sourceStamp(
                    params.messageId === undefined
                      ? null
                      : `message:${params.messageId}`,
                  ),
                },
              }),
            ],
          },
          {
            // NOTE: LangGraph counts super-steps and its default 25 runs out near twelve tool rounds,
            // below the budget an operator may set (1-50).
            recursionLimit: recursionLimitFor(loaded.maxToolCalls),
            configurable: { thread_id: graphThreadId },
            callbacks: [...callbacks, status, toolLogger],
          },
        ),
    ).catch(async (e) => {
      toolLogger.settle();
      // NOTE: LangGraph checkpoints as it goes, so a graph that threw may still have written the
      // customer's message; asked of the channel by this invoke's id. A failed read leaves coverage
      // unstated, the safe side (a duplicate line over lost words). A throw still delivers the
      // closing line a handoff already promised.
      try {
        const after = (
          (
            await buildThreadStateGraph(
              params.deps?.checkpointer ?? (await getCheckpointer()),
            ).getState({ configurable: { thread_id: graphThreadId } })
          ).values as { messages?: BaseMessage[] } | undefined
        )?.messages;
        if (after?.some((m) => m.id === inputMessageId)) await reportFoldedIn();
      } catch (readErr) {
        logger.warn(
          { err: readErr, conversationId: String(conversationId) },
          "turn: could not read the channel after a failed invoke; leaving coverage unstated",
        );
      }
      await deliverHandoffPromise();
      throw e;
    });
    // What this turn's agent wrote and did, for every reader below that sends or decides something of
    // it. The rollbacks read `result.messages`, the thread itself.
    const ownMessages = ownTurnView(
      result.messages as BaseMessage[],
      loaded.agentId,
    );
    // NOTE: The model is done calling tools, so a tool that failed on every call is now the turn's
    // outcome and gets its one `warn`.
    toolLogger.settle();
    // NOTE: The customer's message is in the thread from here on, whatever outcome word follows:
    // every refusal below rolls back what the model produced, never what the customer said.
    await reportFoldedIn();
    // NOTE: The silence retry's outcome, settled against what ran: a batch is `skip_reply` only if
    // it ran and left its mark (`silenceWasChosen`), so one a precondition refused is `tools`.
    if (silenceRetryOutcome) {
      const outcome =
        silenceRetryOutcome === "skip_reply" || silenceRetryOutcome === "tools"
          ? silenceWasChosen(ownMessages)
            ? "skip_reply"
            : "tools"
          : silenceRetryOutcome;
      emitFlowEvent(flow, {
        stage: "generate",
        status: "ok",
        detail: { silenceRetry: outcome },
      });
    }
    const thinkingDropped = thinkingDroppedThisTurn(ownMessages);
    if (thinkingDropped > 0)
      emitFlowEvent(flow, {
        stage: "generate",
        status: "ok",
        detail: { thinkingDropped },
      });
    turnValues.read(result.messages);
    const hiddenNotes = hiddenNotesThisTurn(ownMessages);
    if (hiddenNotes.length > 0)
      emitFlowEvent(flow, {
        stage: "generate",
        status: "ok",
        // A note beside a sensitive call can repeat its arguments, or quote its result.
        detail: hiddenNotesDetail(hiddenNotes, turnValues.logged()),
      });
    const inertTools = inertToolsFor(loaded);
    // Whether a refusal leaves the next turn a note about acts the customer was not told of. A
    // completed transfer spoke to the customer itself and leaves the conversation with a person.
    const owesUndeliveredNote = (outcome: RunAgentTurnOutcome) =>
      outcome === "superseded" && !handoffState.completed;
    const rollBack = async (outcome: RunAgentTurnOutcome) =>
      rollBackRefusedTurn(outcome, {
        checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
        graphThreadId,
        produced: result.messages,
        kind: "reactive",
        inertTools,
        draftBeside: draftWasRecovered ? recoveredDraftOf(ownMessages) : null,
        after: claimsReleased,
        reservation: params.reservation,
        // NOTE: Run once the claims are released, when a turn on another replica may start, so it
        // takes the durable write claim like the other rewrites after them.
        owner: graphOwner,
        base,
        // NOTE: `superseded` only, because only there does a turn come next that must tell the
        // customer. A takeover hands the conversation to a person who sees the act in
        // Chatwoot, and `stale` was called off by the operator.
        ...(owesUndeliveredNote(outcome)
          ? {
              undeliveredNote: (id: string) =>
                undeliveredReplyNote(conversationId, id),
            }
          : {}),
        logPrefix: "turn",
        conversationId,
      });
    // The post-generation stretch. The invoke already checkpointed the answer, so each end says
    // whether it reached the customer: `refused` is rolled back by the single caller below, and
    // `settled` does not compile on a word that can only be a refusal (`TurnRefusalOnly`).
    const afterGeneration = async (): Promise<Settled<RunAgentTurnOutcome>> => {
      // NOTE: A tool-boundary refusal ends on an empty assistant message like an empty turn, so it is
      // read off the result (a fence may change its mind), before `drafted` treats emptiness as a
      // result. An owner change mid-turn gets the post-generation recheck's outcome and line.
      if (turnWasCalledOff(result.messages)) {
        const lost = ownershipFence.lost();
        if (lost) {
          // NOTE: The detail of the read that refused, not of a second one.
          if (lost.closed !== null) {
            emitFlowEvent(flow, {
              stage: "handoff",
              status: "ok",
              detail: lost.closed,
            });
          }
          return refused("taken-over");
        }
        return refused(standDown());
      }

      // The follow-up's silence token can reach this shared thread and be reproduced here. A reply
      // that reduces to it is silence; see docs/graph.md, "Saying nothing". Before the output guardrail,
      // so the judge never screens a marker as the agent's text.
      const drafted = customerFacingReply(lastAssistantText(result.messages));
      let reply = drafted.text;
      // NOTE: A token silence is logged, as `skip_reply` records itself, so it is not mistaken for the
      // agent ignoring a waiting customer.
      if (drafted.bySentinel) {
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          detail: { silenceTokenSuppressed: true },
        });
        // NOTE: The token is rolled back out of the checkpoint, or the next turn imitates it. Armed
        // here and run in the `finally`: the rollback refuses while `isTurnInFlight` holds, which is
        // this very turn, so inline it would always keep.
        silenceProduced = result.messages as BaseMessage[];
      }
      // NOTE: A real answer carrying the token goes out unedited (editing it is data loss), so the
      // operator is told here.
      if (drafted.carriesToken) {
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          detail: { silenceTokenInReply: true },
        });
      }

      // NOTE: The deferred resolve falls with the transfer, even when its closing line never reached
      // the customer: the human queue's conversation is not ours to close.
      if (handoffState.completed) turnState.resolveRequested = false;
      // A closing line held back for JSON leaves the turn with nothing said, the way a declared
      // silence does: cleared before the outcome is read, so the message is settled as answered with
      // nothing rather than counted as posted under a claim that was never taken.
      const lineHeld =
        handoffAnsweredTheTurn(handoffState) &&
        closingLineHeldForJson(handoffState.customerMessage, {
          byOperator: handoffState.lineByOperator === true,
          allowJsonReply: loaded.allowJsonReply,
          flow,
        });
      if (lineHeld) handoffState.customerMessage = "";
      const handedOff = handoffAnsweredTheTurn(handoffState);
      // NOTE: The model's final text after a handoff duplicates the closing line, and the mirror may
      // still read bot-owned. Blanked, not returned, so queued images still pass every gate below.
      if (handedOff) reply = "";
      // NOTE: The transfer declared that this case gets no reply, so the model's next line is dropped
      // too. The proactive path needs nothing: its ownership probe already reads `open`. A closing
      // line held back for JSON leaves the same silence, and takes the same cleanup.
      else if (lineHeld || handoffDeclaredSilence(handoffState)) {
        // NOTE: The queue goes too: "no reply" includes attachments, and a caption tripping the output
        // guardrail would put a replacement back on the wire. The words leave the thread through the
        // deferred rollback the token uses; the reactive plan takes only the trailing assistant text,
        // so the transfer's call and result stay.
        if (reply) silenceProduced = result.messages as BaseMessage[];
        reply = "";
        const dropped = turnState.pendingAttachments.length;
        turnState.pendingAttachments.length = 0;
        logger.info(
          "turn: the handoff declared silence (conv=%s), so nothing goes to the customer (attachments dropped=%d)",
          String(conversationId),
          dropped,
        );
      }
      // NOTE: A reply the model wrote beside a tool call before ending on an empty message becomes the
      // reply here, above every gate. Only when nothing else answers the turn: no transfer, nothing
      // delivered or queued, no `skip_reply`, and a final message that said nothing (`wroteText`, not
      // `reply`). See docs/graph.md, "Saying nothing".
      if (
        !drafted.wroteText &&
        !handoffState.completed &&
        !turnDeliveredToCustomer(turnState, handoffState)
      ) {
        // The same filter as any reply: a line that reduces to the silence token is silence, and one
        // carrying JSON the agent may not send is no reply (the graph already reported it).
        const recovered = customerFacingReply(
          replyWrittenThisTurn(ownMessages, {
            blockJson: !loaded.allowJsonReply,
          }),
        );
        if (recovered.text) {
          reply = recovered.text;
          replyRecovered = true;
          draftWasRecovered = true;
        }
      }
      await deliverHandoffPromise(ownMessages);

      // Re-check the live assignee before posting. A small TOCTOU remains between this read and the
      // POST, which is a network call and cannot share a transaction with the read; single-replica
      // deployments accept it (docs/graph.md, "Pieces"). The same read takes the voice preference
      // `set_voice_preference` may have written during the invoke.
      const ourBot = ourBotsHere();
      const recheck = await runScopedOn(base, sysCtx(tenantId), async (db) => {
        const conv = await db.conversation.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootConversationId: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootConversationId: conversationId,
            },
          },
          select: {
            assigneeType: true,
            assigneeId: true,
            status: true,
            chatwootStatusAt: true,
          },
        });
        const ours = shouldBotHandle(
          {
            assigneeType: conv?.assigneeType ?? null,
            assigneeId: conv?.assigneeId ?? null,
            status: conv?.status ?? null,
          },
          { ourAgentBotId: ourBot },
        );
        let voiceReply = loaded.contactVoiceReply;
        if (loaded.contactDbId != null) {
          const c = await db.contact.findUnique({
            where: { id: loaded.contactDbId },
            select: { voiceReply: true },
          });
          voiceReply = c?.voiceReply ?? null;
        }
        return {
          ours,
          voiceReply,
          // NOTE: Carried out so the discard below says why ownership was lost, about this moment.
          assigneeType: conv?.assigneeType ?? null,
          observed: {
            status: conv?.status ?? null,
            statusAt: conv?.chatwootStatusAt ?? null,
          },
        };
      });
      // NOTE: Both gates below drop everything still unsent, queued photos of a handed-off turn
      // included; the closing line already left before them.
      if (!recheck.ours) {
        // NOTE: Two different events share this exit, so the line comes from `describeClosedGate`,
        // the reading every gate closing on this question shares.
        emitFlowEvent(flow, {
          stage: "handoff",
          status: "ok",
          detail: describeClosedGate({
            assigneeType: recheck.assigneeType,
            status: recheck.observed.status,
          }),
        });
        return refused("taken-over");
      }

      // Last-moment supersede gate: a refusal drops the reply and the deferred resolve intent.
      const blocked = await postBlocked();
      if (blocked) return refused(blocked);

      // Output guardrail before delivery, over everything the model wrote for the customer
      // (reply, captions, document fields). A trip drops the queue and replaces or suppresses the
      // reply; a suppressed send discards the deferred resolve. Above the empty-reply branch, since a
      // caption is customer-facing even without a final message.
      const modelWritten = turnState.pendingAttachments.flatMap((i) =>
        [i.caption?.trim(), i.screenText?.trim()].filter(
          (c): c is string => !!c,
        ),
      );
      const screened = [reply, ...modelWritten].filter(Boolean).join("\n");
      // The reply as the model left it in the thread, before any screening stood something else in.
      const draftedReply = reply;
      // A factual-grounding trip under `template` or `handoff` (or a revise that wrote nothing)
      // decides the reply in place of the screening, unless a transfer completed, with its own line
      // or with none: the conversation is a person's now, and nothing of the model's goes out.
      // A turn-review decision comes first: it judged the step, the grounding check only its facts.
      const groundingTrip = handoffState.completed
        ? null
        : (turnReview?.pending() ?? grounding?.pending());
      const outGuard =
        groundingTrip ??
        (screened ? await runGuardrail("output", screened) : null);
      // Whether what goes out below is the operator's text standing in for the reply.
      let replyByOperator = false;
      // The claim the reply's send takes: the transfer's own after a hand-over verdict.
      let replyClaim = claimBeforeSend;
      // NOTE: `postBlocked` answered before this model call, and the suppressed branch returns
      // "blocked" without a later ask.
      if (await writeCalledOff()) return refused(standDown());
      // The turn review's decision is the one applied below, past the fence: its notes go now, not
      // awaited, so no write the fence admitted waits on them (the sink swallows its own failure).
      if (groundingTrip && groundingTrip === turnReview?.pending())
        for (const r of turnReviewNotes) {
          turnErrors.guardrail(r);
          void chatwootNoteSink(client, conversationId)(r);
        }
      // A trip, from either judge: drops the queue and replaces, suppresses or hands over the
      // reply. Null to go on delivering; otherwise the turn's refusal.
      const settleOutputTrip = async (
        decision: GuardrailDecision,
        subject: string,
      ) => {
        turnState.pendingAttachments.length = 0;
        const replacement = screenedText(decision, subject);
        // NOTE: The refused reply goes nowhere and the case goes to the team; the transfer is marked,
        // so the empty branch below does not resolve or hand over twice.
        if (decision.kind === "handed-off") {
          const handed = await handOverForGuardrail("output");
          if (handed !== "handed" && handed !== "failed")
            return refused(handed);
          // NOTE: A landed transfer with nothing to say is `blocked` (policy settled it), not `empty`,
          // which recovery would run again.
          if (handed === "handed" && replacement === null)
            return refused("blocked");
          // NOTE: A failed transfer throws, like the input side, after the refused reply is rolled out
          // of the checkpoint so the retry does not read it as said.
          if (handed === "failed") {
            handoffFailed = "output";
            return refused("empty");
          }
          reply = replacement ?? "";
          replyClaim = claimTransferLine;
        } else {
          if (replacement === null) return refused("blocked");
          reply = replacement;
        }
        sentInDraftsPlace = reply && reply !== draftedReply ? reply : null;
        replyRecovered = false;
        replyByOperator = screenedByOperator(decision);
        return null;
      };
      if (outGuard && guardrailTripped(outGuard)) {
        const settled = await settleOutputTrip(outGuard, screened);
        if (settled) return settled;
      }
      // The external check judges what would go out now: the reply after the built-in screening,
      // unless that already stood the operator's own text in for it. One call per reply, before it
      // is split, spoken or signed, so no piece of it gets past a block.
      // A reply that is only files (an image with its caption, a document) goes out too, so it is
      // asked about as well.
      const outgoingFiles = turnState.pendingAttachments.map((i) => ({
        kind: i.kind,
        fileName: i.fileName,
        ...(i.caption?.trim() ? { caption: i.caption.trim() } : {}),
        ...(i.screenText?.trim() ? { text: i.screenText.trim() } : {}),
      }));
      if (
        runExternalCheck &&
        (reply || outgoingFiles.length > 0) &&
        !replyByOperator
      ) {
        const external = await runExternalCheck({
          text: reply,
          attachments: outgoingFiles,
          model: fallbackAnswered ? "fallback" : "primary",
          toolCalls: turnToolCalls(
            ownMessages,
            loaded.guardrails.external.sendToolValues,
          ),
        });
        if (await writeCalledOff()) return refused(standDown());
        // NOTE: A person who took the conversation over during the wait wins: nothing is delivered
        // after the hand-over. A failed read lets the reply go on, as the gates above do.
        if (!(await ownershipNow().catch(() => true)))
          return refused("taken-over");
        if (guardrailTripped(external)) {
          const settled = await settleOutputTrip(external, reply);
          if (settled) return settled;
        }
      }

      // NOTE: Empty reply: queued attachments and a deferred resolve still apply. After the recheck and
      // the supersede gate, since resolving under a superseded turn would make the next flush read
      // "resolved" and swallow the newest message. A delivered attachment reports "posted", which
      // clears the error badge.
      if (!reply) {
        // NOTE: Nothing has left this turn yet on this branch, so the whole thing stands down.
        if (await writeCalledOff()) return refused(standDown());
        // A silence a person has to see (./skip-handover.ts): a reason naming one, or any silence
        // where our side never spoke. Asked on every empty exit unless a transfer or a landed resolve
        // already moved the conversation; a delivered attachment does not stand in the way.
        const handOverIfOwed = async (closed: boolean): Promise<void> => {
          if (closed || handoffState?.completed === true) return;
          if (await writeCalledOff()) return;
          const msgs = ownMessages;
          const row = await handoverRow(
            base,
            tenantId,
            loaded.conversationDbId,
            ourBot,
          );
          if (!row.ours) return;
          // A slow tool's acknowledgement is our side speaking, and nothing stamps the row for it.
          const kind = skipHandoverKind(
            silenceWasChosen(msgs) ? chosenSilence(msgs) : null,
            row.spoken || turnState.spokeOutsideTheReply === true,
          );
          if (!kind) return;
          // What is left to say is that agent's, not a person's.
          if (await wentToAnother(params)) return;
          await applySkipHandover({
            client,
            conversationId,
            kind,
            detail: chosenSilence(msgs)?.detail ?? null,
            handoff: loaded.handoffConfig,
            instanceId,
            flow,
            stillWanted: async () => !(await writeCalledOff()),
          });
        };
        const queued = turnState.pendingAttachments.length;
        const {
          sent,
          failed,
          calledOff: attachmentsCalledOff,
          lostClaim,
        } = await deliverPendingAttachments(
          client,
          conversationId,
          turnState,
          flow,
          sentForCalls,
          { tenantId: params.tenantId, base },
          writeCalledOff,
          claimBeforeSend,
          params.replyClaim,
        );
        sentAttachment ||= sent;
        // NOTE: Another turn holds the burst and nothing went out, so the whole turn stands down.
        if (lostClaim) return refused("superseded");
        // NOTE: Only when nothing left: after a delivered attachment, "stale" would hand the burst to
        // the next flush, which sends it again.
        if (attachmentsCalledOff && !sent) return refused(standDown());
        // NOTE: The attachments were the turn and none arrived. With a failure it throws, since callers
        // record a turn error only on a throw; not when a handoff answered, and not when nothing
        // failed (a revocation is the operator's own click). Either way the deferred resolve is
        // skipped: a conversation with no answer must not close.
        if (queued > 0 && !sent && !handedOff) {
          if (failed) {
            throw new Error(
              "envio de anexo: nada foi entregue e o turno não tinha resposta em texto",
            );
          }
          // NOTE: Nothing to close, but a silence that asked for a person still gets one.
          await handOverIfOwed(false);
          return settled("empty");
        }
        // An empty completion looks like a declared silence here, and must not let the deferred
        // resolve close an unanswered conversation. Read from the tool's mark, bounded at this turn
        // (`silenceWasChosen`): an earlier `skip_reply` in the shared thread authorises nothing now.
        const silenceChosen = silenceWasChosen(ownMessages);
        if (silenceChosen) await rememberSilence();
        const unexplained = silenceIsUnexplained({
          delivered: sent,
          // NOTE: `completed`, not `handedOff`: that one asks whether the transfer supplied text, while
          // here the question is whether a person now owns it, which a silent transfer also answers.
          handedOff: handoffState?.completed === true,
          silenceChosen,
        });
        if (unexplained) {
          // One warn for both exits, saying whether a resolve was discarded, since the operator's
          // next move differs. The intent is left unused, not cleared: the `!unexplained` gate below
          // skips it.
          const resolveDiscarded = turnState.resolveRequested;
          emitFlowEvent(flow, {
            stage: "generate",
            level: "warn",
            status: "ok",
            detail: {
              silenceUnexplained: true,
              resolveDiscarded,
              silenceRetried,
            },
          });
        }
        // NOTE: A thank-you after a close: an `acknowledged` silence, with no transfer, answering the
        // burst that reopened a resolved conversation (./reopened-by-burst.ts) puts it back to
        // `resolved`, so the follow-up does not nudge the customer who said thanks. The gates below
        // still decide. See docs/graph.md, "Saying nothing".
        if (
          handoffState?.completed !== true &&
          silenceChosen &&
          chosenSilence(ownMessages)?.reason === "acknowledged" &&
          (await answersTheReopen(
            client,
            conversationId,
            params.claimReply?.messageIds,
          ))
        ) {
          turnState.resolveRequested = true;
        }
        // The close is skipped, not returned on, when the run was called off (something may have
        // reached the customer) or the batch was partial (./close-intent.ts, shared by all three
        // closing sites).
        let closed = false;
        if (
          !unexplained &&
          mayCloseConversation({
            replyPartial: false,
            attachmentFailed: failed,
          }) &&
          !(await writeCalledOff())
        ) {
          closed = await applyDeferredResolve(
            client,
            conversationId,
            turnState,
            flow,
            {
              tenantId,
              instanceId,
              base,
              observed: recheck.observed,
              stillWanted: stillWantedFence,
              wentToAnother: () => wentToAnother(params),
            },
          );
        }
        await handOverIfOwed(closed);
        if (!sent && !handedOff) return settled("empty");
        const postedFiles = postedOutcomeFor({
          replyPartial: false,
          attachmentFailed: failed,
        });
        if (postedFiles === "posted-partial") {
          await notePartialDelivery({
            tenantId,
            instanceId,
            conversationId,
            base,
          });
        }
        return settled(postedFiles);
      }

      // NOTE: The image lands before the text that talks about it, and before the TTS branch.
      if (await writeCalledOff()) return refused(standDown());
      const attachments = await deliverPendingAttachments(
        client,
        conversationId,
        turnState,
        flow,
        sentForCalls,
        { tenantId: params.tenantId, base },
        writeCalledOff,
        claimBeforeSend,
        params.replyClaim,
      );
      sentAttachment ||= attachments.sent;
      if (attachments.lostClaim) return refused("superseded");
      // NOTE: Called off mid-batch: report what was delivered, since "stale" would replay a burst whose
      // attachment the customer already has.
      if (attachments.calledOff)
        return attachments.sent ? settled("posted") : refused(standDown());

      // The post gate is asked again after the first balloon's typing pause, before its claim: the
      // pause is seconds the customer can still write in, and the reply to the older message sent
      // after the newer one reads as the agent ignoring it. Not for a transfer's line, which is owed,
      // and not once this turn holds the claim (a file it sent or tried, a voice note that fell back
      // to text): the claim is never given back, so standing down then would leave no reply at all.
      let heldBackBy: Awaited<ReturnType<typeof postBlocked>> = null;
      const claimAfterPause =
        replyClaim === claimBeforeSend
          ? async (): Promise<boolean> => {
              if (!sendClaimed) {
                // NOTE: `deliverReply` asks the same fence right before this gate.
                heldBackBy = await postBlocked(true);
                if (heldBackBy) return false;
              }
              return replyClaim();
            }
          : replyClaim;
      const delivered = await deliverText(
        reply,
        recheck.voiceReply,
        !replyByOperator,
        replyClaim,
        claimAfterPause,
      );
      if (heldBackBy) return refused(heldBackBy);
      // NOTE: Another turn holds the claim; the memoized gate means no attachment went out either.
      if (delivered === "superseded") return refused("superseded");
      // NOTE: Nothing landed and a send failed: the one partial shape that throws, since nothing can be
      // duplicated and a throw is how callers record a turn error. Not when an attachment already went
      // out, which a re-run would send again.
      if (
        delivered !== "stale" &&
        delivered.failed &&
        delivered.delivered === 0
      ) {
        // NOTE: And only when "nothing landed" is a fact: `unproven` means the reply may be in the
        // conversation, and a throw hands the row to recovery, which re-runs every tool. The badge
        // below reports it instead.
        if (!attachments.sent && !delivered.unproven) {
          throw new Error(
            "envio da resposta: nenhum balão foi entregue ao cliente",
          );
        }
      }
      // NOTE: Zero is the split loop standing down on its first balloon: a stale turn, unless an
      // attachment already went out (then "stale" would have the next flush send it again).
      if (delivered === "stale" || delivered.delivered === 0) {
        // NOTE: An unproven zero is reported, not stood down: the next flush would answer it again.
        if (delivered !== "stale" && delivered.unproven) {
          sendUnconfirmed = true;
          await notePartialDelivery({
            tenantId,
            instanceId,
            conversationId,
            base,
            unproven: true,
          });
          return settled("posted-partial");
        }
        if (!attachments.sent) return refused(standDown());
        // The attachment is the answer the customer got; a failed text send makes it partial.
        // `stale` is not partial (nothing was attempted after the fence, and it would put `lastError`
        // back on a conversation /reset cleared), but a file that failed before the fence still counts.
        const postedOnFiles = postedOutcomeFor({
          replyPartial: delivered !== "stale" && delivered.failed,
          attachmentFailed: attachments.failed,
        });
        if (postedOnFiles === "posted-partial") {
          await notePartialDelivery({
            tenantId,
            instanceId,
            conversationId,
            base,
          });
        }
        return settled(postedOnFiles);
      }
      deliveredBalloons = delivered.delivered;
      // Part of it landed and the rest is not known: an answer to every reader but the row that asks later.
      sendUnconfirmed ||= delivered.unproven;
      // An attendance the customer did not fully receive (text or files) does not close, while
      // the outcome still settles the burst, since a re-run would send the delivered part twice.
      const posted = postedOutcomeFor({
        replyPartial: delivered.failed,
        attachmentFailed: attachments.failed,
      });
      if (posted === "posted-partial") {
        await notePartialDelivery({
          tenantId,
          instanceId,
          conversationId,
          base,
          // NOTE: Part landed and one send is unaccounted for: a doubt, not a fact.
          unproven: delivered.unproven,
        });
        return settled(posted);
      }
      // NOTE: The reply is out; the resolve is a separate write.
      if (await writeCalledOff()) return settled("posted");
      await applyDeferredResolve(client, conversationId, turnState, flow, {
        tenantId,
        instanceId,
        base,
        observed: recheck.observed,
        stillWanted: stillWantedFence,
        wentToAnother: () => wentToAnother(params),
      });
      return settled("posted");
    };
    const reached = await afterGeneration();
    // Asked before the claims are released: the new agent's answer waits on them, so the pass already
    // knows about this turn when it can start.
    const acted = owedToTeam(
      turnActed(
        result.messages,
        new Set([...inertTools, ...invokeSetup.readOnlyTools]),
      ),
    );
    const ended =
      (reached.outcome === "taken-over" ||
        reached.outcome === "agent-unavailable") &&
      (await settleCutTurn(acted, reached.outcome === "agent-unavailable"))
        ? refused("agent-changed")
        : reached;
    // A turn the deadline ended with no error is answered by its retry, which reads what it did. Not when
    // it had told the customer to wait: the next agent reads that as the reply. Nor when the retry is
    // another agent's, which does not read what this one did (./agent-view.ts).
    const cutByDeadline = ended.outcome === "stale" && pastDeadline();
    if (
      acted &&
      (cutByDeadline ||
        ((ended.outcome === "empty" || ended.outcome === "blocked") &&
          !silenceWasChosen(ownMessages)))
    )
      await settleCutTurn(
        true,
        false,
        !cutByDeadline || turnState.spokeOutsideTheReply === true,
      );
    if (!ended.undo && sentInDraftsPlace !== null)
      replacedProduced = result.messages as BaseMessage[];
    // NOTE: A record for whoever reads the conversation, at `info`: the next turn tells the customer
    // from the note, so there is nothing to alert on. Read off the same slice the rollback reads, so
    // the two cannot disagree.
    if (
      owesUndeliveredNote(ended.outcome) &&
      turnActedBeforeItsReply(result.messages, inertTools)
    ) {
      emitFlowEvent(flow, {
        stage: "generate",
        level: "info",
        status: "ok",
        detail: {
          reason: "superseded_after_action",
          tools: actedToolNames(result.messages, inertTools),
        },
      });
    }
    // NOTE: Not awaited, and inside the `try`: the call takes its place in the `ingest:` queue now,
    // before the durable claim is released, and reads the thread once the `finally` released both
    // claims (`claimsReleased`), since `undoRefusedTurn` stands down while `isTurnInFlight` holds.
    if (!ended.undo) return ended.outcome;
    queuedRollback = rollBack(ended.outcome);
    return queuedRollback;
  } catch (err) {
    turnThrew = true;
    // A failed turn leaves its message owed, and after a change of agent that is the new one's to
    // answer, unless a tool already wrote outside.
    const readOnly = new Set([
      ...inertToolsFor(loaded),
      ...invokeSetup.readOnlyTools,
    ]);
    if (
      owedToTeam(
        invokeSetup.toolLogger
          ?.calledTools()
          .some((c) => !readOnly.has(c.name)) === true,
      )
    )
      await settleCutTurn(true, false, true).catch((e: unknown) =>
        logger.error(
          { err: e, conv: conversationId },
          "turn: could not leave to the team a turn that failed after an action",
        ),
      );
    throw err;
  } finally {
    // NOTE: Before anything is released: the next turn on this thread is waiting for it, and may be
    // another agent's.
    if (sentForCalls.length > 0)
      await rememberSaidInCalls({
        checkpointer: params.deps?.checkpointer ?? getCheckpointer(),
        graphThreadId,
        sent: sentForCalls,
        held: true,
        logPrefix: "turn",
      });
    clearTurnInFlight(threadId);
    // NOTE: With no durable claim there is nothing left to release, and a next turn on this thread
    // waits on neither the queue nor a claim, so the rollback must not wait on the delivery record.
    if (!graphOwner) releaseRollback();
    try {
      const reachedCustomer = turnReachedTheCustomer({
        balloons: deliveredBalloons,
        attachment: sentAttachment,
        spokeOutsideTheReply: turnState.spokeOutsideTheReply,
      });
      const answer = answerDeliveryOf({
        balloons: deliveredBalloons,
        attachment: sentAttachment,
        answeredOutsideTheReply: turnState.answeredOutsideTheReply,
        sendUnconfirmed,
      });
      // Every reply of a conversation comes through here, so this is where a doubt leaves the row that
      // settles it: read once Chatwoot is back, the reply is there or the team has the conversation. Before
      // the caller marks the delivery, which then is nobody else's to recover.
      const asked =
        params.claimReply?.messageIds ??
        (params.messageId == null ? [] : [params.messageId]);
      if (sendUnconfirmed && flow.source === "inbox" && asked.length > 0)
        await oweLostTurn({
          tenantId,
          instanceId,
          chatwootConversationId: conversationId,
          messageId: Math.min(...asked),
          newestMessageId: Math.max(...asked),
          reply: {
            ...sentReply,
            partial: answer === "delivered",
          },
          error: new Error(
            "o Chatwoot não confirmou o envio da resposta, e ela não está na conversa",
          ),
          base,
        });
      if (answer !== null)
        await Promise.resolve(params.onAnswerDelivery?.(answer)).catch((err) =>
          logger.warn(
            { err },
            "the turn's answer-delivery hook failed; its caller records nothing more",
          ),
        );
      // NOTE: Before the durable claim is released: the next turn on this thread waits on it, and its
      // turn-limit gate must already see this delivery. After the in-flight mark, which no turn waits
      // on.
      if (
        loaded.conversationDbId !== null &&
        flow.source === "inbox" &&
        reachedCustomer
      )
        await recordTurnDelivery({
          tenantId,
          conversationDbId: loaded.conversationDbId,
          proactive: false,
          base,
        });
      if (graphOwner) {
        const heldOwner: ThreadOwner = graphOwner;
        try {
          await clearTurnOwning(
            heldOwner,
            base,
            graphHold ?? { epoch: null, heldBefore: false },
          );
        } catch (err) {
          logger.warn(
            { err, thread: heldOwner.graphThreadId },
            "failed to release the durable turn claim; its lease will expire",
          );
        }
      }
    } finally {
      releaseRollback();
    }
    // NOTE: Last, after both claims are released: `markTurnInFlight(threadId)` and the durable
    // `markTurnOwning` on `graphThreadId`, a different key whenever there is a contact-inbox.
    // Earlier, the rollback reads this turn's own claim and silently keeps. Tests without a
    // contact-inbox collapse the two keys and cannot catch the order.
    if (replacedProduced && sentInDraftsPlace !== null) {
      const plan = await rememberWhatWasSent({
        checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
        graphThreadId,
        produced: replacedProduced,
        sent: sentInDraftsPlace,
        draftBeside: draftWasRecovered
          ? recoveredDraftOf(ownTurnView(replacedProduced, loaded.agentId))
          : null,
        owner: graphOwner,
        base,
        reservation: params.reservation,
        logPrefix: "turn",
      });
      if (plan?.action === "remove")
        logger.info(
          "turn put what was sent in the screened draft's place: conv=%s",
          String(conversationId),
        );
    }
    // The drafts a failed agent node took out of the thread, in the same position and for the same
    // reason: written once both claims are released. Best-effort: the failure that threw is the one
    // the caller handles.
    if (unwrittenReplacements.length > 0) {
      const written = await writeUnwrittenReplacements({
        checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
        graphThreadId,
        drafts: unwrittenReplacements,
        owner: graphOwner,
        base,
        reservation: params.reservation,
      }).catch((err) => {
        logger.warn(
          { err, conversationId: String(conversationId) },
          "turn: could not take the refused drafts of a failed turn out of the thread",
        );
        return null;
      });
      if (written === "busy")
        logger.warn(
          "turn left the refused drafts of a failed turn in the thread: conv=%s reason=another-invoke-is-reading",
          String(conversationId),
        );
    }
    if (silenceProduced) {
      const produced = silenceProduced;
      try {
        const plan = await undoRefusedTurn({
          checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
          graphThreadId,
          produced,
          kind: "reactive",
          // NOTE: The released claim, taken again for the write so a turn starting on another
          // replica waits; null without a contact inbox (process-local check only, ./thread-claim.ts).
          owner: graphOwner,
          base,
          reservation: params.reservation,
        });
        if (plan?.action === "remove") {
          logger.info(
            "turn rolled back a token-silenced turn: conv=%s messages=%d",
            String(conversationId),
            plan.ids.length,
          );
        } else if (plan?.reason === "already-gone") {
          // NOTE: Not a miss: a refusal after the silence ran its own rollback, which races this one
          // (that rollback is not awaited). Reading the outcome, not the order, is what makes the
          // answer stable.
          logger.info(
            "turn: the token-silenced turn was already taken back out: conv=%s",
            String(conversationId),
          );
        } else {
          // NOTE: Named rather than silent: the history still holds a message the customer never
          // received.
          logger.warn(
            "turn could not roll back a token-silenced turn: conv=%s reason=%s",
            String(conversationId),
            plan?.reason ?? "unknown",
          );
        }
      } catch (err) {
        logger.warn(
          { err, conversationId: String(conversationId) },
          "turn: could not roll back a token-silenced turn",
        );
      }
    }
    // The closing line of a turn that reached a model or sent something: its duration and sent ids,
    // for the conversation screen. When the silence tool asked, it also carries what actually went
    // out: a lone `skip_reply` does not end the turn, so its own stamp can precede a delivered line.
    // NOTE: On every way out, since a tool that ran acted whether or not the reply went out, and
    // after the reply, so the note reads below it.
    if (loaded.toolsUsedNote !== "off")
      await postToolsUsedNote({
        client,
        conversationId,
        format: loaded.toolsUsedNote,
        called: invokeSetup.toolLogger?.calledTools() ?? [],
        flow,
      });
    if (
      loaded.turnErrors !== "off" &&
      !turnThrew &&
      // NOTE: These two throw at the end of this block, so the turn does not return either.
      !handoffFailed &&
      !turnLimitHandoffFailed
    )
      await postTurnErrors({
        client,
        conversationId,
        format: loaded.turnErrors,
        items: turnErrors.items(invokeSetup.toolLogger?.failedTools() ?? []),
        flow,
      });
    const sentMessageIds = recorded.sentIds();
    if (reachedModel || sentMessageIds.length > 0)
      emitFlowEvent(flow, {
        stage: "generate",
        level: "info",
        status: "ok",
        detail: {
          turnMs: Math.round(performance.now() - turnStartedAt),
          ...(sentMessageIds.length > 0 ? { sentMessageIds } : {}),
          ...(replyRecovered && deliveredBalloons ? { replyRecovered } : {}),
          ...(silenceAsked
            ? {
                turnDelivered: turnReachedTheCustomer({
                  balloons: deliveredBalloons,
                  attachment: sentAttachment,
                  spokeOutsideTheReply: turnState.spokeOutsideTheReply,
                }),
              }
            : {}),
        },
      });
    status.finished(deliveredBalloons);
    await invokeSetup.acknowledged;
    // NOTE: A throw below replaces the pending rollback as the outcome, so the caller would see the
    // failure with the refused reply still in the thread. Its own failure is not the turn's.
    if ((handoffFailed || turnLimitHandoffFailed) && queuedRollback)
      await queuedRollback.catch(() => {});
    // NOTE: Last, so nothing above is skipped by it.
    // biome-ignore lint/correctness/noUnsafeFinally: the throw replaces the settling outcome on purpose
    if (handoffFailed) throw new GuardrailHandoffFailedError(handoffFailed);
    // biome-ignore lint/correctness/noUnsafeFinally: the throw replaces the settling outcome on purpose
    if (turnLimitHandoffFailed) throw new TurnLimitHandoffFailedError();
  }
}

// The direct turn could not read who answers, or its config. Nothing was asked of a model or written
// anywhere, so the same turn can run again.
export class AgentConfigUnreadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "AgentConfigUnreadError";
  }
}

export interface RunAgentTurnParams {
  // The bot the delivery arrived on, when a recovery replays it and another bot may answer now. Its
  // messages are ours, not a person's answer (a slow tool's acknowledgement it sent before it died).
  routeAgentBotId?: number | null;
  // See `RunLoadedTurnParams.onFoldedIn`; forwarded verbatim.
  onFoldedIn?: () => void | Promise<void>;
  // See `RunLoadedTurnParams.onToolStart`; forwarded verbatim.
  onToolStart?: () => void;
  // The older messages the reply's claim also wrote (see `claimReply.onAlsoClaimed`).
  onAlsoClaimed?: (messageIds: number[]) => void;
  // See `claimReply.onAnsweredElsewhere`; forwarded verbatim.
  onAnsweredElsewhere?: (how: { replied: boolean }) => void;
  // See `RunLoadedTurnParams.onAnswerDelivery`; forwarded verbatim.
  onAnswerDelivery?: (delivery: AnswerDelivery) => void | Promise<void>;
  // See `RunLoadedTurnParams.reservation`; forwarded verbatim.
  reservation?: TurnReservation;
  tenantId: bigint;
  instanceId: bigint;
  agentBotId: number | null;
  event: NormalizedChatwootEvent;
  base?: PrismaClient;
  deps?: RuntimeDeps;
  // The authorization verdict from the gate the webhook ran on this delivery, for the prompt block.
  // Optional here and required one layer down: the gate is the caller's business.
  authContext?: AuthContext | null;
}

// Nothing to answer on the direct path: the message renders to nothing, no turn runs, and the word
// stays `skipped`. Arms the delayed judgement for the inbox's agent on the mirrored conversation;
// the job decides later whether our side ever spoke there.
async function armNothingToAnswerDirect(
  params: RunAgentTurnParams,
  conversationId: number,
  inboxId: number,
): Promise<void> {
  const { tenantId, instanceId } = params;
  const base = params.base ?? basePrisma;
  const threadId = chatwootThreadId(tenantId, instanceId, conversationId);
  const found = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const { agentId } = await responderOf(db, {
      conversation: { tenantId, instanceId, conversationId },
      payload: inboxId,
    });
    if (agentId === null) return null;
    const conv = await db.conversation.findFirst({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: conversationId,
      },
      select: { id: true },
    });
    return conv ? { agentId, conversationDbId: conv.id } : null;
  });
  if (!found) return;
  await armNothingToAnswer({
    tenantId,
    instanceId,
    threadId,
    conversationId,
    conversationDbId: found.conversationDbId,
    agentId: found.agentId,
    agentBotId: params.agentBotId,
    triggerMessageId: params.event.message?.id ?? null,
    base,
  });
}

// Direct (no-debounce) entry: one incoming message → resolve the inbox's Agent → run the turn.
export async function runAgentTurn(
  params: RunAgentTurnParams,
): Promise<RunAgentTurnOutcome> {
  const { tenantId, instanceId, agentBotId, event: n } = params;
  const base = params.base ?? basePrisma;

  if (n.conversationId == null || n.inboxId == null) return "skipped";
  if (!isIncomingMessage(n)) return "skipped";
  // Rendered as the flush renders it; `incomingRenderable` is shared with the spend-ceiling
  // gate, which asks the same question before it refuses.
  const renderable = incomingRenderable(n);
  let text = renderInboundMessage(renderable);
  if (!text) {
    await armNothingToAnswerDirect(params, n.conversationId, n.inboxId);
    return "skipped";
  }
  const conversationId = n.conversationId;
  const inboxId = n.inboxId;
  const threadId = chatwootThreadId(tenantId, instanceId, conversationId);

  // NOTE: A message that quotes another re-renders with the quoted snippet, as the flush does.
  // Best-effort, and only a reply pays the extra fetch.
  if (n.message?.inReplyTo != null) {
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: params.deps?.makeClient,
      });
      const page = parseChatwootMessages(
        await client.getMessages(conversationId),
      );
      // NOTE: On upstream Chatwoot the meta write-back never lands, so a quoted voice note only
      // resolves to its transcription through the in-process overlay.
      overlayMediaAnnotations(tenantId, instanceId, page);
      const withQuote = renderInboundMessage(renderable, {
        resolveQuoted: buildQuoteResolver(page),
      });
      if (withQuote) text = withQuote;
    } catch (e) {
      logger.warn(
        "quote resolve failed (conv=%s): %s",
        String(conversationId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  // Binding and config are read in one scope and reported apart (the caller writes a `route`
  // line off the answer), so a rebind cannot land between two reads.
  const resolved = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const { agentId } = await responderOf(db, {
      conversation: { tenantId, instanceId, conversationId },
      payload: inboxId,
    });
    if (agentId === null) return { bound: false as const, config: null };
    return {
      bound: true as const,
      config: await loadAgentConfig(
        db,
        {
          tenantId,
          instanceId,
          conversationId,
          agentId,
          threadId,
          // NOTE: The instant of the message this turn answers, off the triggering payload.
          lastIncomingAt: n.message?.createdAt ?? null,
        },
        { reportsMissingCredential: true },
      ),
    };
  }).catch((err: unknown) => {
    // What it read and refused is refused again.
    if (
      (err instanceof AppError && err.statusCode < 500) ||
      err instanceof PersonaTokenUnreadableError
    )
      throw err;
    throw new AgentConfigUnreadError(err);
  });
  if (!resolved.bound) return "no-agent";
  const loaded = resolved.config;
  // NOTE: Bound but not loadable (switched off, or the row is gone): not the silence above.
  if (!loaded) return "agent-unavailable";

  // Post gate, as on the flush: concurrent direct turns each generate a reply, and the stale
  // one must not post. This re-fetch asks whether something newer arrived or a person answered; the
  // claim below settles "already handled" and "someone else answering" together under one row lock.
  // A failed re-fetch is non-fatal.
  const triggerId = n.message?.id ?? null;
  const convDbId = loaded.conversationDbId;
  // The page the post gate reads, or null when it could not be read.
  const readPage =
    triggerId !== null && convDbId !== null
      ? async (): Promise<ReturnType<typeof parseChatwootMessages> | null> => {
          try {
            const client = await loadChatwootClient(tenantId, instanceId, {
              base,
              makeClient: params.deps?.makeClient,
            });
            return parseChatwootMessages(
              await client.getMessages(conversationId),
            );
          } catch (e) {
            logger.warn(
              "direct turn: supersede re-fetch failed (conv=%s): %s",
              String(conversationId),
              e instanceof Error ? e.message : String(e),
            );
            return null;
          }
        }
      : undefined;
  // Whether a person already answered this trigger, asked as the foreign-reply boundary, not as
  // membership in the open set, where a message another turn claimed is also missing and the claim
  // decides.
  const answeredByOtherOn = (
    latest: ReturnType<typeof parseChatwootMessages>,
  ): boolean =>
    triggerId !== null &&
    triggerId <=
      foreignReplyBoundary(latest, {
        managedBotId: botsOf(loaded),
        whatsappProvider: loaded.whatsappProvider,
      });
  const shouldPost =
    readPage && convDbId !== null && triggerId !== null
      ? async (): Promise<PostVerdict> => {
          const latest = await readPage();
          if (latest === null) return "post";
          try {
            // Asked by identity, not by comparing ids: a newer message another turn already
            // answered is not a customer waiting. The flush's own selector, so the two cannot drift.
            const state = await readSelectionState({
              tenantId,
              conversationDbId: convDbId,
              messageIds: pendingIncoming(latest, null).map((m) => m.id),
              as: loaded,
              base,
            });
            const above = selectOpenMessages({
              page: latest,
              scalarFloor: null,
              state,
              // NOTE: The loaded persona, which sends with `loaded.agentBotToken`, not the route's
              // bot: after a rebind, its own messages would read as a third party's.
              purpose: "reply",
              managedBotId: botsOf(loaded),
              // NOTE: A reply typed on the paired phone has no sender; only the provider says whether
              // it is an agent or the echo of our own reply.
              whatsappProvider: loaded.whatsappProvider,
            }).filter((m) => m.id > triggerId);
            // A tap on a proactive message's fixed action runs no turn, so there is nothing to defer to.
            const taps = await fixedActionTaps({
              tenantId,
              conversation: {
                chatwootInstanceId: instanceId,
                chatwootConversationId: conversationId,
              },
              page: above,
              seen: latest,
              initiatedBy: "automatic",
              base,
            });
            // NOTE: `openAbove` wins when both hold: the newer message's turn still decides the
            // whole burst, while a person's answer has nobody coming after it.
            if (above.some((m) => !taps.has(m.id))) {
              logger.info(
                "direct turn: superseded mid-turn (conv=%s), deferring",
                String(conversationId),
              );
              return "newer-message";
            }
            if (answeredByOtherOn(latest)) {
              logger.info(
                "direct turn: answered by somebody else (conv=%s), standing down",
                String(conversationId),
              );
              return "answered-by-other";
            }
          } catch (e) {
            logger.warn(
              "direct turn: supersede re-fetch failed (conv=%s): %s",
              String(conversationId),
              e instanceof Error ? e.message : String(e),
            );
          }
          return "post";
        }
      : undefined;

  // What on the page counts as a person's answer to a message whose claim a turn already took: not a
  // reply the channel refused (it reached nobody), not a message the platform posted as a user (a
  // case opening, say), and not one from the bot this delivery arrived on or the one answering it,
  // which after a rebind are not the loaded persona.
  const answersAsAPerson = (
    m: ReturnType<typeof parseChatwootMessages>[number],
  ): boolean =>
    !m.externalError &&
    !m.platformSent &&
    !(
      m.senderType === "agent_bot" &&
      (m.senderId === agentBotId ||
        (params.routeAgentBotId != null &&
          m.senderId === params.routeAgentBotId))
    );
  // Set when the turn stood down before its model on a reply claim already taken.
  const claimStandDown = { onClaim: false };
  const ran = await runLoadedTurn({
    ...(params.onFoldedIn ? { onFoldedIn: params.onFoldedIn } : {}),
    ...(params.onToolStart ? { onToolStart: params.onToolStart } : {}),
    ...(params.onAnswerDelivery
      ? { onAnswerDelivery: params.onAnswerDelivery }
      : {}),
    ...(params.reservation ? { reservation: params.reservation } : {}),
    // NOTE: The direct entry has nowhere to defer and a customer waiting, so it waits out a turn
    // already on the thread; joining it would send two replies, the second undoing the first's
    // channel.
    waitForThreadTurn: true,
    // NOTE: The ownership gate after the wait does not act on a voice note still awaiting its
    // transcription: standing down sends it to ingestion, whose dedup would then drop the late
    // transcription on the same id. The test is whether more content is coming, not whether the
    // message has words. See docs/graph.md, "Ownership after the thread wait".
    recheckOwnershipAfterWait: !awaitsTranscription(n),
    // NOTE: The direct path answers exactly one message, so the receipt set is that message.
    readMessageIds: typeof n.message?.id === "number" ? [n.message.id] : [],
    inputMessageIds:
      typeof n.message?.id === "number" && messageHadTheWords(n)
        ? [n.message.id]
        : [],
    inputPendingParts:
      typeof n.message?.id === "number"
        ? { [n.message.id]: lateParts(incomingRenderable(n)).pending }
        : {},
    // NOTE: No job queued this turn, so the run is named by its episode, read off the message it
    // answers (./reset-episode.ts); a /reset then stops its tools. `null` without a mirrored
    // conversation, where nothing can reset it.
    stillWanted:
      convDbId === null
        ? null
        : stillInSameEpisode({
            tenantId,
            conversationDbId: convDbId,
            // NOTE: The id the supersede gate claims with: it names this run in the source's order.
            triggerMessageId: triggerId,
            base,
          }),
    loaded,
    authContext: params.authContext ?? null,
    tenantId,
    instanceId,
    conversationId,
    agentBotId,
    threadId,
    text,
    messageId: n.message?.id ?? undefined,
    userSentAudio: firstAudioAttachment(n) !== null,
    base,
    deps: params.deps,
    shouldPost,
    // NOTE: This turn answers one message, so that message is the burst it claims.
    claimReply:
      triggerId !== null && convDbId !== null
        ? {
            conversationDbId: convDbId,
            toMessageId: triggerId,
            messageIds: [triggerId],
            // NOTE: A webhook delivery is never a person pressing a button.
            initiatedBy: "automatic",
            // NOTE: A mark already covering this message means somebody else settled it.
            maxHandledAllowed: triggerId - 1,
            // NOTE: A message this one superseded has no claim of its own, and this reply answers it.
            coversHistoryInputs: true,
            // NOTE: The receiver folds the message in when the turn stands down before its model, on
            // either kind of thread: a conversation-keyed one has no ingestion and keeps it out.
            standsDownOnEveryLoss: true,
            ...(params.onAlsoClaimed
              ? { onAlsoClaimed: params.onAlsoClaimed }
              : {}),
            onAnsweredElsewhere: (how) => {
              claimStandDown.onClaim = true;
              params.onAnsweredElsewhere?.(how);
            },
          }
        : null,
  });
  // A claim says a turn took the reply, not that it went out: the turn that took it may have died
  // before its send, which is the delivery a recovery replays. A person's reply above this message
  // is what settles it, so the stand-down asks the post gate's foreign-reply question too, on its
  // own: a newer open message decides whether to post, not whether this one was answered.
  const outcome =
    ran === "superseded" &&
    claimStandDown.onClaim &&
    readPage !== undefined &&
    (await readPage().then(
      (page) =>
        page !== null && answeredByOtherOn(page.filter(answersAsAPerson)),
    ))
      ? "answered-elsewhere"
      : ran;
  // NOTE: Watermark tail for every outcome but two, read by exclusion (a word not named here
  // advances the mark). Left behind, the first flush after debounce is enabled re-answers the page.
  // "stale" advances too: on this path only /reset calls a run off and the ledger row settles as
  // consumed. "superseded" stays for the newer message's turn; "taken-over-unread" stays because
  // nobody read the message. Best-effort. See docs/graph.md, "The direct path's watermark".
  if (
    outcome !== "superseded" &&
    outcome !== "taken-over-unread" &&
    outcome !== "agent-changed" &&
    n.message?.id != null &&
    loaded.conversationDbId !== null
  ) {
    try {
      await advanceHandledWatermark({
        tenantId,
        conversationDbId: loaded.conversationDbId,
        toMessageId: n.message.id,
        // NOTE: What this turn closed without answering. A posted turn already wrote its claim row;
        // any other outcome here consumed the message deliberately and must record it by id, or it
        // reads as open and is answered again later.
        dispensed:
          outcome === "posted" || outcome === "posted-partial"
            ? { kind: "claimed" }
            : { kind: "messages", messageIds: [n.message.id] },
        ...closingOwedAs(loaded, outcome),
        base,
      });
    } catch (e) {
      logger.warn(
        "advance handled watermark failed (conv=%s): %s",
        String(conversationId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  return outcome;
}
