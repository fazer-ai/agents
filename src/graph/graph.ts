import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  type MessageContent,
  RemoveMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type {
  StructuredToolInterface,
  ToolRunnableConfig,
} from "@langchain/core/tools";
import {
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import logger from "@/api/lib/logger";
import { datedHistory } from "@/graph/history-dates";
import { selectHistoryWindow } from "@/graph/history-window";
import { contentToText } from "@/graph/message-text";
import { PRIMARY_TIMEOUT_MS } from "@/graph/model-fallback";
import {
  type FallbackFailedInfo,
  type ModelLabels,
  type ModelRetryInfo,
  type PermitWaitInfo,
  runModelCall,
} from "@/graph/model-limit";
import { quotedHistory } from "@/graph/quote";
import { countMessageTokens } from "@/graph/token-count";
import {
  USAGE_MODEL_METADATA_KEY,
  USAGE_PROVIDER_METADATA_KEY,
} from "@/graph/usage";
import {
  clearAccountFailure,
  markReportedElsewhere,
  providerFailure,
} from "@/lib/provider-failure";
import type { PermitClass } from "@/lib/semaphore";
import {
  boundToolDescription,
  type TurnReviewFeedback,
} from "@/modules/guardrails/turn-review";
import { agentView } from "./agent-view";
import { hiddenNotesOf, hiddenNotesThisTurn } from "./anthropic-progress-notes";
import {
  clientToolsNode,
  pendingClientCalls,
  withServerCallsOnly,
} from "./client-tools";
import { setAsideContradictedHandoffs } from "./contradicted-handoff";
import {
  calledOffTerminator,
  calledOffToolResult,
  callsRefusedByReview,
  droppedCallCount,
  droppedCallsStamp,
  isJsonHeld,
  isTurnRuleVeto,
  markedByAgent,
  markedDeclaredActed,
  markedHandedBack,
  markedJsonHeld,
  markedNoEffect,
  markedRuleRedo,
  markedSaid,
  markedSetAside,
  markedTookReply,
  pairedResults,
  stampedAgentId,
  TURN_RULE_NOTE_TAG,
  turnReviewHeldToolResult,
  wasHandedBack,
} from "./markers";
import { setAsideReviewedCalls } from "./reviewed-calls";
import {
  admitRevisionCalls,
  type RevisionInfo,
  revisionTools,
  revisionToolsNote,
  setAsideRevisionCalls,
  textOnly,
} from "./revision-calls";
import {
  customerFacingReply,
  SKIP_REPLY_TOOL,
  saysNothing,
  skipReplyRan,
  writesJson,
} from "./silence";
import {
  type CallWords,
  callKey,
  inCallScope,
  noWords,
} from "./tools/call-scope";
import type { NativeToolName, RagToolName } from "./tools/catalog";
import {
  type CallReport,
  fenceReporterOf,
  reportsNothingDone,
  withFenceReporter,
} from "./tools/fence-report";
import { isMcpArgumentRefusal } from "./tools/mcp";
import { isReadOnlyTool, isReadTool } from "./tools/reads";
import { isSchemaRefusal } from "./tools/refusal-log";
import {
  carriesSensitiveTool,
  markedSensitive,
  SENSITIVE_KWARG,
  sensitiveToolNames,
  stepCallsSensitiveTool,
} from "./tools/sensitive";
import { unansweredInputs } from "./unanswered-inputs";

// The node that marks history a sensitive tool names before the first model round (buildAgentGraph).
export const SENSITIVE_HISTORY_NODE = "sensitive_history";
// The second provider as the graph needs it: the built model plus the two labels that name it on
// the usage row and the flow trail. Built and bounded by `prepare.buildModelAndGraph`; the node only
// ever calls it.
export interface FallbackModel {
  model: BaseChatModel;
  provider: string;
  modelId: string;
  // The deadline on each call to it. Absent means `PRIMARY_TIMEOUT_MS`, the ceiling its SDK is built
  // with, which the Google adapter drops and this race holds.
  deadlineMs?: number;
  // Whether the agent's own model dials its vendor's fixed host (see `ModelFallback`).
  primaryOnVendorHost: boolean;
}

// Minimal functional supervisor: an agent node over the persisted message history, with an
// optional tool-calling loop (agent ⇄ tools until the model stops calling tools). The
// checkpointer (thread_id = conversation) stores the running messages between webhook events, so
// each incoming message resumes the conversation. The system prompt is config (prepended per
// turn), not part of the persisted history. Subgraphs (qualifier, proposal_writer, kanban_mover,
// human_handoff) graft onto this skeleton in later increments.

// A replacement the agent node decided, with the message it replaces as the node read it.
export interface UnwrittenReplacement {
  original: BaseMessage;
  replacement: BaseMessage;
}

export interface BuildAgentGraphParams {
  model: BaseChatModel;
  systemPrompt: string;
  checkpointer?: BaseCheckpointSaver;
  tools?: StructuredToolInterface[];
  // Soft+hard cap on tool executions within ONE turn (default 10). At maxToolCalls-2 the agent gets
  // a "wrap up now" instruction; at maxToolCalls it is invoked WITHOUT tools and told so, forcing a
  // text answer instead of LangGraph's GraphRecursionError. See src/modules/agents/limits.ts.
  maxToolCalls?: number;
  // Fired once when the hard limit forces a no-tools answer (runtime emits a flow warn so it shows
  // up in the turn trail / Logs). Best-effort; never throws.
  onToolLimit?: (info: { maxToolCalls: number; toolCalls: number }) => void;
  // Fired when a model call is retried after the provider answered with no completion (see
  // model-limit). Same purpose as onToolLimit: without it a recovered turn looks like a clean one
  // and the fault rate stays invisible.
  onModelRetry?: (info: ModelRetryInfo) => void;
  // Fired when this node's model call has waited past the capacity threshold for a permit of the
  // process-wide semaphore, so the runtime can put a `capacity` warn on the trail.
  onModelPermitWait?: (info: PermitWaitInfo) => void;
  // Whose call this node makes on the model semaphore: `reply` (absent) for a customer's turn,
  // `background` for a run nobody is waiting on (the observer).
  modelPriority?: PermitClass;
  // The second provider, already built and already bounded (see ./model-fallback). Absent when the
  // agent configured none, and then the node never falls back.
  fallback?: FallbackModel;
  // What the agent's OWN model is, for the lines this node's callbacks carry. Not read to dial
  // anything: `model` above is what dials.
  primary: ModelLabels;
  onModelFallback?: (info: {
    provider: string;
    model: string;
    reason: string;
    // The PRIMARY's failure, in `providerFailure`'s closed word: the line is labelled with the
    // fallback, and a degraded primary still has to count toward its own rate (flowlog/alerts.ts).
    failure: string;
  }) => void;
  // `failure` is `providerFailure`'s closed word, for the line's `detail.failure` (flowlog/alerts.ts).
  onModelFallbackFailed?: (info: FallbackFailedInfo) => void;
  // Ceiling on the history tokens handed to the model (agent.settings.limits.maxHistoryTokens).
  // null/undefined sends the whole thread.
  maxHistoryTokens?: number | null;
  // Whether each person's message reaches the model behind the date it was sent, and in which
  // timezone (agent.settings.memory.historyDates; see ./history-dates.ts). null/undefined sends the
  // history as it is stored.
  historyDates?: { timezone: string } | null;
  // Fired when a turn actually dropped messages, so the runtime can put it in the turn trail.
  // Trimming that leaves no trace is indistinguishable, from the operator's chair, from the agent
  // forgetting things on its own.
  onHistoryTrim?: (info: {
    kept: number;
    dropped: number;
    tokens: number;
  }) => void;
  // Fired on every model round with the history that round reads, after the ceiling: what the
  // reply that round writes was generated from.
  onHistoryRead?: (history: readonly BaseMessage[]) => void;
  // Fired on every model round with the WHOLE thread as the checkpoint holds it, before the repair of
  // dangling calls and the ceiling cut it: whether a reply the round reads quotes a sensitive result is
  // decided from what the thread holds, not from the window (sensitive.ts, TurnValueLog).
  onThreadRead?: (thread: readonly BaseMessage[]) => void;
  // Fired on the round that took unanswered tool calls out of the history (see
  // `repairDanglingToolCalls`), with how many. Once per repair: the repaired message is written back
  // to the thread, so no later round or turn finds the same calls again.
  onDanglingToolCalls?: (info: { calls: number }) => void;
  // Fired on the round that took the residue of failed attempts out of the history (see
  // ./unanswered-inputs.ts), with how many of each kind. Once per repair, for the same reason.
  onUnansweredInputs?: (info: {
    directives: number;
    duplicates: number;
  }) => void;
  // Fired when a batch's handoff was answered without running because the same batch closes the
  // conversation (./contradicted-handoff.ts), with how many.
  onContradictedHandoff?: (info: { calls: number }) => void;
  // The turn's own "is this still wanted", asked at the tool boundary. The runtime asks it at every
  // seam it owns, but a tool call happens INSIDE the invoke, so without it a `/reset` landing mid-call
  // is reported done while this graph's tools write an attribute, a label and a kanban card back onto
  // the conversation. No `strict` option: this seam cannot stop the run by throwing (see
  // `refuseCalledOffCalls`), so the caller binds the strictness it wants and an error is not an answer.
  // Absent for callers with nothing to call off (the playground); the reactive turn and the nudge both
  // pass one, since a nudge runs from a job that `/reset` retires.
  stillWanted?: () => Promise<boolean>;
  // A turn with no reply channel (an observation): its frame says any text reaches nobody and its
  // Chatwoot client is muted, so the tool budget's wrap-up telling it to answer the customer would
  // contradict the frame, and models then either go silent or argue back in prose that goes nowhere
  // and is paid for by the token. Absent means the ordinary turn, which does answer somebody.
  noReplyChannel?: boolean;
  // On such a turn, how many calls so far ran and wrote nothing (the observation's own count, job.ts),
  // read around each tool step: a step that grew it was refused somewhere, and the turn goes on so
  // the model can see why. Absent reads as nothing refused.
  noEffectCount?: () => number;
  // On such a turn, whether the answer it owes has left (a note turn's note, job.ts): until it has, a
  // step of writes alone does not end the turn, since the model has yet to read what they returned
  // and answer. Absent reads as answered.
  answerSent?: () => boolean;
  // What the model is told about a spoken reply, asked on EVERY round: the notice's text while the
  // reply still goes as a voice note, null once it does not (the model chose text, or the customer
  // asked for text mid-turn), so no later round forbids the lists text was chosen to carry. It travels
  // where the wrap-up does (see `LATE_SYSTEM_MESSAGE`), never as a human message, so everything before
  // it is the bytes a text turn sends and the cached prefix survives. It is persisted on no round.
  spokenNotice?: () => string | null;
  // Facts of the conversation that hold for the whole turn, read once by the caller before it: a
  // document still waiting on the team's approval. They travel where the spoken notice does, after the
  // history, so the cached prefix survives and a customer cannot forge them.
  standingNotices?: string[];
  // The deadline on each call to the PRIMARY, retries included: the fallback's ceiling when one was built
  // (the primary then has one attempt), the agent's `modelCallTimeoutMs` when none was (see
  // buildModelAndGraph). Absent means that same default, so no call runs unbounded.
  primaryDeadlineMs?: number;
  // The signal of the scheduler job this graph runs for. It is NOT handed to
  // `graph.invoke`: aborting an invoke between a checkpointed tool call and its result leaves the
  // thread with a call no `ToolMessage` answers, which the providers then reject on every later turn
  // (see `refuseCalledOffCalls`), and the invoke would reject while the tool is still running. It
  // reaches the model call, and the tool boundary refuses calls once it has aborted, the same way a
  // called-off turn does, so the graph ends in a consistent state and only after its work has stopped.
  signal?: AbortSignal;
  // An unexplained silence is asked once more. A turn that would end with nothing for
  // the customer, no handoff and no `skip_reply` is sent back to the model in the same round, with a
  // late instruction naming both exits: answer, or declare the silence. Asked at the moment it would
  // run, because only the caller knows whether the turn already reached the customer or handed the
  // conversation to a person, and those turns are not silences. Absent means never: the nudge and
  // the playground pass none, and a caller with no reply channel must not be told to answer.
  retrySilence?: () => boolean;
  // Fired once when that retry ran, with what the second answer did, for the turn's trail.
  onSilenceRetry?: (info: SilenceRetryInfo) => void;
  // A reply may carry JSON (`limits.allowJsonReply`). Off, one that does is never delivered: it is
  // asked again under the silence retry's budget, or emptied (`writesJson`).
  allowJsonReply?: boolean;
  // Fired each time a final answer carrying JSON is held back, retried or emptied, with the text held,
  // so the caller can report it or send it where JSON is allowed.
  onJsonHeldBack?: (text: string) => void;
  // The factual-grounding review (modules/guardrails/grounding-gate.ts), asked with the turn as it
  // would end: the history plus the final answer. A note back means "revise": the model is asked once
  // more with it, and only that second answer returns to the thread. Asked at most once per invocation.
  // The note's `instruction` is fixed text for a system message, its `feedback` is data sent apart.
  reviewReply?: (
    turn: BaseMessage[],
    reply: string,
  ) => Promise<TurnReviewFeedback | null>;
  // Asked when a note comes back: the rewrite may then call the plan's sources that are reads, up to
  // its cap, and what it writes is reviewed once by `review`. Absent or null, the rewrite runs without
  // tools and is not reviewed again.
  revisionPlan?: () => RevisionPlan | null;
  // Fired with the rewrite's text after a revise ("" when there is none), so the caller can stop a
  // refused draft that would otherwise be recovered and delivered.
  onReplyRevised?: (text: string) => void;
  // Fired when the agent node throws after deciding replacements for messages already in the thread
  // (a recovered draft a review refused, a JSON draft held back), each with the message it replaces
  // as the checkpoint holds it: a node that throws writes nothing, so the caller writes them
  // (`writeUnwrittenReplacements`), and no later invoke reads a refused draft as said.
  onUnwrittenReplacements?: (drafts: UnwrittenReplacement[]) => void;
  // Whether the caller would deliver the reply written beside an earlier call when the turn ends on
  // an empty answer (the runtime's recovery). Absent means it would not, and that text is not
  // reviewed: only what goes out is.
  recoversReply?: () => boolean;
  // The turn review (modules/guardrails/turn-review.ts). `reviewCall` is asked in the tools node for
  // each write call of a step, before it runs: a note back answers the call without running it, and
  // the turn goes on. `reviewTurnReply` is asked on the final answer, before `reviewReply`: a note
  // back asks the model once more with it and the whole toolset, so it can make the call it skipped.
  reviewCall?: (
    turn: BaseMessage[],
    call: { name: string; args: unknown; id?: string },
    opts?: {
      alongside?: { name: string; args: unknown }[];
      // The call's place among the calls of its step, from 0.
      index?: number;
      // The calls of the step that may run, each with its place as written when known.
      step?: readonly {
        name: string;
        args: unknown;
        id?: string;
        index?: number;
      }[];
      instructions?: string;
      tools?: Readonly<Record<string, string>>;
      readTools?: Readonly<Record<string, string>>;
    },
  ) => Promise<string | null>;
  // Which write calls `reviewCall` wants to see, by name. Absent means every one. A call it does
  // not want runs as a call of a turn with no review.
  reviewsCall?: (name: string, turn: BaseMessage[]) => boolean;
  // `canRedo: false` is the stalled exit, where no model call is left: a flagged reply then meets the
  // fallback at once, and the note only says it was flagged.
  reviewTurnReply?: (
    turn: BaseMessage[],
    reply: string,
    opts?: {
      canRedo: boolean;
      callable?: readonly string[];
      instructions?: string;
      tools?: Readonly<Record<string, string>>;
      readTools?: Readonly<Record<string, string>>;
    },
  ) => Promise<TurnReviewFeedback | null>;
  // Whether the turn review held a step it could not judge (`onFailure: "hold"`): the tool node then
  // runs nothing more and ends the round, so the caller hands the conversation over before any write.
  turnReviewHalted?: () => boolean;
  // Tools the host application runs in the browser (see ./client-tools.ts). A call to one suspends
  // the turn instead of running. Absent on every path but the client channel.
  clientToolNames?: ReadonlySet<string>;
  // The agent this turn runs as. What the graph writes is recorded with it, and what it reads of the
  // thread is that agent's view (./agent-view.ts). Absent, nothing is stamped or left out.
  agentId?: string;
  // The inbox's agent, whose messages with no agent on them are. The running one unless the caller
  // says otherwise.
  inboxAgentId?: string;
}

export type { RevisionInfo } from "./revision-calls";

export interface RevisionPlan {
  sourceTools: readonly string[];
  maxToolCalls: number;
  review: (
    turn: BaseMessage[],
    reply: string,
    info: RevisionInfo,
  ) => Promise<void>;
}

// What the retry of an unexplained silence got back: text for the customer, the declared silence,
// other tool calls (the turn goes on), or nothing again.
export type SilenceRetryOutcome = "answered" | "skip_reply" | "tools" | "empty";
export interface SilenceRetryInfo {
  outcome: SilenceRetryOutcome;
}

// The opening of the retry instruction, exported so a test can find it wherever it travels.
export const SILENCE_RETRY_MARK =
  "[Sistema] Este turno terminou sem mensagem para o cliente";

// The opening of the instruction after a reply carrying JSON, for the same reason.
export const JSON_REPLY_RETRY_MARK =
  "[Sistema] Não é possível enviar JSON ao cliente";

export const DEFAULT_MAX_TOOL_CALLS = 10;

// LangGraph counts super-steps, not tool calls, and defaults to 25, so an operator budget (1-50) could
// be unreachable: one round of tool call plus tool node is TWO steps, and the turn would die with
// `GraphRecursionError` after its tools had side effects, instead of ending at the budget with text.
// Sized to the budget: `2 * max` for the rounds, `+1` for the final answer, `+3` for entry and exit.
// Never below LangGraph's default, so a small budget keeps that room.
export function recursionLimitFor(maxToolCalls?: number): number {
  return Math.max(25, 2 * (maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS) + 4);
}

// The tools that take one target per call (one attribute, one scope of labels, one knowledge entry)
// and where a repeat writes nothing twice, so an observer may be asked for another (`nothingLeft`).
// A note is not one: a second one is there for the team to read.
const ONE_TARGET_PER_CALL: ReadonlySet<string> = new Set<
  NativeToolName | RagToolName
>(["set_custom_attribute", "set_labels", "suggest_kb_entry"]);

// Count tool executions since the last customer (Human) message: ToolMessages after the last
// HumanMessage in the history. One per tool call the model issued and we ran this turn.
function toolCallsSinceLastHuman(history: BaseMessage[]): number {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i]?.getType();
    if (t === "human") break;
    if (t === "tool" && !wasHandedBack(history[i] as BaseMessage)) count++;
  }
  return count;
}

// True when the model's most recent act was deciding NOT to answer through `skip_reply` (also how a
// follow-up says so), so the soft wrap-up ("Conclua agora: responda ao cliente") must not land on the
// round after it, which a small `maxToolCalls` crosses on that very round. The COUNT is left alone:
// the cap still has to bound a model that calls skip_reply in a loop.
function justDecidedToStaySilent(history: BaseMessage[]): boolean {
  return lastBatch(history).skipped;
}

// The turn's batches, newest first, each carrying what the decision needs, in ONE scan so the three
// questions cannot disagree about where a batch starts:
//   `skipped`: the model chose silence, which suppresses the wrap-up instruction;
//   `alone`: the decision is ALL it did, which makes the turn silent;
//   `caller`: the AI message that requested the batch, whose text is taken back out.
// `skipped` and `alone` differ on a PARALLEL batch, so they cannot be merged.
type Batch = { skipped: boolean; alone: boolean; caller: BaseMessage | null };

function turnBatches(history: BaseMessage[]): Batch[] {
  const out: Batch[] = [];
  let sawTool = false;
  let skipped = false;
  // A rule of the turn review refused a call in a LATER step (`isTurnRuleVeto`): the customer is
  // owed a reply from there on, so a `skip_reply` that ran before it no longer stands.
  let owedLater = false;
  let owedHere = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    const t = m?.getType();
    // NOTE: the turn starts at the last human message: a batch from an EARLIER turn is not this one's.
    if (t === "human") break;
    if (t === "tool") {
      // NOTE: the CONTIGUOUS batch, not the last message: a model can emit parallel calls (`skip_reply`
      // alongside `react_to_message`, the documented way to answer with a reaction alone), and which
      // result lands last is an ordering accident.
      sawTool = true;
      // NOTE: the ACK, not the name. A precondition on `skip_reply` returns a normal tool result under
      // that same name saying the call did NOT run; read by name, an operator's own guard would end the
      // turn with no text where the customer is waiting for one. `skipReplyRan` recognises our no-op
      // and nothing else, so anything unrecognised falls through to "answer them".
      if (skipReplyRan(m as Parameters<typeof skipReplyRan>[0])) skipped = true;
      if (m && isTurnRuleVeto(m)) owedHere = true;
      continue;
    }
    // NOTE: the batch ends at the AI message that requested it; anything before is an earlier round.
    if (sawTool) {
      out.push({
        skipped: skipped && !owedLater,
        alone: onlySkipped(m),
        caller: m ?? null,
      });
      // Also the redo of a reply a rule refused, which is the message that asked for this batch.
      owedLater ||= owedHere || (!!m && isTurnRuleVeto(m));
      owedHere = false;
      sawTool = false;
      skipped = false;
    }
  }
  return out;
}

function lastBatch(history: BaseMessage[]): Batch {
  return (
    turnBatches(history)[0] ?? { skipped: false, alone: false, caller: null }
  );
}

// Whether this turn decided silence on its own anywhere since the last human message (unlike
// `justDecidedToStaySilent`, which reads the last batch). A lone `skip_reply` does not END the turn:
// a prompt that forbids parallel calls with `skip_reply` named first would otherwise lose every step
// the operator asked for after the decision, and no prompt wording fixes that ordering. So the turn
// continues and the decision sticks: the wrap-up stays suppressed, the hard limit stops forcing an
// answer, and the final text is taken out in code. Read over the whole turn because the batch after
// the decision is the operator's `resolve_conversation`. ALONE is the scope: in a parallel batch a
// companion that failed gives the model something to change its mind about, so it may answer.
function decidedToStaySilentAlone(history: BaseMessage[]): boolean {
  return turnBatches(history).some((b) => b.skipped && b.alone);
}

// Every call the last assistant turn asked for already has its answer in this turn's history, so the
// tools step will produce nothing and the round after it sees exactly what this one saw. See the
// call site for why this is asked of the calls and not of the step's output.
function repeatsAnsweredCalls(history: BaseMessage[]): boolean {
  // No check on the message TYPE: only an assistant turn carries `tool_calls`, so anything else
  // falls out at the empty list below.
  const calls = (history.at(-1) as AIMessage | undefined)?.tool_calls ?? [];
  if (calls.length === 0) return false;
  // THIS TURN'S answers, and the bound is load-bearing: a call id is only unique within the
  // request that minted it, and a model that reuses one across turns (a stub reusing `call_attr`, a
  // provider numbering from zero) would otherwise look like it was repeating a call it never made here.
  const answered = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.getType() === "human") break;
    if (m?.getType() !== "tool") continue;
    const id = (m as { tool_call_id?: string }).tool_call_id;
    if (typeof id === "string") answered.add(id);
  }
  // NOTE: `every` is the claim being made (nothing new can come of this batch). `some` behaves the same
  // today, since a batch that mints a new id gets it run and the last message is then no longer this
  // assistant turn, but that rests on `ToolNode` skipping only the answered call rather than the step.
  return calls.every((c) => typeof c.id === "string" && answered.has(c.id));
}

// The repeated batch is taken OUT of the channel. `ToolNode` answered none of its calls (every id
// already had an answer, which is what the stall is), so it would stay as an assistant turn with
// unanswered `tool_call_id`s that `isEmptyAssistantTurn` keeps, and the next customer turn would hand
// OpenAI and Anthropic a history both refuse. Nothing is lost: it repeats a batch still in the history
// with its results, and text written beside it was never delivered.
function dropRepeatedBatch(history: BaseMessage[]): BaseMessage[] {
  const id = history.at(-1)?.id;
  return typeof id === "string" ? [new RemoveMessage({ id })] : [];
}

// The calls an assistant message asked for that no `ToolMessage` answers before the next assistant
// message. A turn killed between checkpointing the calls and running them (a deploy, a crash, the
// job deadline) leaves exactly this in the thread, and every later request is refused ("No tool
// output found for function call"), so the conversation is dead until a `/reset`. Read from
// `tool_calls`, the calls `ToolNode` would have run; a stalled repeat (see `repeatsAnsweredCalls`)
// is answered EARLIER in the turn, so the caller leaves the last message out when it is one.
function danglingToolCalls(messages: BaseMessage[]): Map<number, Set<string>> {
  const found = new Map<number, Set<string>>();
  messages.forEach((m, i) => {
    if (m.getType() !== "ai") return;
    const calls = (m as AIMessage).tool_calls ?? [];
    const answered = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (next?.getType() === "ai") break;
      const id = (next as { tool_call_id?: string }).tool_call_id;
      if (typeof id === "string") answered.add(id);
    }
    const missing = calls
      .map((c) => c.id)
      .filter(
        (id): id is string => typeof id === "string" && !answered.has(id),
      );
    if (missing.length > 0) found.set(i, new Set(missing));
  });
  return found;
}

// The Responses API items without the dropped calls. A `reasoning` item owns the items after it, up
// to the next one, and is refused without them ("provided without its required following item"),
// while an item it owns is refused without it; so a reasoning item goes exactly when everything it
// owned went, wherever it sits, and stays while any of its items stays.
function withoutDroppedItems(
  output: { type?: unknown; call_id?: unknown }[],
  isDropped: (id: unknown) => boolean,
): unknown[] {
  const kept: unknown[] = [];
  let reasoning: unknown = null;
  let owned: unknown[] = [];
  const flush = () => {
    if (reasoning !== null && owned.length > 0) kept.push(reasoning);
    kept.push(...owned);
    reasoning = null;
    owned = [];
  };
  for (const item of output) {
    if (item?.type === "reasoning") {
      flush();
      reasoning = item;
    } else if (!(item?.type === "function_call" && isDropped(item.call_id))) {
      owned.push(item);
    }
  }
  flush();
  return kept;
}

// The assistant message without the calls that never ran, replaced by ID so the repair lands in the
// thread. Dropped, not answered with a synthetic result, which the next round would read as a call
// that happened. Every copy a provider replays goes: `tool_calls`, the Chat Completions copy in
// `additional_kwargs`, and the Responses items in `response_metadata.output`, replayed VERBATIM by
// `@langchain/openai`, with the reasoning that led only to them. The message is stamped with how many
// went (see `onlySkipped`). Text beside the call and calls that did run stay; a message left with
// neither is what `isEmptyAssistantTurn` keeps out of the prompt, reasoning and all.
function withoutCalls(
  message: AIMessage,
  dropped: Set<string> | "all",
): AIMessage {
  const isDropped = (id: unknown) =>
    dropped === "all" || (typeof id === "string" && dropped.has(id));
  const toolCalls = (message.tool_calls ?? []).filter((c) => !isDropped(c.id));
  type Block = {
    type?: unknown;
    id?: unknown;
    index?: unknown;
    value?: Block;
  };
  // Anthropic's standard content wraps what it has no standard type for (an id-less `tool_use`, an
  // argument delta) in a `non_standard` block that its adapter unwraps when replaying.
  const inner = (b: Block): Block =>
    b.type === "non_standard" && b.value ? b.value : b;
  const droppedCall = (b: Block): boolean => {
    const block = inner(b);
    const isCall =
      block.type === "tool_use" ||
      block.type === "tool_call" ||
      block.type === "tool_call_chunk" ||
      block.type === "function_call";
    return isCall && isDropped(block.id);
  };
  const blocks = Array.isArray(message.content)
    ? (message.content as Block[])
    : null;
  // A streamed call's arguments arrive as `input_json_delta` blocks at the call's index, and go with
  // it. With no call left they all go, since the standard content can carry a call without the index
  // its delta keeps.
  const droppedIndexes = new Set(
    (blocks ?? []).filter(droppedCall).map((b) => inner(b).index),
  );
  const content = blocks
    ? (blocks.filter((b) => {
        const block = inner(b);
        const deltaGone =
          block.type === "input_json_delta" &&
          (toolCalls.length === 0 || droppedIndexes.has(block.index));
        return !droppedCall(b) && !deltaGone;
      }) as MessageContent)
    : message.content;
  const kwargs: Record<string, unknown> = { ...message.additional_kwargs };
  if (Array.isArray(kwargs.tool_calls)) {
    const kept = (kwargs.tool_calls as { id?: unknown }[]).filter(
      (c) => !isDropped(c?.id),
    );
    if (kept.length > 0) kwargs.tool_calls = kept;
    else delete kwargs.tool_calls;
  }
  const meta: Record<string, unknown> = { ...message.response_metadata };
  if (Array.isArray(meta.output)) {
    meta.output = withoutDroppedItems(
      meta.output as { type?: unknown; call_id?: unknown }[],
      isDropped,
    );
  }
  const count =
    dropped === "all" ? (message.tool_calls?.length ?? 0) : dropped.size;
  if (count > 0) Object.assign(kwargs, droppedCallsStamp(message, count));
  return new AIMessage({
    ...(typeof message.id === "string" ? { id: message.id } : {}),
    content,
    tool_calls: toolCalls,
    ...(message.invalid_tool_calls?.length
      ? { invalid_tool_calls: message.invalid_tool_calls }
      : {}),
    additional_kwargs: kwargs,
    response_metadata: meta,
    ...(message.usage_metadata
      ? { usage_metadata: message.usage_metadata }
      : {}),
    ...(message.name ? { name: message.name } : {}),
  });
}

// The history with every unanswered call taken out, and the replacements that write it back. No
// `REMOVE_ALL_MESSAGES`: like compaction, the repair names the messages it changes. A message with
// no id cannot be replaced and is left alone; the reducer gives every stored message one.
// `sensitiveNames`: a replacement of a step that asked for a sensitive tool keeps the mark, since
// the text the repair keeps beside the call can repeat its arguments, and the name it removes was the
// only sign of that on a call made before the tool was marked.
// `seen`: the same messages as the running agent receives them. A stalled repeat is the running
// agent's own, and an id another agent's call happens to share is not one.
function repairDanglingToolCalls(
  messages: BaseMessage[],
  sensitiveNames: ReadonlySet<string> = new Set(),
  seen: BaseMessage[] = messages,
): {
  messages: BaseMessage[];
  replacements: BaseMessage[];
  calls: number;
} {
  const stalled = repeatsAnsweredCalls(seen);
  const scope = stalled ? messages.slice(0, -1) : messages;
  const found = danglingToolCalls(scope);
  const repaired = [...messages];
  const replacements: BaseMessage[] = [];
  let calls = 0;
  for (const [i, dropped] of found) {
    const original = messages[i] as AIMessage;
    if (typeof original.id !== "string") continue;
    const replacement = withoutCalls(original, dropped);
    if (carriesSensitiveTool(original, sensitiveNames))
      markedSensitive(replacement);
    repaired[i] = replacement;
    replacements.push(replacement);
    calls += dropped.size;
  }
  return { messages: repaired, replacements, calls };
}

// The turn still has to end: what stops a model that answers every round with the same lone
// `skip_reply` is the SECOND one, since asked again after deciding alone it did nothing new. The
// budget bounds it too, but later and through a path built for another purpose. A parallel batch
// followed by a lone `skip_reply` costs one round more, and that round is where the operator's
// remaining step runs.
function reaffirmedSilenceAlone(history: BaseMessage[]): boolean {
  const [last, previous] = turnBatches(history);
  return (
    last?.skipped === true &&
    last.alone &&
    previous?.skipped === true &&
    previous.alone
  );
}

// Whether the decision was the whole of what the model did, read off the CALLS, not their results.
// A tool can decline through an ordinary success result (business refusals must not use `toolFailure`,
// per `failure.ts`: `react_to_message` on a reaction, `send_image` on a disallowed host), and telling
// those apart would need a per-tool "did nothing" contract every future tool would silently fail to
// join. So, like `actedOnTheWorld`, a batch that called ANYTHING else gave the model unseen
// information and it decides again. The cost: `react_to_message` + `skip_reply` takes one more round,
// where a reaction that did not happen lets the model answer the customer.
function onlySkipped(caller: BaseMessage | undefined): boolean {
  const ai = caller as AIMessage | undefined;
  const calls = ai?.tool_calls ?? [];
  // NOTE: invalid calls count as companions. A provider can emit a good `skip_reply` beside a call
  // whose arguments do not parse, which LangChain files under `invalid_tool_calls`; reading
  // `tool_calls` alone would end the turn and deny the model the round where it sees the failure.
  if ((ai?.invalid_tool_calls?.length ?? 0) > 0) return false;
  // NOTE: and so do calls the dangling-call repair took out: the batch was parallel when the model
  // wrote it, and its companion never running is something the model may answer about.
  if (droppedCallCount(caller) > 0) return false;
  return calls.length > 0 && calls.every((c) => c.name === SKIP_REPLY_TOOL);
}

// The message's blocks with the TEXT taken out and everything else left alone. A string collapses to
// an empty list (there was nothing but text in it); an array keeps every block that is not text,
// which is what carries Anthropic's signed `thinking` / `redacted_thinking` through unchanged.
function textlessContent(content: MessageContent): MessageContent {
  if (!Array.isArray(content)) return [];
  // NOTE: every block `contentToText` reads is text, whatever its type (`output_text` from an
  // OpenAI-compatible adapter): the delivery reads them all, so all of them go. A signed thinking
  // block carries no `text` and stays.
  return content.filter(
    (b) =>
      typeof b !== "string" &&
      (b as { type?: unknown }).type !== "text" &&
      !(b && typeof b === "object" && "text" in b),
  ) as MessageContent;
}

// ...and the raw provider output, because `@langchain/openai` replays the Responses API's `output`
// array from `response_metadata`, so blanking `content` alone would still hand the narration back.
// Only the PART type decides: `function_call` carries arguments as a string and `reasoning` carries
// `reasoning_text` parts, so a check on the ITEM type would be a condition no fixture can tell from
// its absence. An adapter that keeps no `output` array pays nothing.
function textlessResponseMetadata(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const output = meta?.output;
  if (!meta || !Array.isArray(output)) return meta;
  const rewritten = output.flatMap((item) => {
    const it = item as { content?: unknown };
    if (!Array.isArray(it?.content)) return [item];
    const before = it.content as unknown[];
    const after = before.filter(
      (part) =>
        (part as { type?: unknown })?.type !== "output_text" &&
        (part as { type?: unknown })?.type !== "text",
    );
    // NOTE: an item that was nothing but text goes with it: left with an empty content array, the
    // replay is rejected like Anthropic's empty text block, and the round a companion bought fails.
    // Dropped only when the filter emptied it; an item that arrived empty is the provider's own.
    if (before.length > 0 && after.length === 0) return [];
    return [{ ...(item as object), content: after }];
  });
  return { ...meta, output: rewritten };
}

// The last word of a silent turn, taken out here instead of being the model's to withhold: the turn
// does not end ON the decision, so the posted message is whatever the model wrote in the round after.
// Removes the TEXT, as `silenceNarration` does: `thinking` blocks are signed protocol data, and usage
// is what the turn is billed by. It carries no calls either: the message it is handed ends the turn,
// so a call on it (one a provider returned to an agent with no tools) never ran, and every copy of it
// goes through `withoutCalls`, since a call left without its result is refused on the next turn.
function withoutText(message: BaseMessage): BaseMessage {
  const ai = withoutCalls(message as AIMessage, "all");
  return new AIMessage({
    ...(typeof ai.id === "string" ? { id: ai.id } : {}),
    content: textlessContent(ai.content),
    additional_kwargs: ai.additional_kwargs,
    response_metadata: textlessResponseMetadata(ai.response_metadata),
    ...(ai.usage_metadata ? { usage_metadata: ai.usage_metadata } : {}),
    ...(ai.name ? { name: ai.name } : {}),
  });
}

// What the model wrote beside the decision, taken back out. Text in the message that calls
// `skip_reply` is never delivered (the runtime posts the LAST assistant message), so left in the
// channel it is a sentence the customer never saw that the next turn reads as told: the false memory
// `refused-turn.ts` prevents. Scoped to the decision: a preamble beside an ordinary call may be leaned
// on by the reply. Replaced by ID with everything but the content carried: the tool calls, since an
// orphaned `tool_call_id` is a provider error, and the metadata, since a rebuild drops usage and
// response fields. No "already empty" shortcut: that branch would be a condition no test could see.
function silenceNarration(history: BaseMessage[]): BaseMessage[] {
  const { caller } = lastBatch(history);
  if (!caller || typeof caller.id !== "string") return [];
  return [textlessCopy(caller as AIMessage, caller.id)];
}

// An assistant message with its text taken out and everything else carried, replacing it by `id`.
function textlessCopy(ai: AIMessage, id: string): AIMessage {
  return new AIMessage({
    id,
    // NOTE: a block list without the text, never `""` and never a blanket `[]`. Not `""`: this
    // message keeps its tool calls, so `isEmptyAssistantTurn` leaves it in the prompt, and
    // `@langchain/anthropic` renders a string as a text block Anthropic refuses when empty. Not `[]`:
    // Anthropic's signed `thinking`/`redacted_thinking` must be replayed unchanged before the tool
    // result they precede, or the next round fails at the provider.
    content: textlessContent(ai.content),
    tool_calls: ai.tool_calls ?? [],
    // NOTE: Carried like the valid ones: they are part of what the model asked for, and a rebuild that
    // dropped them would erase the record of a call that failed to parse.
    ...(ai.invalid_tool_calls?.length
      ? { invalid_tool_calls: ai.invalid_tool_calls }
      : {}),
    additional_kwargs: ai.additional_kwargs,
    response_metadata: textlessResponseMetadata(ai.response_metadata),
    ...(ai.usage_metadata ? { usage_metadata: ai.usage_metadata } : {}),
    ...(ai.name ? { name: ai.name } : {}),
  });
}

// The reply `replyWrittenThisTurn` would recover, taken out of the thread once a factual-grounding
// revise replaced it, so the refused draft is neither delivered nor read by the next turn as said.
// A batch's results in the order the model wrote its calls: answers for the calls set aside (a veto,
// a refused revision call, a contradicted handoff) and the results of the calls that ran. A call
// with no id is answered with `""`, so its result is found by name, and a list built as "set aside
// first, then ran" would hand an admitted call the veto of its namesake (`pairedResults`). Anything
// left unmatched keeps its place at the end.
function inCallOrder(
  state: { messages: BaseMessage[] },
  ranView: { messages: BaseMessage[] },
  aside: readonly BaseMessage[],
  results: readonly BaseMessage[],
): BaseMessage[] {
  const calls =
    (state.messages.at(-1) as AIMessage | undefined)?.tool_calls ?? [];
  const ranCalls =
    (ranView.messages.at(-1) as AIMessage | undefined)?.tool_calls ?? [];
  const pools = { aside: [...aside], ran: [...results] };
  const out: BaseMessage[] = [];
  for (const c of calls) {
    const pool = ranCalls.includes(c) ? pools.ran : pools.aside;
    const answers = (m: BaseMessage, byName: boolean) => {
      if (m.getType() !== "tool") return false;
      const r = m as ToolMessage;
      if (!c.id) return !r.tool_call_id && r.name === c.name;
      return r.tool_call_id === c.id && (!byName || r.name === c.name);
    };
    // By id and name first: the answers set aside are pooled by kind of refusal, so a repeated id
    // alone could hand a call another call's answer.
    let k = pool.findIndex((m) => answers(m, true));
    if (k < 0) k = pool.findIndex((m) => answers(m, false));
    if (k >= 0) out.push(...pool.splice(k, 1));
  }
  return [...out, ...pools.aside, ...pools.ran];
}

// The thread as the reducer will leave it once `replaced` is returned: each replacement takes the
// place of the message with its id.
function withReplaced(
  messages: BaseMessage[],
  replaced: readonly BaseMessage[],
): BaseMessage[] {
  if (replaced.length === 0) return messages;
  const byId = new Map(replaced.map((m) => [m.id, m]));
  return messages.map((m) => (m.id && byId.get(m.id)) || m);
}

function recoveredDraftRemoved(messages: BaseMessage[]): BaseMessage[] {
  const draft = recoveredDraftOf(messages);
  return draft ? [draft.textless] : [];
}

// The message whose text the recovery would deliver, with the copy that replaces it once that text
// is not what the customer receives. Null when the turn has no recovered reply or the message has no
// id the reducer could replace it by.
export function recoveredDraftOf(
  messages: BaseMessage[],
): { original: AIMessage; textless: AIMessage } | null {
  const m = recoveredReplyMessage(messages);
  return m && typeof m.id === "string"
    ? { original: m, textless: textlessCopy(m, m.id) }
    : null;
}

// Providers whose adapter re-serializes their own non-text blocks. `@langchain/openai` filters an
// assistant message to text blocks, so an Anthropic `thinking` block sent to OpenAI after a provider
// switch or fallback arrives as `content: []` and is refused, stopping the thread. So a turn is kept
// only when its block came from a member AND every model that can receive it is that provider;
// otherwise it is dropped, which costs context and never breaks a thread. A provider added to
// `models.ts` does not join by default: membership is earned by reading how its adapter builds an
// assistant message from a `content` array.
const REPLAYS_OWN_BLOCKS: ReadonlySet<string> = new Set(["anthropic"]);

// Providers that take a system message AFTER the history and keep it there, read by the tool budget's
// wrap-up, the one system message the node sends anywhere but first. Membership is earned by what the
// vendor accepts: `openai` keeps it in place on both adapter paths (sent as `developer` on GPT-5), the
// cache still reads, and it ignores `baseURL` so it points nowhere else. The Google and Anthropic
// adapters throw on it; `openai-compatible` and `openrouter` reach servers whose rules are unknown, so
// for them the instruction stays in the prompt.
const LATE_SYSTEM_MESSAGE: ReadonlySet<string> = new Set(["openai"]);

// An assistant turn that said nothing and did nothing (the terminal marker, or the empty message a
// model returns when told to produce none), dropped from what the model is SENT, never from the
// channel, where the marker keeps `lastAssistantText` reading "" rather than the skip tool's ack.
// Kept, it breaks Anthropic, which refuses an empty text block. A message with tool_calls is never
// this (removing it orphans every `tool_call_id` after it). One with only `invalid_tool_calls` is: no
// `ToolMessage` ever answers it and `@langchain/openai` replays the raw calls, so keeping it gets every
// later turn rejected. Non-text blocks (signed `thinking`) are output, not absence, and are kept only
// where they survive the trip (see `REPLAYS_OWN_BLOCKS`).
function isEmptyAssistantTurn(
  m: BaseMessage,
  destinations: ReadonlySet<string>,
): boolean {
  if (m.getType() !== "ai") return false;
  const ai = m as AIMessage;
  if ((ai.tool_calls?.length ?? 0) > 0) return false;
  if (Array.isArray(ai.content) && textlessContent(ai.content).length > 0) {
    const origin = ai.response_metadata?.model_provider;
    const survives =
      typeof origin === "string" &&
      REPLAYS_OWN_BLOCKS.has(origin) &&
      destinations.size > 0 &&
      [...destinations].every((d) => d === origin);
    if (survives) return false;
  }
  return contentToText(ai.content).trim() === "";
}

// Applies the per-agent history ceiling, if there is one. Best-effort: trimming must never cost a
// customer their answer, so a throw falls back to the full history. Counted AS SENT: with dates on,
// each person's message carries a date prefix that dominates a history of short messages, so counting
// stored text would let a ceiling set against the provider's limit pass about twice that. The window
// still keeps the STORED messages; the date is rendered on the way out.
function applyHistoryCeiling(
  full: BaseMessage[],
  maxHistoryTokens: number | null | undefined,
  onHistoryTrim: BuildAgentGraphParams["onHistoryTrim"],
  historyDates?: { timezone: string } | null,
): BaseMessage[] {
  if (!maxHistoryTokens) return full;
  try {
    const count = historyDates
      ? (m: BaseMessage) =>
          countMessageTokens(
            datedHistory([m], historyDates.timezone)[0] as BaseMessage,
          )
      : countMessageTokens;
    const window = selectHistoryWindow(full, maxHistoryTokens, count);
    if (window.dropped > 0) {
      onHistoryTrim?.({
        kept: window.kept.length,
        dropped: window.dropped,
        tokens: window.tokens,
      });
    }
    return window.kept;
  } catch (err) {
    logger.warn({ err }, "history ceiling: trim failed, sending full history");
    return full;
  }
}

export function buildAgentGraph({
  model,
  systemPrompt,
  checkpointer,
  tools,
  maxToolCalls,
  onToolLimit,
  onModelRetry,
  onModelPermitWait,
  modelPriority,
  primary,
  fallback,
  onModelFallback,
  onModelFallbackFailed,
  maxHistoryTokens,
  historyDates,
  onHistoryTrim,
  onHistoryRead,
  onThreadRead,
  onDanglingToolCalls,
  onUnansweredInputs,
  onContradictedHandoff,
  stillWanted,
  noReplyChannel,
  noEffectCount,
  answerSent,
  spokenNotice,
  standingNotices,
  primaryDeadlineMs,
  signal: jobSignal,
  retrySilence,
  onSilenceRetry,
  allowJsonReply = false,
  onJsonHeldBack,
  reviewReply,
  revisionPlan,
  onReplyRevised,
  onUnwrittenReplacements,
  recoversReply,
  reviewCall,
  reviewsCall,
  reviewTurnReply,
  turnReviewHalted,
  clientToolNames,
  agentId,
  inboxAgentId = agentId,
}: BuildAgentGraphParams) {
  // The thread as the running agent receives it (./agent-view.ts): what every model, reviewer and
  // tool of this turn reads. Only what the nodes return is written, and that names the thread's own
  // messages, never a copy of the view.
  const viewed = (messages: BaseMessage[]): BaseMessage[] =>
    agentId === undefined || inboxAgentId === undefined
      ? messages
      : agentView(messages, { agentId, inboxAgentId });
  const hasTools = !!tools && tools.length > 0;
  // A final answer carrying JSON the agent may not send. Not one that also calls: its text is not the
  // reply, the round after the calls writes that. With no tools bound there is no such round, and a
  // call a provider returns anyway ends the turn, so its text is the final answer.
  const heldJson = (m: BaseMessage): boolean =>
    !allowJsonReply &&
    (((m as AIMessage).tool_calls?.length ?? 0) === 0 || !hasTools) &&
    writesJson(contentToText(m.content));
  // The reply written beside an earlier call, as delivery would recover it.
  const recoverable = (messages: BaseMessage[]): string =>
    replyWrittenThisTurn(messages, { blockJson: !allowJsonReply });
  // Each draft held back is reported once, by message id, however many readers ask about it.
  const reportedJson = new Set<string>();
  const reportJsonHeld = (m: BaseMessage) => {
    if (m.id) {
      if (reportedJson.has(m.id)) return;
      reportedJson.add(m.id);
    }
    logger.warn("graph: a reply carrying JSON was held back from the customer");
    onJsonHeldBack?.(contentToText(m.content));
  };
  // The draft written beside an earlier call that the recovery would deliver, when it carries JSON
  // the agent may not send: reported, and its copy without the text (`markedJsonHeld`) kept in
  // `held` to take its place in the thread. It was never sent, so the next turn must not read it as
  // said, and the mark keeps an older draft from being recovered in its place. Asked only where a
  // recovery is actually attempted: the turn ends with nothing written, or the silence retry is
  // weighed, so a draft a later answer superseded is no hold-back.
  const holdJsonDraft = (
    view: BaseMessage[],
    held: Map<string, BaseMessage>,
  ): BaseMessage | null => {
    if (allowJsonReply || !recoversReply?.()) return null;
    const m = recoveredReplyMessage(view, true);
    if (!m || !writesJson(contentToText(m.content))) return null;
    reportJsonHeld(m);
    if (typeof m.id !== "string") return null;
    const copy = held.get(m.id) ?? markedJsonHeld(textlessCopy(m, m.id));
    held.set(m.id, copy);
    return copy;
  };
  // The final answer as it may go out: JSON the agent may not send and filler (`—`) are the empty
  // answer for every reader, retried like one, recovered over like one, never delivered. JSON first,
  // since a cut object (`{"`) is filler too and would go unreported.
  const deliverable = (m: BaseMessage): BaseMessage => {
    if (heldJson(m)) {
      reportJsonHeld(m);
      return withoutText(m);
    }
    return fillerOnly(m) ? withoutText(m) : m;
  };
  // What the turn review judges against: the instructions this graph gave the model for the step
  // (its system prompt, MCP server instructions included, the spoken-reply notice of that round and
  // the turn's standing notices, such as a document waiting on approval), not only the agent's stored
  // prompt. Set again on every model call (`stepInstructions`). The budget wrap-ups are left out:
  // they pace the turn, they are not rules a step can break.
  const stepInstructions = (notice: readonly string[]) =>
    [systemPrompt, ...notice, ...(standingNotices ?? [])]
      .filter((t) => t.trim())
      .join("\n\n");
  let reviewInstructions = stepInstructions([]);
  let reviewInstructionsThisRound = reviewInstructions;
  // The tools the round that wrote the reply could call, when the tool-call limit left fewer.
  let reviewCallable: readonly string[] | undefined;
  // The tools this graph binds, each as the model reads it: what the operator wrote on a tool
  // reaches the reviewer through the very text the agent got, and a tool left out is not described.
  // Built only when a review can read them. The read-only tools are described too, apart: never
  // reviewed (the exemption is at the tool node), but their notes are rules all the same.
  const described = (readOnly: boolean): Record<string, string> =>
    reviewCall || reviewTurnReply
      ? Object.fromEntries(
          (tools ?? [])
            .filter((t) => isReadOnlyTool(t) === readOnly)
            .map((t) => [t.name, boundToolDescription(t)]),
        )
      : {};
  const reviewTools = described(false);
  const reviewReadTools = described(true);
  const llm = hasTools ? (model.bindTools?.(tools) ?? model) : model;
  // Bound to the SAME toolset, or the fallback would answer a question the primary was asked
  // with tools it cannot call; the tool-call budget below counts calls, not models.
  const fallbackLlm =
    fallback && hasTools
      ? (fallback.model.bindTools?.(tools) ?? fallback.model)
      : fallback?.model;
  const max = maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  // A toolset other than the turn's, asked by the factual-grounding rewrite.
  type Bound = { primary: typeof llm; fallback?: typeof llm };

  // Every model that can receive this turn's history, not just the one that starts it: the
  // fallback takes over mid-invocation and is handed the same array, so a turn kept for the primary
  // alone would reach the second vendor unrenderable. See `isEmptyAssistantTurn`.
  const destinations: ReadonlySet<string> = new Set(
    [primary.provider, fallback?.provider].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    ),
  );
  // EVERY destination, for the same reason as above: the fallback is handed the same messages.
  const lateSystemAccepted =
    destinations.size > 0 &&
    [...destinations].every((d) => LATE_SYSTEM_MESSAGE.has(d));

  // Once the fallback has the turn, it keeps it. A tool call routes back through this node, and
  // asking the failing primary again every round would add a warn and up to its full deadline PER
  // ROUND, defeating the fallback's point. A closure, not a state channel: this graph is built inside
  // the turn and invoked once, so the variable IS "this invocation", while graph state would persist
  // through the checkpointer and demote the primary for every later turn on the conversation.
  let fallbackHasTheTurn = false;
  // Whether the failure that handed the fallback the turn would repeat: when it would not, a later
  // round's fallback failing for its own account does not end the job, since the next attempt asks the
  // primary again.
  let primaryFailsUntilAccountFixed = false;

  // Once per turn, by the same closure argument. The cap is one EVENT whose handlers write an
  // operator line and can page, but it can be reached twice: a parallel batch with `skip_reply` is not
  // terminal and `skip_reply` stays bound at the cap, so the reaffirmation round re-enters the terminal
  // branch and would report it again with a bigger count.
  let toolLimitReported = false;
  // Once per turn, by the same closure argument: the silence retry runs at most once in this
  // invocation, however many rounds follow it.
  let silenceRetried = false;
  // Same closure argument: the factual-grounding revision runs at most once per invocation.
  let replyRevised = false;
  // The rewrite in progress, across the rounds its calls take: set when a note comes back, cleared on
  // the answer that ends it. `admitted` is the call ids the tool node may run from the latest round.
  let revision: {
    note: string;
    feedback: string;
    // The message the data follows, fixed on the rewrite's first round: a later round keeps the data
    // before the calls the rewrite made, as the model first read it.
    anchor?: string | null;
    plan: RevisionPlan | null;
    tools: StructuredToolInterface[];
    attempts: number;
    admitted: Set<string>;
    info: RevisionInfo;
  } | null = null;
  const reportToolLimit = (info: {
    maxToolCalls: number;
    toolCalls: number;
  }) => {
    if (toolLimitReported) return;
    toolLimitReported = true;
    onToolLimit?.(info);
  };

  // The replacements the running agent node has decided so far, read by its failure path.
  let unwritten: () => BaseMessage[] = () => [];
  // Whether a model answer of the running node asked for a sensitive tool, in any form (an unparsed
  // call in `invalid_tool_calls` included). A review can refuse that draft and keep only a redo or a
  // rewrite that names no tool, whose text can still repeat the arguments: every assistant message
  // the node writes then keeps the mark (`markingSensitiveCalls`).
  let nodeAskedSensitive = false;
  const agentNodeBody = async (state: typeof MessagesAnnotation.State) => {
    // Exactly one system message, and it must be first: prepend the configured prompt and drop
    // any that leaked into the history (a nudge persisted as a SystemMessage). Google rejects a second
    // one ("System messages are only permitted as the first passed message"). The one exception is
    // sent, never persisted, and only where it is accepted: see `LATE_SYSTEM_MESSAGE`.
    const full = state.messages.filter(
      (m) => m.getType() !== "system" && !isEmptyAssistantTurn(m, destinations),
    );

    // Bound the history BEFORE the tool-call budget below, so both read the same window. The
    // window always keeps the last human message and everything after it, so the tool count is not
    // affected by the trim; this ordering is about the two never disagreeing.
    const history = applyHistoryCeiling(
      full,
      maxHistoryTokens,
      onHistoryTrim,
      historyDates,
    );
    onHistoryRead?.(history);

    // Tool-call budget for this turn. Hard limit reached: invoke the RAW model (no tools bound),
    // so the response carries no tool_calls and toolsCondition routes to END. Approaching it (N-2):
    // append a "wrap up" instruction but keep tools available for the imprescindible case.
    const toolCalls = hasTools ? toolCallsSinceLastHuman(history) : 0;
    const hardLimit = hasTools && toolCalls >= max;
    const staySilent = hasTools && justDecidedToStaySilent(history);
    // The decision, taken alone, for the REST of the turn (see the function).
    const silentTurn = hasTools && decidedToStaySilentAlone(history);
    // Only the message that ends the turn, the one carrying no calls: a message still requesting
    // tools is not what the runtime posts, and a preamble beside an ordinary call is left alone (the
    // same line `silenceNarration` draws). `narration` covers the text beside the decision itself.
    const silenced = (m: BaseMessage): BaseMessage =>
      silentTurn && ((m as AIMessage).tool_calls?.length ?? 0) === 0
        ? withoutText(m)
        : m;
    // The decision sticks without ending the turn: `silentTurn` keeps the wrap-up suppressed,
    // stops the hard limit forcing an answer, and takes the final text out in code. The count is
    // untouched, which bounds a model looping on `skip_reply`: at the budget the raw model runs with
    // no tools, so `toolsCondition` routes to END. The narration is blanked the moment the decision is
    // seen: on a PARALLEL batch the calling message is not the end of the turn, and a companion's
    // extra round would leave it standing. Undelivered either way: the runtime posts the LAST message.
    const narration = staySilent ? silenceNarration(history) : [];
    // The drafts this round held back for carrying JSON (`holdJsonDraft`), by id, and an update's
    // removals with them in place: the held copy wins over any other copy of the same draft.
    const heldDrafts = new Map<string, BaseMessage>();
    const withHeld = (removed: readonly BaseMessage[]): BaseMessage[] => [
      ...removed.filter(
        (m) => typeof m.id !== "string" || !heldDrafts.has(m.id),
      ),
      ...heldDrafts.values(),
    ];
    // The recovered drafts a review refused this round, each as the copy that takes its place.
    let draftRemoved: BaseMessage[] = [];
    unwritten = () => withHeld(draftRemoved);
    // The reviewer reads the thread the call reviews read, not the window the model got: `view` starts
    // with `history`, a suffix of `full`, so the trimmed front goes back ahead of it, and the customer
    // messages of the turn (`customerTurn`) come from the same untrimmed thread for both reviews.
    const dropped = full.length - history.length;
    const reviewed = (view: BaseMessage[]) =>
      dropped > 0 ? [...full.filter((_, i) => i < dropped), ...view] : view;
    // The turn review of the text headed for delivery, the one place it is asked. Every path that
    // can leave a reply for the runtime ends here exactly once with its final text: the final
    // answer, a silence retry and a redo (the loop below, `canRedo`), the draft the runtime recovers
    // beside an earlier call (the loop, and the stall exit with no redo), and a factual-grounding
    // rewrite (`askRevision`, no redo). With no redo, a flagged text meets the gate's fallback. The
    // fallback itself is the operator's own text and is not reviewed.
    // `thisRound`: the text is the answer of this round, or of its redo (bound the same), so the
    // round's tools and limit apply. A draft recovered from an earlier call and a rewrite were not.
    const reviewHeadedOut = async (
      view: BaseMessage[],
      text: string,
      canRedo: boolean,
      thisRound = false,
      // Where the turn would end with no reply at all, the review is asked with the empty text too:
      // a rule that sent the reply back does not let its redo end in silence.
      orSilence = false,
      // The tools the call that wrote the text was bound with, when they are not the round's: a
      // grounding rewrite's sources, or none.
      callable?: readonly string[],
    ): Promise<TurnReviewFeedback | null> =>
      reviewTurnReply && !noReplyChannel && !silentTurn && (text || orSilence)
        ? reviewTurnReply(reviewed(view), text, {
            canRedo,
            ...(callable
              ? { callable }
              : thisRound && reviewCallable
                ? { callable: reviewCallable }
                : {}),
            instructions: thisRound
              ? reviewInstructionsThisRound
              : reviewInstructions,
            tools: reviewTools,
            readTools: reviewReadTools,
          })
        : null;
    // The turn ends where the information ends, in three cases. A lone `skip_reply` asked for
    // again right after one adds nothing a further round could act on (see `reaffirmedSilenceAlone`).
    // A turn that decided silence alone and spent its budget can neither act nor speak, so a model call
    // would only buy text this path blanks. And the stall: `ToolNode` skips a call whose id already has
    // an answer, so a verbatim repeat gets no result and is asked again forever (the budget counts
    // RESULTS). Asked of the CALLS, not the step's output: an empty step still leaves the model free to
    // reply, which a `/reset` landing mid-turn relies on.
    const stalled = repeatsAnsweredCalls(history);
    if (
      stalled ||
      reaffirmedSilenceAlone(history) ||
      (silentTurn && hardLimit)
    ) {
      if (hardLimit) reportToolLimit({ maxToolCalls: max, toolCalls });
      // A JSON draft is held back before the review is asked, so a review that flags the silence
      // or throws still leaves its line.
      holdJsonDraft(history, heldDrafts);
      // Every reader of this exit reads the thread without the held draft.
      const seen = withReplaced(history, withHeld([]));
      // The turn review of that same recovered reply, first: with no model call left to redo it, a
      // flagged one meets the fallback, and its draft leaves the thread.
      const turnFlagged = !!(await reviewHeadedOut(
        seen,
        recoversReply?.() ? customerFacingReply(recoverable(seen)).text : "",
        false,
        false,
        true,
      ));
      if (turnFlagged) draftRemoved = recoveredDraftRemoved(seen);
      // The reply the runtime may still recover from beside an earlier call, reviewed here too: with
      // no model call left to rewrite it, a revise reads as an empty rewrite.
      const recovered =
        !turnFlagged &&
        reviewReply &&
        !replyRevised &&
        !noReplyChannel &&
        !silentTurn &&
        recoversReply?.()
          ? customerFacingReply(recoverable(seen)).text
          : "";
      if (reviewReply && recovered) {
        const note = await reviewReply(seen, recovered);
        if (note) {
          replyRevised = true;
          draftRemoved = recoveredDraftRemoved(seen);
          onReplyRevised?.("");
        }
      }
      // A rewrite that stalls here ends with nothing written, which sends the Output template.
      if (revision) {
        const r = revision;
        revision = null;
        await r.plan?.review(seen, "", r.info);
        onReplyRevised?.("");
      }
      return {
        messages: [
          ...narration,
          ...withHeld(draftRemoved),
          ...(stalled ? dropRepeatedBatch(history) : []),
          new AIMessage(""),
        ],
      };
    }
    // `staySilent` is needed here: on a PARALLEL batch there IS a round after the decision, and
    // "Conclua agora: responda ao cliente" is the exact opposite of what the model just chose.
    const softLimit =
      hasTools &&
      !hardLimit &&
      !staySilent &&
      // NOTE: and for the rest of a turn that decided silence alone: the decision still stands two
      // rounds later, and the wrap-up would be arguing with it.
      !silentTurn &&
      toolCalls >= Math.max(1, max - 2);

    // On an observation the budget is the same, but the sentence after it says what the turn can
    // still do: the wrap-up exists to land the turn, and an instruction the frame forbids is one the
    // model has to argue with first.
    const wrapUpText = noReplyChannel
      ? `[Sistema] Você já usou ${toolCalls} de ${max} ferramentas permitidas neste turno. Conclua agora: se ainda falta registrar algo, use a última ferramenta; se não, encerre sem escrever nada.`
      : `[Sistema] Você já usou ${toolCalls} de ${max} ferramentas permitidas neste turno. Conclua agora: responda ao cliente com as informações que já tem. Só use outra ferramenta se for absolutamente imprescindível.`;
    // The hard-limit round runs with no tools, so the wrap-up's "use another tool if imprescindible"
    // is no longer true there; without its own instruction a model mid-plan writes its next step as
    // text, and that text is the reply. No handoff is offered: no tool can perform it on this call.
    // A turn that just chose silence keeps `skip_reply` on this round and is left as it was.
    // A turn that still owes its answer writes it as text, which its caller files (job.ts).
    const capText = noReplyChannel
      ? answerSent && !answerSent()
        ? `[Sistema] Você usou as ${max} ferramentas permitidas neste turno e não há mais ferramentas disponíveis. Escreva agora, como texto, a resposta à equipe com as informações que já tem.`
        : `[Sistema] Você usou as ${max} ferramentas permitidas neste turno e não há mais ferramentas disponíveis. Encerre sem escrever nada.`
      : `[Sistema] Você usou as ${max} ferramentas permitidas neste turno e não há mais ferramentas disponíveis. Sua próxima mensagem vai ao cliente exatamente como você escrever: responda com as informações que já tem e, se faltar algo, diga ao cliente o que falta.`;
    const toldOfCap = hardLimit && !staySilent;
    // The spoken-reply notice rides with the wrap-up, first. Only the callers that deliver a reply
    // which can be spoken pass one, so an observation never carries it.
    const noticeText = spokenNotice?.()?.trim();
    const notice = noticeText ? [noticeText] : [];
    reviewInstructions = stepInstructions(notice);
    // The limit's instruction is one this round's text is judged with: it told the model to answer
    // as is. A draft recovered from an earlier round was written without it.
    reviewInstructionsThisRound = stepInstructions([
      ...notice,
      ...(toldOfCap ? [capText] : []),
    ]);
    const lateTexts = [
      ...notice,
      ...(standingNotices ?? []),
      ...(softLimit ? [wrapUpText] : []),
      ...(toldOfCap ? [capText] : []),
    ];
    // The wrap-up travels after the history where every destination takes a system message
    // there, inside the system prompt elsewhere, and in a human message never. After the history keeps
    // the cached prefix: a line appended to the system prompt changes the prefix at the first message,
    // and the round pays a cache WRITE on the whole prompt where a read was available. A SYSTEM message
    // keeps it an instruction: a customer can type "[Sistema] ..." but cannot forge the role, and a
    // real instruction in a human message would teach the model to obey the customer's copy.
    const prompt = lateSystemAccepted
      ? systemPrompt
      : [systemPrompt, ...lateTexts].join("\n\n");
    const wrapUp = lateSystemAccepted
      ? lateTexts.map((t) => new SystemMessage(t))
      : [];
    if (hardLimit) {
      reportToolLimit({ maxToolCalls: max, toolCalls });
    }
    // The hard limit must not talk a decision out of itself. Its path invokes the model with no
    // tools to force a text answer, and a parallel batch with `skip_reply` is not terminal, so a model
    // that chose silence could be made to write. So the budget keeps `skip_reply` alone bound: the
    // model sees the companion's result and either reaffirms silence (terminal, so no loop) or answers,
    // which the customer needs when the companion failed. A turn that decided silence ALONE takes no
    // tools and already returned above, which is why no `!silentTurn` term is needed here.
    const silenceOnly =
      hardLimit && staySilent
        ? (tools ?? []).filter((t) => t.name === SKIP_REPLY_TOOL)
        : [];
    // The reviewer is told the round's tools when the limit took them away.
    reviewCallable = hardLimit ? silenceOnly.map((t) => t.name) : undefined;
    // What the HARD LIMIT invokes: the raw model, or the raw model with only that one tool bound.
    const capped =
      silenceOnly.length > 0
        ? (model.bindTools?.(silenceOnly) ?? model)
        : model;
    const cappedFallback =
      fallback && silenceOnly.length > 0
        ? (fallback.model.bindTools?.(silenceOnly) ?? fallback.model)
        : fallback?.model;

    // SENT without the narration, not merely persisted without it: the blanking above is a
    // reducer update that lands AFTER this call, so a parallel batch's extra round would reach the model
    // still carrying the sentence the customer never received, for it to lean on or repeat.
    const sent = narration.length
      ? history.map((m) => narration.find((n) => n.id === m.id) ?? m)
      : history;
    // Dated on the way out; the window above already counted each message with its date.
    // ...and with the agent's own quotes shown as a customer's are (./quote.ts).
    const shown = quotedHistory(
      historyDates ? datedHistory(sent, historyDates.timezone) : sent,
    );
    const messages = [new SystemMessage(prompt), ...shown, ...wrapUp];
    // The SAME question, to the other provider, when there is one. Same messages and same prompt:
    // this is not a second, cheaper attempt, it is the attempt the customer is waiting for.
    const secondFor = (msgs: BaseMessage[], bound?: Bound) =>
      fallback && fallbackLlm
        ? {
            labels: { provider: fallback.provider, model: fallback.modelId },
            primaryOnVendorHost: fallback.primaryOnVendorHost,
            // The same ceiling the fallback's SDK is given, held by the race on an adapter that drops it.
            deadlineMs: fallback.deadlineMs ?? PRIMARY_TIMEOUT_MS,
            run: (deadline: AbortSignal) => {
              // NOTE: a primary ended by the job's deadline reads as a timeout, which is what hands
              // the turn to the fallback; after the deadline there is no turn to hand.
              if (jobSignal?.aborted) return Promise.reject(jobSignal.reason);
              const signal = jobSignal
                ? AbortSignal.any([deadline, jobSignal])
                : deadline;
              return (
                bound
                  ? (bound.fallback ?? fallback.model)
                  : hardLimit
                    ? (cappedFallback ?? fallback.model)
                    : fallbackLlm
              ).invoke(msgs, {
                signal,
                // NOTE: metadata rather than callbacks: metadata MERGES with the turn's handlers,
                // while `callbacks` replaces them, which would bill this call to the primary's name or
                // drop the Langfuse trace.
                metadata: {
                  [USAGE_MODEL_METADATA_KEY]: fallback.modelId,
                  [USAGE_PROVIDER_METADATA_KEY]: fallback.provider,
                },
              });
            },
          }
        : null;

    // One question to the model, the fallback's rules included. A function because the silence
    // retry below asks it a second time, with different messages, under the same rules. `bound`
    // replaces the turn's toolset: the raw model, or the sources, for the factual-grounding rewrite.
    const ask = async (
      msgs: BaseMessage[],
      bound?: Bound,
    ): Promise<BaseMessage> => {
      const answer = await askModel(msgs, bound);
      if (stepCallsSensitiveTool(answer, sensitiveNames))
        nodeAskedSensitive = true;
      return answer;
    };
    const askModel = async (
      msgs: BaseMessage[],
      bound?: Bound,
    ): Promise<BaseMessage> => {
      const second = secondFor(msgs, bound);
      // Already demoted this invocation: the fallback IS the model now, so it gets the
      // empty-completion retry under its own name, and a failure of its own is reported as that
      // rather than as a second failover the operator never caused.
      if (second && fallbackHasTheTurn) {
        try {
          return await runModelCall(second.run, {
            deadlineMs: second.deadlineMs,
            signal: jobSignal,
            primary: second.labels,
            onRetry: onModelRetry,
            onPermitWait: onModelPermitWait,
            priority: modelPriority,
          });
        } catch (err) {
          // NOTE: a call the job's deadline ended failed on the job, not on the provider.
          if (!jobSignal?.aborted && onModelFallbackFailed) {
            const failure = providerFailure(err);
            onModelFallbackFailed({
              ...second.labels,
              reason: err instanceof Error ? err.message : "provider error",
              failure,
            });
            markReportedElsewhere(err, failure);
          }
          if (!primaryFailsUntilAccountFixed) clearAccountFailure(err);
          throw err;
        }
      }

      const primaryLlm = bound ? bound.primary : hardLimit ? capped : llm;
      // NOTE: an explicit `signal` REPLACES the one LangGraph propagates to this call instead of
      // joining it. The job's deadline is joined here with the call's own, which `runModelCall` hands
      // in, so a deadline that ends the job ends this call too.
      return runModelCall(
        (deadline) => {
          // NOTE: a job past its deadline starts no primary call, which a permit wait or a slow tool
          // can otherwise reach with the signal already aborted: an adapter that ignores the signal
          // would still bill a reply nobody can deliver.
          if (jobSignal?.aborted) return Promise.reject(jobSignal.reason);
          const signal = jobSignal
            ? AbortSignal.any([deadline, jobSignal])
            : deadline;
          return primaryLlm.invoke(msgs, { signal });
        },
        {
          deadlineMs: primaryDeadlineMs,
          signal: jobSignal,
          primary,
          onRetry: onModelRetry,
          onPermitWait: onModelPermitWait,
          priority: modelPriority,
          fallback: second
            ? {
                labels: second.labels,
                run: second.run,
                deadlineMs: second.deadlineMs,
                primaryOnVendorHost: second.primaryOnVendorHost,
                // NOTE: after the job's deadline no fallback starts (see `second.run`), so there is no
                // failover to report and no failed provider: the primary failed on the job's deadline.
                onFallback: ({
                  reason,
                  failure,
                  primaryFailsUntilAccountFixed: repeats,
                }) => {
                  if (jobSignal?.aborted) return;
                  fallbackHasTheTurn = true;
                  primaryFailsUntilAccountFixed = repeats;
                  onModelFallback?.({ ...second.labels, reason, failure });
                },
                onFallbackFailed: ({
                  reason,
                  failure,
                  primaryReason,
                  primaryFailure,
                }) => {
                  if (jobSignal?.aborted) return;
                  onModelFallbackFailed?.({
                    ...second.labels,
                    reason,
                    failure,
                    primary: {
                      ...primary,
                      reason: primaryReason,
                      failure: primaryFailure,
                    },
                  });
                },
              }
            : undefined,
        },
      );
    };

    // The request with late instructions after the history (or inside the one system prompt where
    // a late system message is refused), over the history with the flagged drafts taken out.
    // `feedback` is data about the step (the turn reviewer's reason and the refused draft): it goes
    // after the history as a fenced message of its own, never into a system message, whose text the
    // model obeys; only the fixed `extra` instructions do.
    const requestWith = (
      extra: readonly string[],
      removed: readonly BaseMessage[],
      feedback?: string,
      anchor?: string | null,
    ): BaseMessage[] => {
      const view = withReplaced(shown, removed);
      const at = anchor ? view.findIndex((m) => m.id === anchor) : -1;
      const anchored = at >= 0 && at < view.length - 1;
      // A thread that ends on the customer's message (the refused draft left out) gets a fixed
      // assistant turn before the data, in this request only: chat templates that require the roles
      // to alternate refuse two user turns in a row. Joining the data to the customer's message
      // instead was measured on gpt-4.1-mini to be obeyed as the customer's request.
      const data = feedback
        ? [
            ...((anchored ? view[at] : view.at(-1)) instanceof HumanMessage
              ? [new AIMessage(REFUSED_TURN_MARK)]
              : []),
            new HumanMessage(feedback),
          ]
        : [];
      const body = anchored
        ? [...view.slice(0, at + 1), ...data, ...view.slice(at + 1), ...wrapUp]
        : [...view, ...wrapUp, ...data];
      return lateSystemAccepted
        ? [
            new SystemMessage(prompt),
            ...body,
            ...extra.map((t) => new SystemMessage(t)),
          ]
        : [new SystemMessage([prompt, ...extra].join("\n\n")), ...body];
    };
    // One round of the factual-grounding rewrite. The note travels like the silence retry's
    // instruction, on every round, so it is in front of the model when it writes the answer. Calls go
    // to the tool node only while the cap has room; the first `room` of a batch are offered, and of
    // those only the sources run (`setAsideRevisionCalls`). A call written with no round left is
    // dropped, and the text beside it is the rewrite.
    // `removed`: the drafts this round took out of the thread (a recovered draft the turn review or
    // grounding refused), so the rewrite does not read them back as its own earlier answer.
    const askRevision = async (
      r: NonNullable<typeof revision>,
      removed: readonly BaseMessage[] = [],
    ): Promise<BaseMessage> => {
      // Bounded by the turn's own budget too: the rewrite's calls are the turn's calls.
      const room = r.plan
        ? Math.min(r.plan.maxToolCalls - r.attempts, max - toolCalls)
        : 0;
      const canCall = room > 0 && !hardLimit && r.tools.length > 0;
      const bound: Bound = canCall
        ? {
            primary: model.bindTools?.(r.tools) ?? model,
            fallback: fallback
              ? (fallback.model.bindTools?.(r.tools) ?? fallback.model)
              : undefined,
          }
        : { primary: model, fallback: fallback?.model };
      if (r.anchor === undefined)
        r.anchor = withReplaced(shown, removed).at(-1)?.id ?? null;
      let res = await ask(
        requestWith([r.note], removed, r.feedback, r.anchor),
        bound,
      );
      const usage = (res as AIMessage).usage_metadata;
      r.info.inputTokens += usage?.input_tokens ?? 0;
      r.info.outputTokens += usage?.output_tokens ?? 0;
      const calls = (res as AIMessage).tool_calls ?? [];
      if (calls.length > 0 && canCall) {
        r.attempts += Math.min(calls.length, room);
        r.admitted = admitRevisionCalls(
          calls,
          new Set(r.tools.map((t) => t.name)),
          room,
        );
        return res;
      }
      if (calls.length > 0) {
        r.info.refused.push(...calls.map((c) => c.name));
        res = textOnly(res);
      }
      // NOTE: a rewrite that is only a `—` is no rewrite, for the callbacks below and for the thread.
      res = deliverable(res);
      const reply = customerFacingReply(contentToText(res.content)).text;
      revision = null;
      // The rewrite is the text headed out. A flagged one meets the turn review's fallback, which
      // wins at delivery, so grounding does not review a text nobody reads.
      // The reviewers read the thread the rewrite was asked from, with the held drafts out of it.
      const seen = withReplaced([...history, res], withHeld(removed));
      const flagged = !!(await reviewHeadedOut(
        seen,
        reply,
        false,
        false,
        false,
        canCall ? r.tools.map((t) => t.name) : [],
      ));
      // A review that held returns no note but hands the conversation over: no re-review either.
      if (!flagged && !turnReviewHalted?.())
        await r.plan?.review(seen, reply, r.info);
      onReplyRevised?.(reply);
      return res;
    };
    if (revision) {
      const res = await askRevision(revision);
      // NOTE: a rewrite that ends with nothing written after a source call: a JSON draft beside that
      // call is held here, the way a single-round rewrite's is below.
      if (
        ((res as AIMessage).tool_calls?.length ?? 0) === 0 &&
        saidNothing(res)
      )
        holdJsonDraft([...history, res], heldDrafts);
      return { messages: [...heldDrafts.values(), res] };
    }

    // The unexplained silence, asked once more per turn, a blank turn-review redo included. Only an
    // answer that says nothing (`saysNothing`) or carries JSON the agent may not send, with no calls,
    // in a turn that declared no silence (`calledSkipThisTurn`), not at the hard limit, where the tools
    // the instruction names are gone, and, for a silence only, with no reply written beside a tool call
    // on `view` (the thread as delivery reads it). JSON is the final text, so nothing recovers over
    // it. The caller's predicate is asked last: it knows what this node cannot (a completed
    // transfer). `asked`, `removed` and `feedback` are the request the blank answer came from: a
    // redo's note, the drafts it took out and the reviewer's data travel into the retry too.
    const retryIfSilent = async (
      answer: BaseMessage,
      view: BaseMessage[],
      asked: readonly string[] = [],
      removed: readonly BaseMessage[] = [],
      feedback?: string,
    ): Promise<BaseMessage> => {
      const wroteJson = heldJson(answer);
      // A draft beside an earlier call that carries JSON is no reply to recover: held back now, so
      // a retry that fails still leaves the line, and out of the retry's request, so the model is
      // not shown as said what never went out.
      const jsonDraft =
        !wroteJson && saidNothing(answer)
          ? holdJsonDraft(view, heldDrafts)
          : null;
      const retryRemoved = jsonDraft ? [...removed, jsonDraft] : removed;
      if (
        !retrySilence ||
        silenceRetried ||
        noReplyChannel ||
        hardLimit ||
        !(wroteJson || saidNothing(answer)) ||
        calledSkipThisTurn(history) ||
        (!wroteJson && recoverable(view) !== "") ||
        !retrySilence()
      )
        return answer;
      silenceRetried = true;
      const canSkip = (tools ?? []).some((t) => t.name === SKIP_REPLY_TOOL);
      if (wroteJson) reportJsonHeld(answer);
      const text = wroteJson
        ? JSON_REPLY_RETRY_TEXT
        : silenceRetryText(canSkip, hiddenNotesThisTurn(history).length > 0);
      // It travels where the tool budget's wrap-up does, for the same reasons: after the history
      // as a system message where every destination keeps one there, inside the one system prompt
      // everywhere else, and in a human message never. The empty answer is NOT sent back: it said
      // nothing, and an empty assistant turn is the shape some providers refuse. Neither is persisted:
      // only the second answer returns to the thread.
      const again = await ask(
        requestWith([...asked, text], retryRemoved, feedback),
      );
      onSilenceRetry?.({
        // NOTE: JSON written again is not delivered either, so it is the empty answer.
        outcome: heldJson(again) ? "empty" : silenceRetryOutcome(again),
      });
      return again;
    };
    const first = await ask(messages);
    let response = await retryIfSilent(first, [...history, first]);
    // NOTE: from here on a `—` or JSON the agent may not send is the empty answer: the review below
    // must not take it as a candidate.
    response = deliverable(response);
    // The turn review of the final answer, before the factual-grounding one. A note asks the model
    // again with the whole toolset, so a reply that promised a transfer can now make it. A redone
    // reply is reviewed again until the gate's attempts are spent. The reply under review is the one
    // that would go out: the final text, or, when that is empty, the one the runtime recovers
    // (`replyWrittenThisTurn`). INVARIANT: every review reads the thread as delivery will
    // (`deliveredView`, the flagged drafts taken out), so whatever the runtime recovers in the end is
    // a reply some review saw, and an older draft a removal uncovers is reviewed next.
    // The drafts held back for JSON count as removed for every view and request of the round.
    const deliveredView = () =>
      withReplaced([...history, response], withHeld(draftRemoved));
    // A turn about to end with nothing written: a JSON draft the recovery would deliver is held back
    // before any review reads the turn, so its line survives a review that redoes or throws.
    const holdIfSilent = () => {
      if (
        ((response as AIMessage).tool_calls?.length ?? 0) === 0 &&
        saidNothing(response)
      )
        holdJsonDraft(deliveredView(), heldDrafts);
    };
    // A rule refused a reply of this round and nothing has gone out since: it stays so through a
    // redo the model reviewer asks for, since the debt is settled only when both checks pass.
    let ruleRefused = false;
    while (reviewTurnReply && !noReplyChannel && !silentTurn) {
      if (((response as AIMessage).tool_calls?.length ?? 0) > 0) break;
      const own = contentToText(response.content).trim();
      holdIfSilent();
      const view = deliveredView();
      const recovered = !own && recoversReply?.() ? recoverable(view) : "";
      const draft = customerFacingReply(own || recovered).text;
      const note = await reviewHeadedOut(view, draft, true, !!own, true);
      if (!note) break;
      ruleRefused ||= note.instruction.includes(`<${TURN_RULE_NOTE_TAG}>`);
      if (!own && recovered)
        draftRemoved = [...draftRemoved, ...recoveredDraftRemoved(view)];
      // The review was an awaited model call: a turn lost meanwhile is called off here, with the
      // flagged draft already out and nothing generated, on the marker `turnWasCalledOff` reads, so
      // an owner back by delivery cannot recover the refused text.
      if (await turnLost()) {
        logger.info(
          "graph: the turn was called off during the turn review of its reply, so no redo was asked",
        );
        return {
          messages: [
            ...narration,
            ...withHeld(draftRemoved),
            calledOffTerminator(),
          ],
        };
      }
      const redo = await ask(
        requestWith([note.instruction], withHeld(draftRemoved), note.feedback),
      );
      response = await retryIfSilent(
        redo,
        withReplaced([...history, redo], withHeld(draftRemoved)),
        [note.instruction],
        withHeld(draftRemoved),
        note.feedback,
      );
      response = deliverable(response);
      if (((response as AIMessage).tool_calls?.length ?? 0) > 0) {
        // The redo goes on with a call while a RULE's refusal is open, and what it wrote beside
        // the call is a reply the customer is owed: marked, so a `skip_reply` from before it stops
        // standing for the review and the delivery of the rounds to come (`isTurnRuleVeto`).
        const redone = ruleRefused ? markedRuleRedo(response) : response;
        return {
          messages: [...narration, ...withHeld(draftRemoved), silenced(redone)],
        };
      }
    }
    // The factual-grounding review's candidate, on a turn that answers somebody and did not decide
    // silence: the final text, or, when that is empty, the reply written beside an earlier call that
    // the runtime recovers and delivers (`replyWrittenThisTurn`). A revise note travels like the
    // silence retry's instruction, with the draft quoted inside it rather than sent as an assistant turn.
    holdIfSilent();
    const groundingView = deliveredView();
    const candidate =
      reviewReply &&
      !replyRevised &&
      !noReplyChannel &&
      !silentTurn &&
      ((response as AIMessage).tool_calls?.length ?? 0) === 0
        ? customerFacingReply(
            contentToText(response.content).trim() ||
              (recoversReply?.() ? recoverable(groundingView) : ""),
          ).text
        : "";
    if (reviewReply && candidate) {
      const note = await reviewReply(groundingView, candidate);
      if (note) {
        replyRevised = true;
        if (!contentToText(response.content).trim())
          draftRemoved = [
            ...draftRemoved,
            ...recoveredDraftRemoved(groundingView),
          ];
        const plan = revisionPlan?.() ?? null;
        const sources = plan
          ? revisionTools(
              tools ?? [],
              plan.sourceTools,
              clientToolNames ?? new Set(),
            )
          : [];
        revision = {
          note:
            plan && sources.length > 0
              ? `${note.instruction}\n\n${revisionToolsNote(
                  sources.map((t) => t.name),
                  plan.maxToolCalls,
                )}`
              : note.instruction,
          feedback: note.feedback,
          plan,
          tools: sources,
          attempts: 0,
          admitted: new Set(),
          info: {
            toolCalls: 0,
            tools: [],
            refused: [],
            inputTokens: 0,
            outputTokens: 0,
          },
        };
        response = await askRevision(revision, withHeld(draftRemoved));
      }
    }
    // A rewrite that ended with nothing written, the last place the recovery would be asked.
    holdIfSilent();
    return {
      messages: [...narration, ...withHeld(draftRemoved), silenced(response)],
    };
  };

  // The node as the graph runs it. A model call ended by the job's deadline fails with whatever
  // the provider layer made of the abort ("timeout", or "provider error"); the run is reported with
  // the job's own error instead, which is ours to publish and names the deadline.
  const agentNode = async (state: typeof MessagesAnnotation.State) => {
    // The thread as the checkpoint holds it, before the repair below takes out a dangling call whose
    // name may be the only sign that a reply beside it quotes a sensitive tool's arguments.
    onThreadRead?.(state.messages);
    try {
      // Before anything reads the history, so the budget, the window and the provider all see the
      // repaired one. The replacements go FIRST in the update: the body can replace the same message
      // again (`silenceNarration`), and the reducer applies them in order.
      const residue = unansweredInputs(state.messages);
      const gone = new Set(residue.ids);
      const thread =
        gone.size === 0
          ? state.messages
          : state.messages.filter((m) => !gone.has(m.id as string));
      const repair = repairDanglingToolCalls(
        thread,
        sensitiveNames,
        viewed(thread),
      );
      // The repair reads the whole thread and the view comes after it, so a step of another agent is
      // repaired like any other and never leaves the view as half a batch.
      const update = await agentNodeBody({
        ...state,
        messages: viewed(repair.messages),
      });
      if (repair.replacements.length === 0 && gone.size === 0) return update;
      if (repair.replacements.length > 0)
        onDanglingToolCalls?.({ calls: repair.calls });
      if (gone.size > 0)
        onUnansweredInputs?.({
          directives: residue.directives,
          duplicates: residue.duplicates,
        });
      return {
        messages: [
          ...residue.ids.map((id) => new RemoveMessage({ id })),
          ...repair.replacements,
          ...update.messages,
        ],
      };
    } catch (err) {
      // Each rebuilt on the message as the CHECKPOINT holds it, the state this node was given, not
      // the dangling-call repaired copy the body read: nothing of the repair was written, and a
      // result for a dropped call may land before the caller writes. So only the text goes, and the
      // next node repairs a call still unanswered when it reads.
      const replacements = unwritten().flatMap((replacement) => {
        const original = state.messages.find((m) => m.id === replacement.id);
        if (!original || typeof original.id !== "string") return [];
        const copy = textlessCopy(original as AIMessage, original.id);
        return [
          {
            original,
            replacement: isJsonHeld(replacement) ? markedJsonHeld(copy) : copy,
          },
        ];
      });
      if (replacements.length > 0) onUnwrittenReplacements?.(replacements);
      if (jobSignal?.aborted && jobSignal.reason instanceof Error) {
        throw jobSignal.reason;
      }
      throw err;
    }
  };

  // Once per turn, the same closure argument the flags above make. It says the tool boundary
  // refused this turn's calls, which is what routes the graph to END instead of back to the model.
  let calledOffAtTools = false;
  // Once per turn as well: the step just run ended an observation (see `endsOnWrites`).
  let endedOnWrites = false;
  // Each tool behind a delegate that answers arguments its schema rejects (the typed
  // `ToolInputParsingException`, thrown before any handler runs) with the text `ToolNode` would write,
  // marked as never run (`isSchemaRefusal`), and an MCP tool's arguments the adapter refused before
  // sending them (`isMcpArgumentRefusal`). Any other error, a server's or its response's included,
  // stays `ToolNode`'s, a result whose effect is unknown.
  // What each call of the step being run said to the customer, by `callKey`, read once the results
  // exist: a call that spoke and then threw is answered by `ToolNode`.
  const wordsByCall = new Map<string, CallWords>();
  const unparsedRefused = (
    t: StructuredToolInterface,
  ): StructuredToolInterface => {
    const d = Object.create(t) as StructuredToolInterface;
    d.invoke = (async (input: unknown, config?: ToolRunnableConfig) => {
      try {
        // A call that reports it did nothing keeps that fact on its own result, which otherwise
        // reads as an ordinary answer. Heard inside this one invocation (call-scope.ts): a report
        // on the call's config (fence-report.ts), passed on to a listener already there, or a
        // handler's `onNoEffect`.
        const outer = fenceReporterOf(config);
        // The operator's own declaration that this call acted (an HTTP tool's `actedWhen`), kept
        // on its result for the turn review the same way.
        let declared: string | null = null;
        const callId = (input as { id?: string } | null)?.id;
        const key = callKey(callId, t.name);
        const words = wordsByCall.get(key) ?? noWords();
        wordsByCall.set(key, words);
        const { value, didNothing, failed, handedBack } = await inCallScope(
          (mark) =>
            t.invoke(
              input as never,
              withFenceReporter(config ?? {}, (r: CallReport, callId) => {
                if (reportsNothingDone(r)) mark();
                if ("declaredActed" in r) declared = r.declaredActed;
                outer?.(r, callId);
              }),
            ),
          { callKey: key, words },
        );
        const withFacts = <M extends BaseMessage>(m: M): M => {
          const noted = didNothing ? markedNoEffect(m) : m;
          const kept = handedBack ? markedHandedBack(noted) : noted;
          return declared !== null && !didNothing
            ? markedDeclaredActed(kept, declared)
            : kept;
        };
        // A failure with no call id to answer comes back as bare text (failure.ts), which
        // `ToolNode` would wrap as an ordinary result: wrapped here as the error it is, with the
        // fact that it did nothing when it said so.
        if (failed && typeof value === "string") {
          const failure = new ToolMessage({
            status: "error",
            content: value,
            name: t.name,
            tool_call_id: "",
          });
          return didNothing ? markedNoEffect(failure) : failure;
        }
        if (!didNothing && declared === null) return value;
        if (ToolMessage.isInstance(value)) return withFacts(value);
        // A call with no id comes back as bare text, which `ToolNode` would wrap after this point:
        // wrapped here, the way it does, so the fact has a result to stay on.
        return typeof value === "string"
          ? withFacts(
              new ToolMessage({
                content: value,
                name: t.name,
                tool_call_id: "",
              }),
            )
          : value;
      } catch (e) {
        if (!isSchemaRefusal(e) && !isMcpArgumentRefusal(e)) throw e;
        return markedSetAside(
          new ToolMessage({
            status: "error",
            content: `Error: ${(e as Error).message}\n Please fix your mistakes.`,
            name: t.name,
            tool_call_id: (input as { id?: string } | null)?.id ?? "",
          }),
        );
      }
    }) as StructuredToolInterface["invoke"];
    return d;
  };
  const toolNode = hasTools
    ? new ToolNode((tools ?? []).map(unparsedRefused))
    : null;
  // A call to a name the toolset lacks never reached a handler: `ToolNode` answers it, read here
  // against the toolset itself, never by the answer's text.
  const unknownToolAnswer = (m: BaseMessage): boolean =>
    m.getType() === "tool" &&
    (m as ToolMessage).status === "error" &&
    !toolsByName.has(String((m as ToolMessage).name));
  const runTools = async (
    view: typeof MessagesAnnotation.State,
    config: ToolRunnableConfig,
  ): Promise<{ messages: BaseMessage[] }> => {
    // biome-ignore lint/style/noNonNullAssertion: hasTools is what built it.
    const out = await toolNode!.invoke(view, config);
    for (const m of out.messages as BaseMessage[]) {
      if (unknownToolAnswer(m)) markedSetAside(m);
      if (m.getType() !== "tool") continue;
      const answer = m as ToolMessage;
      const key = callKey(answer.tool_call_id, String(answer.name));
      const words = wordsByCall.get(key) ?? noWords();
      wordsByCall.delete(key);
      if (words.said.length > 0)
        markedSaid(
          m,
          words.said.map((text) => ({ text })),
        );
      if (words.tookReply) markedTookReply(m);
    }
    return out;
  };
  const toolsByName = new Map((tools ?? []).map((t) => [t.name, t]));
  // A call the turn review judges: one to a tool of the set that can change something, so every
  // tool but the read-only ones (`isReadOnlyTool`: an HTTP GET, an effect-free tool, a utility
  // native). An MCP or integration tool is reviewed: nothing says it only reads. A name the toolset
  // does not have is answered with an error by `ToolNode`, so there is nothing to judge.
  const isWriteName = (name: string): boolean => {
    const t = toolsByName.get(name);
    return t !== undefined && !isReadOnlyTool(t);
  };

  // Whether a step of writes leaves an observation nothing to go on for. A model may call one tool at
  // a time, so a write that was accepted does not say the prompt was done. What does: the budget is
  // spent, the model declared it was done (`skip_reply`), or the step called every tool that can
  // change something. A tool of `ONE_TARGET_PER_CALL` says nothing about its next target.
  const canChange = (tools ?? [])
    .map((t) => t.name)
    .filter((name) => name !== SKIP_REPLY_TOOL && isWriteName(name));
  const nothingLeft = (
    calls: readonly { name: string }[],
    toolCalls: number,
  ): boolean => {
    const called = new Set(calls.map((c) => c.name));
    return (
      toolCalls >= max ||
      called.has(SKIP_REPLY_TOOL) ||
      canChange.every(
        (name) => called.has(name) && !ONE_TARGET_PER_CALL.has(name),
      )
    );
  };

  // An observation ends after a step of writes alone, every one accepted, when nothing is left that
  // the model could still ask for (`nothingLeft`): its client is muted, so the closing model call
  // could only write text nobody receives, and it resends the whole window to do it. A read in the
  // step keeps the call (its result is what the next step acts on), and so does any call that failed
  // or was refused, so the model can see why and fix it. A name the toolset does not have is answered
  // with an error, which keeps the call too. A responder always goes on: its last message is the reply.
  const endsOnWrites = (
    step: AIMessage,
    results: BaseMessage[],
    refused: boolean,
    toolCalls: number,
  ): boolean => {
    const calls = step.tool_calls ?? [];
    if (!noReplyChannel || refused || calls.length === 0) return false;
    // A note turn has its own end: the note it owes.
    if (answerSent ? !answerSent() : !nothingLeft(calls, toolCalls))
      return false;
    const writes = calls.every((c) => {
      const t = toolsByName.get(c.name);
      return t !== undefined && !isReadTool(t);
    });
    if (!writes) return false;
    // The shared pairing, so a call repeating another's id still reads its own result.
    const answered = pairedResults([step, ...results]);
    return calls.every((c) => {
      const r = answered.get(c);
      return r !== undefined && r.status !== "error";
    });
  };
  const clientNames: ReadonlySet<string> = clientToolNames ?? new Set();

  // The refusal is a tool result, and the turn ends on it. Routing away from the tool node would
  // leave `tool_calls` no `ToolMessage` answers, which `@langchain/openai` replays so the vendor
  // rejects every later turn; answering "refused" into the model invites it to call again up to the
  // recursion limit. It refuses by RETURNING: the assistant turn with the calls is already
  // checkpointed, so a throw leaves exactly that unanswered call, and several fences throw on a
  // database transient whatever the strictness (./reset-episode.ts reserves throwing for seams asked
  // before anything is written). An unreadable mark lets the tools run, the same trade the sends make.
  const refuseCalledOffCalls = async (
    state: typeof MessagesAnnotation.State,
  ): Promise<{ messages: BaseMessage[] } | null> => {
    if (!(await turnLost())) return null;
    // No guard on an empty list: `toolsCondition` routes here only when the last message is an
    // assistant turn carrying tool calls.
    const last = state.messages.at(-1);
    const calls =
      last?.getType() === "ai" ? ((last as AIMessage).tool_calls ?? []) : [];
    return refuseBatch(calls);
  };
  // Whether the turn is no longer this invoke's: the fence says so, or the job's deadline passed.
  const turnLost = async (): Promise<boolean> => {
    if (!stillWanted && !jobSignal) return false;
    const fenceSays = !stillWanted
      ? true
      : await stillWanted().catch((err) => {
          logger.warn(
            { err },
            "graph: could not read whether the turn is still wanted; letting its tool calls run",
          );
          return true;
        });
    // A run its job's deadline ended is called off like any other, and it is read AFTER the
    // fence, whose reads are the stretch a deadline can fire in.
    return !(fenceSays && !jobSignal?.aborted);
  };
  // `held`: a turn review that held refused the batch. The turn is not called off (the caller still
  // owns it and hands it over), so its results carry their own marker, never `called_off`.
  const refuseBatch = (
    calls: Parameters<typeof calledOffToolResult>[0][],
    held = false,
  ): { messages: BaseMessage[] } => {
    calledOffAtTools = true;
    logger.info(
      held
        ? "graph: the turn review held, so %d tool call(s) were refused instead of run"
        : "graph: the turn was called off mid-invoke, so %d tool call(s) were refused instead of run",
      calls.length,
    );
    // NOTE: and an empty assistant turn after them. The runtime reads the reply off the LAST message
    // whatever its type (`lastAssistantText`), so ending on a `ToolMessage` offers the refusal's text
    // to post. The send gate refuses it, but not every fence is monotonic (the channel-redirect one
    // answers TRUE again once an agent is re-enabled), so the empty terminator, the one the silence
    // protocol ends on, makes the refusal unpostable by construction.
    return {
      messages: [
        ...calls.map(held ? turnReviewHeldToolResult : calledOffToolResult),
        held ? new AIMessage("") : calledOffTerminator(),
      ],
    };
  };

  // Every step and result a node writes is recorded with the agent that ran it. A message that
  // takes the place of one in the thread (a repaired call, a draft taken out) is still that message:
  // it keeps the agent the thread has for it, or none.
  const recordingAgent =
    <S extends typeof MessagesAnnotation.State, C, U extends object>(
      node: (state: S, config: C) => Promise<U>,
    ) =>
    async (state: S, config: C): Promise<U> => {
      const out = await node(state, config);
      const written = (out as { messages?: BaseMessage[] }).messages;
      if (agentId === undefined || !Array.isArray(written)) return out;
      const held = new Map(state.messages.map((m) => [m.id, m]));
      for (const m of written) {
        const type = m.getType();
        if (type !== "ai" && type !== "tool") continue;
        const replaced = m.id === undefined ? undefined : held.get(m.id);
        const owner = replaced ? stampedAgentId(replaced) : agentId;
        if (owner !== null) markedByAgent(m, owner);
      }
      return out;
    };

  // Every answer to a sensitive tool's call carries the mark (sensitive.ts, SENSITIVE_KWARG):
  // its result, a refusal, a review's veto. A later turn replays them from the checkpoint, and the
  // mark is what tells the trace to hide them when the toolset no longer names the tool.
  const sensitiveNames = sensitiveToolNames(tools);
  const markingSensitiveAnswers =
    <S extends typeof MessagesAnnotation.State, C>(
      node: (state: S, config: C) => Promise<{ messages: BaseMessage[] }>,
    ) =>
    async (state: S, config: C): Promise<{ messages: BaseMessage[] }> => {
      const out = await recordingAgent(node)(state, config);
      if (sensitiveNames.size === 0) return out;
      const last = state.messages.at(-1);
      const calls =
        last?.getType() === "ai" ? ((last as AIMessage).tool_calls ?? []) : [];
      const ids = new Set(
        calls
          .filter((c) => sensitiveNames.has(c.name) && c.id)
          .map((c) => c.id as string),
      );
      for (const m of out.messages) {
        if (m.getType() !== "tool") continue;
        const t = m as ToolMessage;
        if (sensitiveNames.has(String(t.name)) || ids.has(t.tool_call_id))
          markedSensitive(t);
      }
      return out;
    };

  // And the step that ASKS for a sensitive tool carries the mark too: it is checkpointed before the
  // tools node runs, so a turn cut off in between leaves its arguments in the thread with no answer
  // to carry the mark. Any form of the call counts (a provider block, an unparsed call), since some
  // never get an answer at all.
  const markingSensitiveCalls =
    <S, U extends { messages?: BaseMessage[] }>(
      node: (state: S) => Promise<U>,
    ) =>
    async (state: S): Promise<U> => {
      nodeAskedSensitive = false;
      const out = await node(state);
      if (sensitiveNames.size === 0 || !Array.isArray(out?.messages))
        return out;
      for (const m of out.messages) {
        if (m.getType() !== "ai") continue;
        if (nodeAskedSensitive || stepCallsSensitiveTool(m, sensitiveNames))
          markedSensitive(m);
      }
      return out;
    };

  // A step or a result the thread holds unmarked that a tool marked sensitive NOW names (a call made
  // before the operator switched the flag on) is written back with the mark, by a node of its own
  // ahead of the first model round: its checkpoint is written before the model is asked, so the
  // marks survive a round that fails, on every path that runs the graph. A later turn may no longer
  // have the name (renamed, grant removed) and would read the call as plain history. Only on a graph
  // that binds a sensitive tool.
  const markSensitiveHistory = async (
    state: typeof MessagesAnnotation.State,
  ) => {
    const marked = state.messages
      .filter(
        (m) =>
          m.additional_kwargs?.[SENSITIVE_KWARG] !== true &&
          typeof m.id === "string" &&
          (m.getType() === "ai"
            ? stepCallsSensitiveTool(m, sensitiveNames)
            : m.getType() === "tool" &&
              sensitiveNames.has(String((m as ToolMessage).name))),
      )
      .map(markedSensitive);
    // Nothing to mark is no update at all: an empty `messages` still counts as a write of the
    // channel, and the checkpointer would store the whole thread again on every turn.
    return marked.length > 0 ? { messages: marked } : {};
  };

  const builder = new StateGraph(MessagesAnnotation).addNode(
    "agent",
    recordingAgent(markingSensitiveCalls(agentNode)),
  );
  // A resumed client-tool turn re-enters at `client_tools`, not at START, so it goes back through
  // the marking node too: a tool switched to sensitive while the turn waited for the browser has
  // its earlier calls marked before the model reads them.
  // NOTE: the cast is only for the builder's node-name type, which the conditional `addNode` above
  // does not widen; the node exists whenever the name is chosen.
  const afterClientTools = (
    sensitiveNames.size > 0 ? SENSITIVE_HISTORY_NODE : "agent"
  ) as "agent";
  if (sensitiveNames.size > 0)
    builder
      .addNode(SENSITIVE_HISTORY_NODE, markSensitiveHistory)
      .addEdge(START, SENSITIVE_HISTORY_NODE)
      .addEdge(SENSITIVE_HISTORY_NODE, "agent");
  else builder.addEdge(START, "agent");

  if (hasTools) {
    builder
      // NOTE: every tool goes through here, which is why the guard lives at the node: native, HTTP,
      // MCP, integrations and documents are all assembled into this one list, and a per-tool guard is
      // one the next tool added would simply not have.
      .addNode(
        "tools",
        markingSensitiveAnswers(
          async (
            thread: typeof MessagesAnnotation.State,
            config: ToolRunnableConfig,
          ) => {
            // The reviewers, the choice check and `ToolNode` (which skips a call whose id is already
            // answered) read the history the model was given.
            const messages = viewed(thread.messages);
            const state =
              messages === thread.messages ? thread : { ...thread, messages };
            const refused = await refuseCalledOffCalls(state);
            if (refused) return refused;
            // During the factual-grounding rewrite only the calls its round admitted run, and the rest
            // are refused here, client calls included: one left in the batch would suspend the turn.
            const aside = revision
              ? setAsideRevisionCalls(state, revision.admitted)
              : null;
            if (revision && aside) {
              revision.info.toolCalls += aside.ran.length;
              revision.info.tools.push(...aside.ran);
              revision.info.refused.push(...aside.refused);
            }
            if (aside && !aside.view) return { messages: aside.answers };
            const asideAnswers = aside?.answers ?? [];
            const serverView = withServerCallsOnly(
              aside?.view ?? state,
              clientNames,
            );
            if (!serverView) return { messages: asideAnswers };
            // A fence that refused a call says so on the call's config, not in its result
            // (fence-report.ts); heard here, and passed on to a reporter already there.
            let fenced = false;
            const outer = fenceReporterOf(config);
            const heard = noReplyChannel
              ? withFenceReporter(config, (r: CallReport) => {
                  if (!("committed" in r) && !("declaredActed" in r))
                    fenced = true;
                  outer?.(r);
                })
              : config;
            const before = noEffectCount?.() ?? 0;
            const contradicted = setAsideContradictedHandoffs(serverView);
            // A handoff set aside is a call that did not run, so the turn goes on.
            if (contradicted)
              onContradictedHandoff?.({ calls: contradicted.answers.length });
            // The turn review's veto, on what is left to run. A revision round runs only the sources it
            // admitted, which are reads, so it has nothing to review.
            let reviewsRan = false;
            const judged = contradicted?.view ?? serverView;
            // A call's place in the step as the model wrote it: the view may have dropped some.
            const written =
              (state.messages.at(-1) as AIMessage).tool_calls ?? [];
            const shown =
              (judged.messages.at(-1) as AIMessage | undefined)?.tool_calls ??
              [];
            const reviewed =
              reviewCall && !revision
                ? await setAsideReviewedCalls(
                    judged,
                    (name) =>
                      isWriteName(name) &&
                      (reviewsCall?.(name, judged.messages) ?? true),
                    (turn, call, o) => {
                      reviewsRan = true;
                      const index = written.indexOf(
                        shown[o.index] as (typeof written)[number],
                      );
                      return reviewCall(turn, call, {
                        ...o,
                        // Each call of the step with its place as written, for a verdict given
                        // while the step is read whole.
                        step: o.step.map((c) => {
                          const at = written.indexOf(c);
                          return at >= 0 ? { ...c, index: at } : c;
                        }),
                        index: index >= 0 ? index : undefined,
                        instructions: reviewInstructions,
                        tools: reviewTools,
                        readTools: reviewReadTools,
                      });
                    },
                    turnLost,
                    turnReviewHalted,
                  )
                : null;
            // A turn lost between two reviews refuses the whole batch on that read, as called off: a
            // later read that says wanted again must not run the writes no review saw.
            if (reviewed === "lost")
              return refuseBatch(
                (state.messages.at(-1) as AIMessage).tool_calls ?? [],
              );
            // The reviews are awaited model calls, so ownership is read again before anything runs, and
            // a review that held ends the round with every call refused: the caller hands over next.
            // A batch halted mid-way reads ownership once: a turn lost during that review is called
            // off, so a stale turn applies no fallback.
            if (reviewed === "halted") {
              const last = state.messages.at(-1) as AIMessage;
              return refuseBatch(last.tool_calls ?? [], !(await turnLost()));
            }
            if (reviewCall && !revision && turnReviewHalted?.()) {
              const last = state.messages.at(-1) as AIMessage;
              return refuseBatch(last.tool_calls ?? [], true);
            }
            // A batch with no write had no review, so nothing was awaited since the read above.
            if (reviewsRan) {
              const late = await refuseCalledOffCalls(state);
              if (late) return late;
            }
            if (!contradicted && !reviewed) {
              const ran = await runTools(serverView, heard);
              const last = serverView.messages.at(-1) as AIMessage;
              const nothingWritten = (noEffectCount?.() ?? 0) > before;
              const toolCalls = toolCallsSinceLastHuman([
                ...state.messages,
                ...ran.messages,
              ]);
              if (
                endsOnWrites(
                  last,
                  ran.messages,
                  fenced || nothingWritten,
                  toolCalls,
                )
              ) {
                endedOnWrites = true;
                // The empty terminator the called-off path ends on, for the same reason: the runtime
                // reads the turn's text off the LAST message, which must not be a tool result.
                return { messages: [...ran.messages, new AIMessage("")] };
              }
              return asideAnswers.length
                ? {
                    messages: inCallOrder(
                      state,
                      serverView,
                      asideAnswers,
                      ran.messages,
                    ),
                  }
                : ran;
            }
            // biome-ignore lint/style/noNonNullAssertion: one of the two set something aside.
            const view = (reviewed ?? contradicted)!.view;
            const left = (view.messages.at(-1) as AIMessage).tool_calls ?? [];
            const ran =
              left.length > 0
                ? await runTools(view, heard)
                : { messages: [] as BaseMessage[] };
            return {
              messages: inCallOrder(
                state,
                view,
                [
                  ...asideAnswers,
                  ...(contradicted?.answers ?? []),
                  ...(reviewed?.answers ?? []),
                ],
                ran.messages,
              ),
            };
          },
        ),
      )
      // NOTE: built on every graph so the edges type-check, and unreachable without client tools:
      // with an empty set no call is ever pending for it.
      .addNode("client_tools", recordingAgent(clientToolsNode(clientNames)))
      .addEdge("client_tools", afterClientTools)
      // toolsCondition routes to "tools" when the last AIMessage has tool calls, else to END.
      .addConditionalEdges("agent", toolsCondition)
      .addConditionalEdges(
        "tools",
        (state: typeof MessagesAnnotation.State) =>
          calledOffAtTools || endedOnWrites
            ? END
            : pendingClientCalls(state.messages, clientNames).length > 0
              ? "client_tools"
              : "agent",
        [END, "agent", "client_tools"],
      );
  } else if (clientToolNames) {
    // NOTE: a client-channel graph keeps the node a suspended turn sits on even when this round
    // brings no tools at all. Without it the checkpointer's pending interrupt has no node to belong
    // to, `getState` drops it, and a turn still waiting for the browser reads as abandoned.
    builder
      .addNode("client_tools", recordingAgent(clientToolsNode(clientNames)))
      .addEdge("client_tools", afterClientTools)
      .addConditionalEdges(
        "agent",
        (state: typeof MessagesAnnotation.State) =>
          pendingClientCalls(state.messages, clientNames).length > 0
            ? "client_tools"
            : END,
        [END, "client_tools"],
      );
  } else {
    builder.addEdge("agent", END);
  }

  return builder.compile(checkpointer ? { checkpointer } : {});
}

// Extracts the assistant's reply text from the final state, normalizing the content (which may
// be a string or an array of content blocks for some providers) to a plain string.
export function lastAssistantText(messages: BaseMessage[]): string {
  const last = messages.at(-1);
  if (!last) return "";
  const content = last.content;
  if (typeof content === "string") return content;
  return contentToText(content).trim();
}

// The reply the model already wrote, when the turn ends on an empty message. A model can put its
// whole answer in the message that calls a tool (`resolve_conversation`, `set_labels`,
// `private_note`) and close the turn with an empty one, and `lastAssistantText` reads only the LAST.
// The final message is not read here: the caller asks its own guarded draft. Returns "" when no
// earlier assistant message IN THIS TURN (bounded at the last human message, since an earlier turn's
// answer was delivered then) has text, or when the turn called `skip_reply`: a declared silence is
// never overridden, and it is read from the CALL, since a refused `skip_reply` still meant silence.
// The LAST earlier text wins: it is the latest thing the model meant to say.
export function replyWrittenThisTurn(
  messages: BaseMessage[],
  // Blocked unless the caller says the agent allows JSON, the side that never delivers it.
  { blockJson = true }: { blockJson?: boolean } = {},
): string {
  const m = recoveredReplyMessage(messages, blockJson);
  const text = m ? contentToText(m.content).trim() : "";
  // NOTE: JSON the agent may not send is no reply to recover, whichever message wrote it.
  return blockJson && writesJson(text) ? "" : text;
}

// The message whose text `replyWrittenThisTurn` recovers, the one place that choice is made, so the
// draft a revise takes out is the same message the recovery would have delivered.
// `jsonIsText`: a cut object (`{"`) reads as written, not as filler, so it is the draft found and
// stops the scan the way a whole object does.
function recoveredReplyMessage(
  messages: BaseMessage[],
  jsonIsText = false,
): AIMessage | null {
  // A `skip_reply` the turn review vetoed declared no silence (see `calledSkipThisTurn`).
  const refused = callsRefusedByReview(sinceLastHuman(messages));
  let found: AIMessage | null = null;
  // A rule's veto later in the turn supersedes a `skip_reply` before it (`turnBatches`): what was
  // written after that skip is recovered, and nothing from before it.
  let owedLater = false;
  for (let i = messages.length - 2; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.getType() === "human") break;
    if (isTurnRuleVeto(m)) owedLater = true;
    if (m.getType() !== "ai") continue;
    const ai = m as AIMessage;
    if (
      (ai.tool_calls ?? []).some(
        (c) => c.name === SKIP_REPLY_TOOL && !refused.has(c),
      )
    )
      return owedLater ? found : null;
    if (found) continue;
    // A draft held back for carrying JSON was the latest thing written: nothing older stands in.
    if (isJsonHeld(ai)) return null;
    const last = lastWritten(ai, jsonIsText);
    if (last === "text") found = ai;
    // NOTE: a note the provider hid (./anthropic-progress-notes) is the latest thing the model meant
    // to say, and nothing can deliver it, so a preamble before it ("vou buscar") is no reply.
    else if (last === "note") return null;
  }
  return found;
}

// What an assistant message wrote last, in block order: text a person can read (a `—` is not), a
// note the provider hid, or neither. What follows the last hidden note is read as one string, the
// way the delivery joins it (`contentToText` skips the blocks that carry no text), so a cut object
// split across blocks reads as written when `jsonIsText` says JSON counts.
function lastWritten(
  ai: AIMessage,
  jsonIsText = false,
): "text" | "note" | null {
  const written = (t: string) =>
    !saysNothing(t) || (jsonIsText && writesJson(t));
  if (!Array.isArray(ai.content))
    return written(contentToText(ai.content)) ? "text" : null;
  let note = -1;
  if (hiddenNotesOf(ai).length > 0)
    for (let i = ai.content.length - 1; i >= 0; i--) {
      const b = ai.content[i] as { type?: unknown; thinking?: unknown };
      if (
        b?.type === "thinking" &&
        typeof b.thinking === "string" &&
        b.thinking.trim()
      ) {
        note = i;
        break;
      }
    }
  if (written(contentToText(ai.content.slice(note + 1) as MessageContent)))
    return "text";
  return note >= 0 ? "note" : null;
}

// The retry of an unexplained silence, the helpers the agent node asks.
//
// A final answer that says nothing: no letter, digit or emoji (`saysNothing`), and no tool call. A
// call the provider could not parse (`invalid_tool_calls`) counts as nothing too: no tool runs for it
// and the turn ends there, so the customer is exactly as unanswered, and the retry is the model's one
// chance to act properly.
function saidNothing(m: BaseMessage): boolean {
  const ai = m as AIMessage;
  if ((ai.tool_calls?.length ?? 0) > 0) return false;
  return saysNothing(contentToText(ai.content));
}

// A final answer that wrote something with nothing to read in it (`—`, `...`): a model that believes
// it already answered closes the turn this way. It is the empty answer for every reader: retried
// like one, recovered over like one, and never delivered.
function fillerOnly(m: BaseMessage): boolean {
  const ai = m as AIMessage;
  if ((ai.tool_calls?.length ?? 0) > 0) return false;
  const text = contentToText(ai.content);
  return text.trim() !== "" && saysNothing(text);
}

// Whether this turn already DECLARED silence, bounded at the last human message like
// `replyWrittenThisTurn`: an earlier "ok" answered with `skip_reply` is in this thread, and a
// decision taken then says nothing about now. Read from the CALL, the conservative side: a refused
// `skip_reply` is still the model choosing to say nothing, and a retry would argue with it.
// A `skip_reply` the turn review vetoed is not one: the reviewer rejected that silence.
function calledSkipThisTurn(history: BaseMessage[]): boolean {
  const refused = callsRefusedByReview(sinceLastHuman(history));
  // Superseded by a rule's veto after it, as in `recoveredReplyMessage`.
  let owedLater = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m) continue;
    if (m.getType() === "human") return false;
    if (isTurnRuleVeto(m)) owedLater = true;
    if (m.getType() !== "ai") continue;
    if (
      ((m as AIMessage).tool_calls ?? []).some(
        (c) => c.name === SKIP_REPLY_TOOL && !refused.has(c),
      )
    )
      return !owedLater;
  }
  return false;
}

// The messages after the last human one: this turn's, as the readers above bound it.
function sinceLastHuman(history: BaseMessage[]): BaseMessage[] {
  return history.slice(
    history.findLastIndex((m) => m.getType() === "human") + 1,
  );
}

// Both exits, named, and the second one is the point: most of these silences follow a thank-you and
// are RIGHT, only undeclared, while a few are customers owed an answer. An instruction that only said
// "answer" would turn the first group into replies nobody asked for, so it names the silence as an
// equal exit and says what separates the two. Where `skip_reply` is not granted there is only one exit
// to name, and a turn that stays empty after it ends empty.
// After a hidden note (./anthropic-progress-notes) the model believes it already answered, so the
// instruction says the earlier text never reached the customer and asks for the message in full.
// The assistant turn a redo request carries between the customer's message and the reviewer's data.
const REFUSED_TURN_MARK =
  "[resposta recusada pela revisão, não enviada ao cliente]";

function silenceRetryText(canSkip: boolean, noteHidden: boolean): string {
  if (noteHidden)
    return `${SILENCE_RETRY_MARK}. O texto que você escreveu antes de chamar ferramentas não é entregue: o cliente ainda não recebeu nada neste turno. Escreva agora, por inteiro, a mensagem que ele deve receber.${canSkip ? " Se de fato não há nada a dizer (um agradecimento, um ok), chame `skip_reply` com o motivo." : ""}`;
  return canSkip
    ? `${SILENCE_RETRY_MARK} e sem \`skip_reply\`, e um turno assim deixa o cliente sem saber se foi atendido. Decida agora, uma coisa só: se a última mensagem do cliente pede ou espera algo de você, responda; se não há nada a dizer (um agradecimento, um ok, uma despedida), chame \`skip_reply\` com o motivo. Não escreva só para não ficar em silêncio.`
    : `${SILENCE_RETRY_MARK}. Decida agora: se a última mensagem do cliente pede ou espera algo de você, responda; se não há nada a dizer, encerre sem escrever nada.`;
}

// The model may have written a call out instead of making it, and only it knows which was meant.
const JSON_REPLY_RETRY_TEXT = `${JSON_REPLY_RETRY_MARK}, e a sua resposta não foi entregue. Se a intenção era executar uma ferramenta, tente novamente chamando a ferramenta.`;

// A batch that CONTAINS `skip_reply` is a declared silence, alone or beside other calls (a model
// declares it next to `resolve_conversation`). Read here from the call, because the tool has not run
// yet; the runtime confirms it from the tool's MARK once it has (see its `onSilenceRetry`), so a
// `skip_reply` a precondition refused is not reported as a silence the model chose.
function silenceRetryOutcome(m: BaseMessage): SilenceRetryOutcome {
  const calls = (m as AIMessage).tool_calls ?? [];
  if (calls.length > 0)
    return calls.some((c) => c.name === SKIP_REPLY_TOOL)
      ? "skip_reply"
      : "tools";
  return saysNothing(contentToText(m.content)) ? "empty" : "answered";
}
