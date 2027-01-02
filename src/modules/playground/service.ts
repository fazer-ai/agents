import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { type StructuredToolInterface, tool } from "@langchain/core/tools";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import {
  hiddenNotesDetail,
  hiddenNotesThisTurn,
} from "@/graph/anthropic-progress-notes";
import { getCheckpointer } from "@/graph/checkpointer";
import {
  buildDetachedToolset,
  loadDetachedConfig,
} from "@/graph/detached-turn";
import {
  lastAssistantText,
  type RevisionPlan,
  recursionLimitFor,
} from "@/graph/graph";
import { emitJsonHeldBack } from "@/graph/json-held-back";
import { playgroundNudgeMarker, sentAtStamp } from "@/graph/markers";
import type { FallbackFailedInfo, ModelRetryInfo } from "@/graph/model-limit";
import type { ResolvedModelConfig } from "@/graph/models";
import { type AgentNudge, renderNudge } from "@/graph/nudge";
import {
  type AgentConfig,
  type AgentConfigOverrides,
  buildCallbacks,
  buildModelAndGraph,
  buildSpeechNormalizer,
  loadAgentConfig,
  sensitiveToolNamesOf,
} from "@/graph/prepare";
import { GROUNDING_DIRECTIVE } from "@/graph/prompt";
import { rememberWhatWasSent, undoRefusedTurn } from "@/graph/refused-turn";
import {
  customerFacingReply,
  followupSilenceChannel,
  inertToolsFor,
  proactiveReply,
  withFollowupSilenceChannel,
  withoutLoneSilenceTool,
} from "@/graph/silence";
import { ToolFlowLogger } from "@/graph/tool-flowlog";
import { selectionsFromGrants } from "@/graph/tools/assemble";
import {
  CONVERSATION_NATIVE_TOOL_NAMES,
  type NativeToolName,
  UTILITY_NATIVE_TOOL_NAMES,
} from "@/graph/tools/catalog";
import {
  nativesWhere,
  PLAYGROUND_NATIVES,
} from "@/graph/tools/channel-natives";
import {
  buildMcpContextSection,
  type McpLoadDeps,
  type McpServerMeta,
} from "@/graph/tools/mcp";
import { loadToolIdentities } from "@/graph/tools/name-owners";
import {
  isReadOnlyTool,
  isReadTool,
  markRead,
  markReadOnly,
} from "@/graph/tools/reads";
import type { ReplyChoice } from "@/graph/tools/reply-as-text";
import {
  isSensitiveTool,
  markSensitiveTool,
  sensitiveToolNames,
  TurnValueLog,
} from "@/graph/tools/sensitive";
import { normalizeToolName } from "@/graph/tools/toolName";
import {
  buildPlaygroundTrace,
  buildVisionTraceEntry,
  collectTraceSources,
  type TraceEntry,
  type TraceGuardrail,
  type TraceLabelOpts,
  type TraceSource,
  traceGuardrail,
  withCallVerdicts,
} from "@/graph/trace";
import { sumTurnUsage, type TurnTiming, type TurnUsage } from "@/graph/usage";
import { AppError, NotFoundError } from "@/lib/errors";
import { withLateSensitiveScope } from "@/lib/sensitive-scope";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { estimateTokens } from "@/lib/token-estimate";
import { type AgentMode, isMonitoring } from "@/modules/agents/mode";
import { normalizeGrants, type ToolGrantInput } from "@/modules/agents/service";
import { renderInboundMessage } from "@/modules/chatwoot/render";
import { dataTableQueryToolName } from "@/modules/data-tables/slug";
import { documentToolName } from "@/modules/documents/templates";
import {
  emitFallbackAnswered,
  emitFallbackFailed,
} from "@/modules/flowlog/fallback-lines";
import {
  emitFlowEvent,
  type FlowContext,
  withFlowStage,
} from "@/modules/flowlog/service";
import {
  closesWithoutModel,
  readFollowUpConfig,
  stepDelayMinutes,
} from "@/modules/followups/settings";
import {
  buildExternalCheck,
  type ExternalCallDeps,
  turnToolCalls,
} from "@/modules/guardrails/external";
import {
  buildGuardrailGate,
  type GuardrailDecision,
  type GuardrailGate,
  guardrailTripped,
  screenedByOperator,
  screenedText,
} from "@/modules/guardrails/gate";
import { buildGroundingGate } from "@/modules/guardrails/grounding-gate";
import type { TurnReviewFeedback } from "@/modules/guardrails/turn-review";
import {
  buildTurnReviewGate,
  turnRuleExcusers,
} from "@/modules/guardrails/turn-review";
import { readMonitoringConfig } from "@/modules/observe/settings";
import { attachSignature, signatureFor } from "@/modules/signature/service";
import { assertPlaygroundSpendCeiling } from "@/modules/spend-ceiling/service";
import { transcribePlaygroundAudio } from "@/modules/stt/service";
import { normalizeAudioUpload } from "@/modules/stt/upload";
import {
  mocksUnderCurrentNames,
  renamedMockTargets,
} from "@/modules/tool-definitions/rename";
import { plannedReplyIsAudio, spokenNoticeFor } from "@/modules/tts/modality";
import { synthesizeReply } from "@/modules/tts/service";
import { shouldReplyWithAudio } from "@/modules/tts/settings";
import { logTextInsteadOfAudio, planAudioReply } from "@/modules/tts/speakable";
import { extractPlaygroundFile } from "@/modules/vision/service";
import { readVisionConfig } from "@/modules/vision/settings";
import { invocationDeadlineFetch } from "@/modules/voice-call/invocation-deadline";
import { CALL_HTTP_TOOL_TIMEOUT_MS } from "@/modules/voice-call/providers/elevenlabs-tools";
import { type VoiceAgent, voiceAgentFrom } from "@/modules/voice-call/tools";
import {
  listThreadMedia,
  type PlaygroundMediaKind,
  savePlaygroundMedia,
} from "./media";
import {
  rebuildPlaygroundTurns,
  suppressedByGuardrail,
  upsertPlaygroundSession,
} from "./sessions";
import { isValidPlaygroundThread, newPlaygroundThreadId } from "./thread";
import { savePlaygroundTurnNote } from "./turn-notes";

// Agent playground: chat with a configured agent straight from the console, with NO Chatwoot round
// trip (no webhook, no real conversation, no debounce, no post). It runs the SAME model + system
// prompt + knowledge/HTTP/MCP tools as production so the operator tests behavior faithfully. The
// native CONVERSATION tools (handoff/resolve/…) ARE exposed but SIMULATED (no real effect), so the
// agent's decision to call them is testable; the operator can also mock ANY tool's result
// (`toolMocks`). Turns persist in the checkpointer under a tenant+agent-fenced playground thread, so
// the test session has memory. The agent's `enabled` toggle is ignored — you test before going live.

// The screening pass is a model call the operator pays for, on the one surface built for rapid
// iteration: an output turn can cost two on its own (`splitAnalyses` runs relevance alongside the
// rest), so a turn goes from one call to as many as three. On by default, because the playground's
// whole purpose is to show what the customer would get; off has to mean NO call, not a discarded
// verdict, which is why this picks the gate rather than filtering its answer.
const screensThisTurn = (p: { guardrails?: boolean }): boolean =>
  p.guardrails !== false;

const notScreened: GuardrailGate = async () => ({ kind: "not-run" });

// The id of the last message currently in the thread, which is where a turn the graph never ran
// belongs in the rebuilt transcript. Best-effort: without it the note still renders, just first.
// Where a turn the thread never received belongs: right after the last message the transcript
// SHOWS. It has to come from the renderer, because that is what resolves it — `applyTurnNotes`
// matches the anchor against the rebuilt turns, and the raw tail of the thread is not the same
// list. An AI message with no text is dropped by design, so anchoring to the raw tail after one
// yields an id no turn carries, and the note falls through to the end of a transcript it belongs in
// the middle of. One definition, taken from the side that does the matching.
async function lastRenderedMessageId(
  graph: {
    getState: (cfg: { configurable: { thread_id: string } }) => Promise<{
      values?: { messages?: unknown };
    }>;
  },
  threadId: string,
): Promise<string | null> {
  try {
    const st = await graph.getState({ configurable: { thread_id: threadId } });
    const msgs = st?.values?.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return null;
    // The same rebuild the session loader folds the notes over, empty replies included, so the
    // anchor is a turn that fold sees.
    const turns = rebuildPlaygroundTurns(msgs as BaseMessage[], [], {
      emptyReplies: true,
    });
    // The last turn's id is enough, with no walk back to one that has an id: `messagesStateReducer`
    // stamps a uuid on every message it takes in (measured), so a turn rebuilt from a checkpointed
    // thread always carries one. The guards inside the rebuild are for the hand-built arrays that
    // never see the reducer.
    return turns[turns.length - 1]?.messageId ?? null;
  } catch {
    return null;
  }
}

export interface PlaygroundDeps {
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  checkpointer?: BaseCheckpointSaver;
  mcp?: McpLoadDeps;
  // The voice provider's fetch, injectable exactly as RuntimeDeps.ttsFetch is on the inbox path:
  // without this seam the playground's audio reply could only ever be exercised against the network.
  ttsFetch?: typeof fetch;
  // The external check's network half (./guardrails/external.ts). Tests inject.
  externalCheck?: ExternalCallDeps;
}

export interface PlaygroundTurnParams {
  // The REQUEST's context, never one rebuilt from its ids: `runScopedOn` verifies an unknown tenant
  // only for a caller whose role says the id came from outside, so a rebuilt TENANT_ADMIN context
  // would turn a dead console selection into an empty playground instead of a refusal.
  ctx: TenantContext;
  agentId: bigint;
  message: string;
  threadId?: string;
  // Session-history title for a NEW session; defaults to the message. The audio path passes the
  // clean transcription so the title isn't the raw <mensagem-de-audio> wrapper.
  titleHint?: string;
  // Unsaved draft (live-edit popup): non-persisted prompt/model/settings override.
  overrides?: AgentConfigOverrides;
  // Inbound binary media to persist for replay (the user's recorded audio / uploaded file). Linked
  // to the human message of this turn.
  userMedia?: {
    kind: Extract<PlaygroundMediaKind, "user_audio" | "user_file">;
    mime: string;
    fileName?: string | null;
    bytes: ArrayBuffer;
  };
  // Whether this turn came from a voice note (drives the TTS "mirror" decision).
  userSentAudio?: boolean;
  // Run the agent's guardrails over this turn (default true). See `screensThisTurn`.
  guardrails?: boolean;
  // Manual override: force a TTS reply regardless of the agent's mode (the playground toggle).
  forceAudio?: boolean;
  // The turn's id, when a step before it already billed calls to it (a file turn's read). Minted
  // here otherwise. Never taken from a request as is: see `claimReadTurnId`.
  turnId?: string;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
}

export interface PlaygroundTurnResult {
  reply: string;
  threadId: string;
  // Sanitized execution trace (tool calls/results, KB sources, intermediate reasoning) for the
  // operator/agent to debug behavior. Never carries resolved credentials.
  trace: TraceEntry[];
  // Deduped KB sources the answer was grounded on (a flat summary of the trace's tool_result sources).
  sources: TraceSource[];
  // The guardrail removed the reply (either direction). Distinct from an empty reply, which is the
  // agent having nothing to say, and it is what lets the live turn and a reload render the same
  // thing from the same fact.
  suppressed: boolean;
  // Persisted-media ids (for in-session playback via the media endpoint).
  userMediaId?: string;
  ttsMediaId?: string;
  // What the turn spent, as the provider reported it, over every model call it made (the agent and
  // any guardrail, speech normalization or file read on the way): the same numbers its ledger rows
  // carry.
  usage: TurnUsage;
  // How long the turn took, and how much of it was spent waiting on a model.
  timing: TurnTiming;
}

// The thread a playground call runs on: the caller's when it belongs to this tenant and agent,
// otherwise a fresh one. Resolved BEFORE the call so the usage sum and every row it counts name the
// same thread.
function resolvePlaygroundThread(
  threadId: string | undefined,
  tenantId: bigint,
  agentId: bigint,
): string {
  return threadId && isValidPlaygroundThread(threadId, tenantId, agentId)
    ? threadId
    : newPlaygroundThreadId(tenantId, agentId);
}

// What a failed playground turn tells the operator. An AppError already says why and only gains the
// turn id, for the Logs page link. Anything else becomes a refusal under the catch-all's rule
// (`api/lib/unhandled-error.ts`): the error's text reaches the client in development only; in
// production the operator is pointed at the server log (written with the turn id) and the Logs page
// line, in our words. The id is read at failure time: a file turn only knows it after
// `claimReadTurnId`.
async function asPlaygroundTurn<T>(
  at: {
    ctx: TenantContext;
    agentId: bigint;
    threadId: string;
    base?: PrismaClient;
    turnId: () => string;
  },
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const turnId = at.turnId();
    if (e instanceof AppError) {
      e.turnId ??= turnId;
      throw e;
    }
    const tenantId = at.ctx.tenantId as bigint;
    logger.error(
      {
        err: e,
        turnId,
        tenantId: String(tenantId),
        agentId: String(at.agentId),
      },
      "playground turn failed",
    );
    emitFlowEvent(
      // No agent on this context: a context that names one also has to carry the agent's debug
      // mode (tests/modules/flowlog-debug-mode.test.ts), which is read off a config this failure may
      // never have got to load. The line is found by its turn, which is what the console links.
      {
        tenantId,
        turnId,
        source: "playground",
        threadId: at.threadId,
        base: at.base,
      },
      {
        stage: "generate",
        level: "error",
        status: "error",
        errorMessage: "unhandled server error",
      },
    );
    // Production first: the sentence the operator reads there is ours, and the text of the error
    // stays in the server log (`api/lib/unhandled-error.ts`).
    if (config.env !== "development") {
      const failed = new AppError(
        "The turn failed on the server. The cause is in the server log, under the id of this turn.",
        500,
        "errors.playgroundTurnFailed",
      );
      failed.turnId = turnId;
      failed.cause = e;
      throw failed;
    }
    const detail = new AppError(
      clipText(e instanceof Error ? e.message : String(e), 500),
      500,
    );
    detail.turnId = turnId;
    detail.cause = e;
    throw detail;
  }
}

// Surfaces a model/tool invocation failure to the operator with the provider's own message when
// one can be extracted. LangChain wraps the raw HTTP body (e.g. `404 {"type":"error","error":
// {"message":"model: x"}}`) plus a troubleshooting URL; neither carries credentials. Falls back
// to the first line of the wrapped message, capped.
export function toPlaygroundInvokeError(e: unknown): AppError {
  const raw = e instanceof Error ? e.message : String(e);
  const embedded = raw.match(/"message"\s*:\s*"([^"]+)"/)?.[1];
  const firstLine = raw.split("\n", 1)[0] ?? raw;
  const detail = clipText(embedded || firstLine, 300);
  return new AppError(`model invocation failed: ${detail}`, 502);
}

// Replaces a tool's execution with an operator-supplied canned result, keeping its model-facing
// name/description/schema. Applied over the assembled toolset, ANY tool (native/HTTP/MCP/KB), and
// before the precondition wrapper, so the agent's behavior can be tested deterministically without a
// real call and the tool's rules still refuse the canned result. Exported for tests.
export function applyToolMocks(
  tools: StructuredToolInterface[],
  mocks: Record<string, string> | undefined,
  // Tool names that are OURS rather than the operator's, from `inertToolsFor`. Empty by default,
  // which is every caller that has no protocol tool to protect.
  protocol: ReadonlySet<string> = new Set(),
): StructuredToolInterface[] {
  const names = new Set(Object.keys(mocks ?? {}));
  // NOTE: the protocol tool is not the operator's to mock: its RETURN is the whole tool (the runtime
  // recognises silence by `skipReplyRan`), so a canned result would make the simulation write a reply
  // production stays silent on. By identity, never by name: a native name is reserved against every
  // other source, so no operator tool is ever bound under it.
  for (const n of protocol) names.delete(n);
  if (names.size === 0) return tools;
  return tools.map((tl) => {
    if (!names.has(tl.name)) return tl;
    const mocked = tool(async () => mocks?.[tl.name] ?? "", {
      name: tl.name,
      description: tl.description,
      schema: tl.schema,
      // Which source built the tool stays the real one's: a turn review rule that names a pack
      // tool reads it (`turnRuleExcusers`), as it would in production.
      metadata: (tl as { metadata?: Record<string, unknown> }).metadata,
    });
    // A mocked source keeps whether the factual-grounding rewrite may call it, as it would in
    // production; the mock never makes a tool that writes read-only.
    const kept = isReadOnlyTool(tl) ? markReadOnly(mocked) : mocked;
    // And whether an observation has to read its result before it can end.
    if (isReadTool(tl)) markRead(kept);
    // And whether it is recorded: the arguments the model hands a mock are as real as production's.
    return isSensitiveTool(tl) ? markSensitiveTool(kept) : kept;
  });
}

// The playground's agent config: a detached turn's, which can also leave the chat model unbuilt (a
// call talks through the voice engine).
function loadPlaygroundConfig(
  params: Parameters<typeof loadDetachedConfig>[0],
): Promise<AgentConfig> {
  return loadDetachedConfig(params);
}

// The playground's toolset: a detached turn's, with the natives as the playground map says and the
// document tools simulated, so the operator sees the agent choose one.
function buildPlaygroundToolset(
  loaded: AgentConfig,
  params: Omit<
    Parameters<typeof buildDetachedToolset>[1],
    "natives" | "documents" | "mcp"
  > & { deps?: PlaygroundDeps },
): Promise<StructuredToolInterface[]> {
  const { deps, ...rest } = params;
  return buildDetachedToolset(loaded, {
    ...rest,
    mcp: deps?.mcp,
    natives: PLAYGROUND_NATIVES,
    documents: "simulated",
  });
}

// Shared load→build tail for both playground entry points. Loads the agent config + the simulated
// toolset, applies the operator's `toolMocks` over the result, then the model+graph and tracing
// callbacks. Returns `traceLabels` so callers can tag mocked/simulated results in the trace.
async function buildPlaygroundGraph(params: {
  ctx: TenantContext;
  agentId: bigint;
  threadId: string;
  base: PrismaClient;
  // Passed down to the toolset so a tool-stage line has somewhere to land. The graph's own callbacks
  // below already write to this same context; the toolset was the one seam that did not receive it.
  flow?: FlowContext;
  deps?: PlaygroundDeps;
  overrides?: AgentConfigOverrides;
  // Reused as the Langfuse trace id (item 10) so a playground trace correlates with the turn.
  turnId?: string;
  // The config, when the caller already resolved it. The two turn entrypoints do, because the
  // spend ceiling may only refuse a target that EXISTS — see the comment at their gates. Passing it
  // through keeps that ordering from costing a second read of the same agent row.
  loaded?: AgentConfig;
  // Same warn line the reactive turn leaves when a model call had to be retried. The caller passes
  // it because the FlowContext is the caller's.
  onModelRetry?: (info: ModelRetryInfo) => void;
  // The same line the reactive turn leaves when a reply carrying JSON is held back.
  onJsonHeldBack?: () => void;
  // The same two lines the two production entrypoints leave. The playground is where an operator
  // finds out what their agent does, so a fallback that silently answers here is a fallback they
  // conclude the wrong things from.
  onModelFallback?: (info: {
    provider: string;
    model: string;
    reason: string;
    failure: string;
  }) => void;
  onModelFallbackFailed?: (info: FallbackFailedInfo) => void;
  onModelFallbackUnavailable?: (info: {
    provider: string;
    model: string;
    reason: string;
  }) => void;
  onHistoryTrim?: (info: {
    kept: number;
    dropped: number;
    tokens: number;
  }) => void;
  // See BuildAgentGraphParams.onThreadRead.
  onThreadRead?: (thread: readonly BaseMessage[]) => void;
  // This build is for a simulated FOLLOW-UP, whose config was widened with the silence channel. Only
  // that path may take the protocol tool back out when it turns out to be the whole toolset — on a
  // reactive turn an agent granted `skip_reply` and nothing else is the operator's own choice, and
  // it is how their agent answers "ok" with silence.
  silenceProtocol?: boolean;
  // The spoken-reply notice and the `reply_as_text` choice holder, from the turn that will deliver
  // the reply. Absent on the simulated follow-up, which never answers in audio and, like production's
  // nudge, is not offered reply_as_text.
  spokenNotice?: () => string | null;
  replyChoice?: ReplyChoice;
  // The factual-grounding review, built by the caller from the config it resolved.
  reviewReply?: (
    turn: BaseMessage[],
    reply: string,
  ) => Promise<TurnReviewFeedback | null>;
  revisionPlan?: () => RevisionPlan | null;
  onReplyRevised?: (text: string) => void;
  // The turn review, built by the caller from the config it resolved.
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
  turnReviewHalted?: () => boolean;
  reviewsCall?: (name: string, turn: BaseMessage[]) => boolean;
}) {
  const { ctx, agentId, threadId, base } = params;
  const tenantId = ctx.tenantId as bigint;
  const loaded =
    params.loaded ??
    (await loadDetachedConfig({
      ctx,
      agentId,
      threadId,
      base,
      overrides: params.overrides,
    }));
  // An agent that monitors is built as its observation is (observe/job.ts), so the operator sees the
  // turn end where the inbox ends it. The simulated follow-up is a turn no observer has.
  const observing = loaded.monitoring && !params.silenceProtocol;
  // A mock saved under a name the tool has since been renamed off keeps standing in for that tool:
  // the browser keeps mocks by name, and a mock that stopped matching would let the real call out.
  // Whether the old name is still answered is asked of this turn's toolset, once it is assembled.
  const savedMocks = params.overrides?.toolMocks;
  const mockTargets = savedMocks
    ? await runScopedOn(base, ctx, async (db) => {
        const ids = await loadToolIdentities(db, agentId, loaded);
        return {
          targets: await renamedMockTargets(db, savedMocks, ids.granted),
          ids,
        };
      })
    : null;
  let toolMocks = savedMocks;
  // Which names are OURS in this turn's toolset rather than the operator's — the question every rule
  // below asks, and the one a name alone cannot answer.
  const protocol = inertToolsFor(loaded);
  // The mocks go in INSIDE the toolset build, before the precondition wrapper: a canned result is
  // still refused by the operator's rules on that tool, as the real call would be. The schema-refusal
  // wrapper `buildToolset` puts on last therefore covers the mocked tools too.
  const mocked = await buildDetachedToolset(loaded, {
    ctx,
    threadId,
    base,
    mcp: params.deps?.mcp,
    flow: params.flow,
    makeModel: params.deps?.makeModel,
    replaceTools: (assembled) => {
      toolMocks =
        savedMocks && mockTargets
          ? mocksUnderCurrentNames(
              savedMocks,
              mockTargets.targets,
              mockTargets.ids,
              new Set(assembled.map((tl) => tl.name)),
            )
          : savedMocks;
      return applyToolMocks(assembled, toolMocks, protocol);
    },
    replyChoice: observing ? undefined : params.replyChoice,
    muted: observing,
    natives: PLAYGROUND_NATIVES,
    // NOTE: simulated, so the operator sees the agent choose a document, which is what they came to see.
    documents: "simulated",
    proactive: params.silenceProtocol,
  });
  const tools = params.silenceProtocol
    ? // Same rule production applies, on the same list: a toolset that is nothing but the protocol
      // tool belongs to an agent that is tool-less in practice, and binding it here would simulate a
      // follow-up production never runs.
      withoutLoneSilenceTool(loaded, mocked)
    : mocked;
  // Trace labels: which tool names are mocked (operator) vs simulated (conversation natives that the
  // agent actually has, minus any the operator mocked — the mock takes precedence).
  // Our own protocol tool is never among them: `applyToolMocks` refuses a mock on it, and a label
  // saying otherwise would tell the operator a mock applied that did not. A tool of THEIRS that
  // merely shares the name does take its mock, and is labelled like any other.
  const mockedNames = new Set(
    Object.keys(toolMocks ?? {}).filter((n) => !protocol.has(n)),
  );
  const toolNames = new Set(tools.map((tl) => tl.name));
  const simulatedNames = new Set(
    [
      ...nativesWhere(PLAYGROUND_NATIVES, (s) => s === "simulated"),
      // The document tools the agent was granted, by the name each template produces: they are
      // simulated here too, and a trace that did not say so would read as a document really issued.
      ...loaded.documentSelections.map((d) => documentToolName(d.slug)),
    ].filter((n) => toolNames.has(n) && !mockedNames.has(n)),
  );
  const traceLabels: TraceLabelOpts = { mockedNames, simulatedNames };
  const graph = await buildModelAndGraph(loaded, tools, {
    makeModel: params.deps?.makeModel,
    checkpointer: params.deps?.checkpointer,
    noReplyChannel: observing,
    spokenNotice: observing ? undefined : params.spokenNotice,
    onModelRetry: params.onModelRetry,
    onJsonHeldBack: params.onJsonHeldBack,
    onModelFallback: params.onModelFallback,
    onModelFallbackFailed: params.onModelFallbackFailed,
    onModelFallbackUnavailable: params.onModelFallbackUnavailable,
    onHistoryTrim: params.onHistoryTrim,
    onThreadRead: params.onThreadRead,
    reviewReply: params.reviewReply,
    revisionPlan: params.revisionPlan,
    onReplyRevised: params.onReplyRevised,
    reviewCall: params.reviewCall,
    reviewsCall: params.reviewsCall,
    reviewTurnReply: params.reviewTurnReply,
    turnReviewHalted: params.turnReviewHalted,
  });
  // Tag usage as playground so it never pollutes the real dashboard figures (the dashboard
  // defaults to source="inbox"). inboxId is null here (no mirror conversation).
  const callbacks = buildCallbacks(loaded, {
    tenantId,
    threadId,
    base,
    source: "playground",
    turnId: params.turnId,
    tools,
  });
  return { graph, callbacks, loaded, tools, traceLabels };
}

export type PlaygroundToolCategory =
  | "native" // conversation native (auto-simulated; no real Chatwoot effect)
  | "utility" // native utility (calculator/clock; runs for real)
  | "knowledge" // RAG (search_knowledge / suggest_kb_entry)
  | "http" // custom HTTP tool
  | "code" // operator-authored code tool (runs for real: the sandbox has no side effect)
  | "mcp" // MCP server tool
  | "table" // data table lookup (runs for real: it only reads)
  | "integration" // toolpack integration
  | "external"; // unclassified external tool

export interface PlaygroundToolInfo {
  name: string;
  description: string;
  category: PlaygroundToolCategory;
  // True when auto-simulated in the playground (conversation natives have no real effect). Every
  // other category runs for real unless the operator supplies a mock (toolMocks) for it.
  simulated: boolean;
}

// Lists the tools the agent would have in a playground turn, with category + whether each is
// auto-simulated — so the console can render the simulate-a-return UI without the operator typing
// tool names by hand. Loads the config + builds the SAME (simulated-native) toolset a turn builds,
// then classifies each tool by the loaded grant name-sets. MCP is best-effort (same network a turn
// does); a failed MCP load just omits those tools, like a turn.
export async function listPlaygroundTools(params: {
  ctx: TenantContext;
  agentId: bigint;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
}): Promise<PlaygroundToolInfo[]> {
  const base = params.base ?? basePrisma;
  const threadId = newPlaygroundThreadId(
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  const loaded = await loadDetachedConfig({
    ctx: params.ctx,
    agentId: params.agentId,
    threadId,
    base,
  });
  const tools = await buildDetachedToolset(loaded, {
    ctx: params.ctx,
    threadId,
    base,
    mcp: params.deps?.mcp,
    // NOTE: A LISTING, not a turn: nothing here executes a tool, so there is no tool-stage line to
    // write and no FlowContext to write it to. Spelled out rather than omitted because the field is
    // required — the next caller has to answer the same question instead of inheriting a default.
    flow: undefined,
    replyChoice: loaded.monitoring ? undefined : { textChosen: false },
    muted: loaded.monitoring,
    natives: PLAYGROUND_NATIVES,
    documents: "simulated",
  });

  const classify = toolClassifier(loaded);
  return tools.map(
    (tl): PlaygroundToolInfo => ({
      name: tl.name,
      description: tl.description ?? "",
      ...classify(tl.name),
    }),
  );
}

// Which category each tool of a loaded agent falls in, and whether the playground simulates it. Read
// from the loaded grant name-sets, so the listing and the call-floor estimate cannot disagree on what
// a tool is.
function toolClassifier(
  loaded: AgentConfig,
): (name: string) => Pick<PlaygroundToolInfo, "category" | "simulated"> {
  const conversation = new Set<string>(CONVERSATION_NATIVE_TOOL_NAMES);
  const utility = new Set<string>(UTILITY_NATIVE_TOOL_NAMES);
  // Simulated here for the same reason the conversation natives are, so the catalog has to say so:
  // the panel's badge is what tells the operator this run cannot issue a real document, and without
  // it the tool reads as an ordinary external one that does.
  const document = new Set(
    loaded.documentSelections.map((d) => documentToolName(d.slug)),
  );
  const knowledge = new Set(loaded.ragConfig?.tools ?? []);
  // By the name assembly exposes: a legacy row stored as `Consulta_Legada` is offered as
  // `consulta_legada` (tools/http.ts sanitizeToolName), and a set of stored spellings misses it.
  const http = new Set(
    loaded.httpToolDefs.map((d) => normalizeToolName(d.name)),
  );
  // Runs for real, like an HTTP tool: the sandbox reaches nothing outside the thread, so there is
  // no side effect to simulate, and the operator is here to see what their function returns.
  // Asked before the HTTP set because both kinds share the model's namespace and the service
  // keeps them apart at write time; the assembly would have dropped one of a colliding pair.
  const code = new Set(
    loaded.codeToolDefs.map((d) => normalizeToolName(d.name)),
  );
  // Runs for real: it only reads, and what it finds is what the operator is testing.
  const table = new Set(
    loaded.dataTableSelections.map((d) => dataTableQueryToolName(d.slug)),
  );
  const mcp = new Set(loaded.mcpSelections.flatMap((s) => s.enabledTools));
  const integration = new Set(
    loaded.integrationSelections.flatMap((s) => s.enabledTools),
  );

  return (name) => {
    if (conversation.has(name))
      return {
        category: "native",
        simulated: PLAYGROUND_NATIVES[name as NativeToolName] === "simulated",
      };
    if (document.has(name)) return { category: "external", simulated: true };
    if (utility.has(name)) return { category: "utility", simulated: false };
    if (knowledge.has(name)) return { category: "knowledge", simulated: false };
    if (code.has(name)) return { category: "code", simulated: false };
    if (http.has(name)) return { category: "http", simulated: false };
    if (table.has(name)) return { category: "table", simulated: false };
    if (mcp.has(name)) return { category: "mcp", simulated: false };
    if (integration.has(name))
      return { category: "integration", simulated: false };
    return { category: "external", simulated: false };
  };
}

export interface CallFloorTool {
  name: string;
  category: PlaygroundToolCategory;
  estimatedTokens: number;
  // For an MCP tool, the grant it came from: the exposed name is namespaced and deduplicated at
  // assembly, so it cannot be rebuilt from the connection and the tool name on the other side.
  mcp?: { connectionId: string; tool: string };
  // For a document tool, its template: the name is derived from a slug the editor does not show.
  templateId?: string;
  // For an integration tool, the instance it came from: two instances of one pack share tool names,
  // and only the first one's tool is offered.
  integrationInstanceId?: string;
  // The name the Tools tab shows, for the kinds whose name is the operator's (HTTP, code, document).
  // Native and pack tools are named by the console's own catalog, in the reader's language.
  label?: string;
}

// What every model call of an agent sends before the first line of history (docs/graph.md, History
// ceiling). `engine: "decisions"` is an observer that classifies through the decisions API and never
// sends this prompt, so it carries no numbers rather than numbers that describe nothing.
export type CallFloor =
  | { engine: "decisions" }
  | {
      engine: "llm";
      // The saved instructions, as typed. The editor counts its own draft instead.
      instructions: number;
      // What the runtime appends to them on every call: the grounding rules when the agent can search
      // the knowledge base, and the block naming each MCP server.
      instructionsAdded: number;
      // The same, by part: the Knowledge tab shows what the grounding rules cost next to its switch.
      instructionsAddedBy: { grounding: number; mcp: number };
      // Each tool's schema as the model receives it, largest first.
      tools: CallFloorTool[];
      total: number;
    };

// Estimates the call floor from the same toolset a playground turn builds, so a tool counts here
// exactly when the model is offered it. Loads without the chat model: the estimate needs no key, and
// an agent whose credential is missing still has a prompt the operator is sizing. What only a
// conversation supplies (contact attributes, appointments, other-inbox context, late notices) is not
// in it; the surfaces that show the number say so.
export async function estimateCallFloor(params: {
  ctx: TenantContext;
  agentId: bigint;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
  // The editor's unsaved grant set, measured in place of the saved one: the number moves when a tool
  // or a knowledge switch is turned on, before the save. Validated as the save validates it, so a set
  // the save would refuse is refused here too.
  grants?: ToolGrantInput[];
  // The editor's unsaved settings, in place of the saved ones: a tool's schema reads them (the handoff
  // instructions, the writable contact fields), so a draft set measured on saved settings undercounts.
  settings?: Record<string, unknown>;
  // The unsaved mode: an observer is offered what an observation is, and one on the decisions engine
  // sends no prompt at all.
  mode?: AgentMode;
}): Promise<CallFloor> {
  const base = params.base ?? basePrisma;
  const agent = await runScopedOn(base, params.ctx, (db) =>
    db.agent.findUnique({
      where: { id: params.agentId },
      select: { systemPrompt: true, mode: true, settings: true },
    }),
  );
  if (!agent)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
  const mode = params.mode ?? agent.mode;
  if (
    isMonitoring(mode) &&
    readMonitoringConfig(params.settings ?? agent.settings).engine ===
      "decisions"
  )
    return { engine: "decisions" };
  const threadId = newPlaygroundThreadId(
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  const draft = params.grants ? normalizeGrants(params.grants) : undefined;
  const loaded = await runScopedOn(base, params.ctx, async (db) =>
    loadAgentConfig(
      db,
      {
        tenantId: params.ctx.tenantId as bigint,
        instanceId: 0n,
        conversationId: 0,
        agentId: params.agentId,
        threadId,
      },
      {
        ignoreDisabled: true,
        chatModelUnused: true,
        skipExperiment: true,
        mode,
        ...(params.settings
          ? { overrides: { settings: params.settings } }
          : {}),
        ...(draft
          ? { toolSelections: await selectionsFromGrants(db, draft) }
          : {}),
      },
    ),
  );
  if (!loaded)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
  // An LLM observer is offered what an observation offers (observe/job.ts): a muted client and no
  // `reply_as_text`, since it never speaks.
  const observing = isMonitoring(mode);
  const tools = await buildPlaygroundToolset(loaded, {
    ctx: params.ctx,
    threadId,
    base,
    deps: params.deps,
    // An estimate, not a turn: nothing executes, so there is no tool-stage line to write.
    flow: undefined,
    replyChoice: observing ? undefined : { textChosen: false },
    muted: observing,
    // A pinned handoff names its target on one account; built as "no account" it reads as foreign and
    // turns into agent_choice, a larger schema than any conversation on that account is sent.
    ...(loaded.handoffConfig.mode === "pinned" &&
    loaded.handoffConfig.targetInstanceId != null
      ? {
          // biome-ignore lint/plugin/no-bigint-cast: the operator's saved setting, already a positive integer (readHandoffConfig), not a caller's id
          instanceId: BigInt(loaded.handoffConfig.targetInstanceId),
        }
      : {}),
  });
  const classify = toolClassifier(loaded);
  // The operator's display names, read once: the loaded definitions carry only the model-facing name.
  const labelOf = new Map<string, string>([
    ...loaded.documentSelections.map((d): [string, string] => [
      documentToolName(d.slug),
      d.name,
    ]),
    ...loaded.dataTableSelections.map((d): [string, string] => [
      dataTableQueryToolName(d.slug),
      d.name,
    ]),
  ]);
  const httpNames = loaded.httpToolDefs.map((d) => d.name);
  const codeNames = loaded.codeToolDefs.map((d) => d.name);
  if (httpNames.length || codeNames.length) {
    // One after another: both run on the scoped transaction's single connection.
    const [http, code] = await runScopedOn(base, params.ctx, async (db) => [
      await db.toolDefinition.findMany({
        where: { name: { in: httpNames } },
        select: { name: true, label: true },
      }),
      await db.codeToolDefinition.findMany({
        where: { name: { in: codeNames } },
        select: { name: true, label: true },
      }),
    ]);
    for (const d of [...http, ...code])
      labelOf.set(normalizeToolName(d.name), d.label);
  }
  const templateOf = new Map(
    loaded.documentSelections.map((d) => [
      documentToolName(d.slug),
      String(d.templateId),
    ]),
  );
  const floorTools = tools
    .map((tl): CallFloorTool => {
      const meta = (
        tl as {
          metadata?: {
            mcpServer?: McpServerMeta;
            mcpTool?: string;
            integrationInstanceId?: string;
          };
        }
      ).metadata;
      return {
        name: tl.name,
        // By where the tool came from when assembly says so: a name alone can be shared across
        // sources, and only one of them is offered.
        category: meta?.mcpServer
          ? "mcp"
          : meta?.integrationInstanceId
            ? "integration"
            : classify(tl.name).category,
        estimatedTokens: estimateTokens(
          JSON.stringify(convertToOpenAITool(tl)),
        ),
        ...(meta?.integrationInstanceId
          ? { integrationInstanceId: meta.integrationInstanceId }
          : {}),
        ...(!meta?.mcpServer &&
        !meta?.integrationInstanceId &&
        labelOf.has(tl.name)
          ? { label: labelOf.get(tl.name) }
          : {}),
        ...(templateOf.has(tl.name)
          ? { templateId: templateOf.get(tl.name) }
          : {}),
        ...(meta?.mcpServer && meta.mcpTool
          ? {
              mcp: {
                connectionId: meta.mcpServer.connectionId,
                tool: meta.mcpTool,
              },
            }
          : {}),
      };
    })
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  const grounded = !!loaded.ragConfig?.tools.includes("search_knowledge");
  const instructionsAddedBy = {
    grounding: grounded ? estimateTokens(GROUNDING_DIRECTIVE) : 0,
    mcp: estimateTokens(buildMcpContextSection(tools) ?? ""),
  };
  const instructionsAdded =
    instructionsAddedBy.grounding + instructionsAddedBy.mcp;
  const instructions = estimateTokens(agent.systemPrompt);
  return {
    engine: "llm",
    instructions,
    instructionsAdded,
    instructionsAddedBy,
    tools: floorTools,
    total:
      instructions +
      instructionsAdded +
      floorTools.reduce((sum, t) => sum + t.estimatedTokens, 0),
  };
}

// The id of the last AI message in the invoke result (for linking the TTS audio to its turn).
function lastAiMessageId(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { id?: unknown; getType?: () => string };
    const type = m?.getType?.();
    if (type === "ai" && typeof m.id === "string") return m.id;
  }
  return undefined;
}

export async function runPlaygroundTurn(
  params: PlaygroundTurnParams,
): Promise<PlaygroundTurnResult> {
  const threadId = resolvePlaygroundThread(
    params.threadId,
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  const turnId = params.turnId ?? crypto.randomUUID();
  const { result, usage, timing } = await asPlaygroundTurn(
    { ...params, threadId, turnId: () => turnId },
    () =>
      sumTurnUsage(threadId, () =>
        // The turn, its speech rewrite included, runs inside a sensitive scope that asks the turn's
        // TurnValueLog once one exists (src/lib/sensitive-scope.ts).
        withLateSensitiveScope((bindSensitive) =>
          runPlaygroundTurnOnce({ ...params, threadId, turnId }, bindSensitive),
        ),
      ),
  );
  return { ...result, usage, timing };
}

async function runPlaygroundTurnOnce(
  params: PlaygroundTurnParams,
  bindSensitive: (sensitive: () => boolean) => void,
): Promise<Omit<PlaygroundTurnResult, "usage" | "timing">> {
  const { ctx, agentId, message } = params;
  const tenantId = ctx.tenantId as bigint;
  const base = params.base ?? basePrisma;
  const text = message.trim();
  if (!text) throw new AppError("empty message", 400, "errors.emptyMessage");

  const threadId =
    params.threadId &&
    isValidPlaygroundThread(params.threadId, tenantId, agentId)
      ? params.threadId
      : newPlaygroundThreadId(tenantId, agentId);

  // One id correlates the ExecutionLog turn, the tool-call logs, the Langfuse trace and the
  // ledger rows.
  const turnId = params.turnId ?? crypto.randomUUID();
  // Execution-flow telemetry, tagged source=playground so it never pages an alert channel and stays
  // out of the dashboard's real view (the Logs page can still filter to it). Built before the graph
  // because the graph's retry callback writes to it.
  const flow: FlowContext = {
    tenantId,
    turnId,
    source: "playground",
    agentId,
    threadId,
    base,
  };
  // The agent is resolved before the spend ceiling is asked: a missing agent or unrunnable
  // model is a 404/400, never a 429 for a call that could not happen. The read is reused below.
  const loadedConfig = await loadDetachedConfig({
    ctx,
    agentId,
    threadId,
    base,
    overrides: params.overrides,
  });
  // The playground's token ceiling, before the graph is built and before a single provider call.
  // Its own number, never the inbox one: an operator burning the month testing must not be able to
  // silence the agent for customers, and the two ledgers are already told apart by `source`.
  await assertPlaygroundSpendCeiling({ tenantId, base, flow });

  // The reply's modality, decided once and by production's function, with the
  // operator's "answer in audio" switch standing in for the customer's voice note. No channel: the
  // playground plays the audio itself, in the default container.
  const plannedAudio = plannedReplyIsAudio(loadedConfig.ttsConfig, {
    userSentAudio: params.userSentAudio ?? false,
    contactVoiceReply: loadedConfig.contactVoiceReply,
    channelType: null,
    forceAudio: params.forceAudio,
  });
  const replyChoice: ReplyChoice = { textChosen: false };
  // Whether the fallback model wrote the reply, for the external check's request.
  let fallbackAnswered = false;
  // The model that answered once the fallback took the turn, for the stage's closing line.
  let answeredBy: { provider: string; model: string } | null = null;

  // The same factual-grounding check the inbox runs; its rows land in the trace after the graph's.
  const grounding = screensThisTurn(params)
    ? buildGroundingGate({
        cfg: loadedConfig.guardrails,
        reviewer: loadedConfig.groundingReviewer,
        reference: loadedConfig.groundingReference,
        flow,
        logValues: loadedConfig.logToolValues,
        sensitiveTools: sensitiveToolNamesOf(loadedConfig),
        sensitiveRead: () => turnValues.sensitive(),
        announce: (r) => {
          gTrace.push(traceGuardrail(r));
        },
        clock: {
          now: loadedConfig.promptOpts.now,
          timezone: loadedConfig.timezone,
        },
        makeModel: params.deps?.makeModel,
        langfuseCfg: loadedConfig.langfuseCfg,
      })
    : null;
  // The tools of the turn review's closed list this toolset built from the source the list means,
  // filled once the graph's tools are built below.
  const turnRuleExcuserNames = new Set<string>();
  // The same turn review the inbox runs, with its rows in the trace like grounding's.
  const turnReview = screensThisTurn(params)
    ? buildTurnReviewGate({
        cfg: loadedConfig.guardrails,
        reviewer: loadedConfig.turnReviewer,
        systemPrompt: loadedConfig.systemPrompt,
        flow,
        logValues: loadedConfig.logToolValues,
        sensitiveTools: sensitiveToolNamesOf(loadedConfig),
        sensitiveRead: () => turnValues.sensitive(),
        announce: (r) => {
          gTrace.push(traceGuardrail(r));
        },
        clock: {
          now: loadedConfig.promptOpts.now,
          timezone: loadedConfig.timezone,
        },
        makeModel: params.deps?.makeModel,
        langfuseCfg: loadedConfig.langfuseCfg,
        excusers: turnRuleExcuserNames,
      })
    : null;
  const { graph, callbacks, loaded, tools, traceLabels } =
    await buildPlaygroundGraph({
      ctx,
      agentId,
      threadId,
      base,
      deps: params.deps,
      overrides: params.overrides,
      turnId,
      flow,
      loaded: loadedConfig,
      // Skipped once the turn review decided the output, as in the inbox: its fallback wins.
      reviewReply: grounding
        ? (turn, reply) =>
            turnReview?.pending()
              ? Promise.resolve(null)
              : grounding.review(turn, reply)
        : undefined,
      revisionPlan: grounding?.revisionPlan,
      onReplyRevised: grounding?.revised,
      reviewCall: turnReview?.reviewCall,
      reviewsCall: turnReview?.reviewsCall,
      reviewTurnReply: turnReview?.reviewReply,
      turnReviewHalted: turnReview?.halted,
      spokenNotice: () =>
        spokenNoticeFor(
          loadedConfig.ttsConfig,
          plannedAudio && !replyChoice.textChosen,
        ),
      replyChoice,
      onModelRetry: ({ attempt, provider, model }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          provider,
          model,
          detail: { retriedEmptyResponse: attempt },
        }),
      onJsonHeldBack: () => emitJsonHeldBack(flow),
      onModelFallback: (info) => {
        fallbackAnswered = true;
        answeredBy = { provider: info.provider, model: info.model };
        emitFallbackAnswered(flow, "generate", loadedConfig.mc.provider, info);
      },
      // ATTRIBUTION, NOT A SECOND ALARM, which is why this one line is `info` while the failure it
      // describes is an error. The `generate` stage this call sits inside emits its OWN error when the
      // turn throws, and alert coalescing keys on (channel, stage, level): two `generate`/`error` events
      // for one failed turn bump one delivery to "×2" — or, losing the race on the coalesce window, send
      // two — so the operator is paged twice for one outage and the Logs show two errors for one failure.
      // The stage owns the alarm; this line exists only to say WHICH model died, because the stage is
      // labelled with the primary by construction and would otherwise blame the model that never made
      // the second call. `status` stays "error": the call did fail.
      onModelFallbackFailed: (info) =>
        emitFallbackFailed(flow, "generate", info),
      onModelFallbackUnavailable: ({ provider, model, reason }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          provider,
          model,
          detail: { fallbackUnavailable: reason },
        }),
      onThreadRead: (thread) => turnValues.read(thread),
      onHistoryTrim: ({ kept, dropped, tokens }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "info",
          status: "ok",
          detail: {
            historyKept: kept,
            historyDropped: dropped,
            historyTokens: tokens,
          },
        }),
    });
  for (const name of turnRuleExcusers(tools)) turnRuleExcuserNames.add(name);
  // NOTE: assigned rather than passed at construction: the debug mode is an agent setting, read by
  // `buildPlaygroundGraph` just now, and every callback above only fires during `graph.invoke`.
  flow.fullDetail = loaded.fullDetail;

  // The SAME guardrail gate the inbox path runs; announcements land in the trace, since there
  // is no conversation to put a note on. The human message id is minted before the screening (a
  // blocked turn links media to it), for every turn (a transcript note points at it), and it IS the
  // turn id: every turn leaves it in the thread, so a reopened session finds each turn's usage by it.
  const humanId = turnId;
  const saveInboundMedia = async (): Promise<string | undefined> =>
    params.userMedia
      ? ((await savePlaygroundMedia(base, {
          ctx,
          agentId,
          threadId,
          messageId: humanId,
          kind: params.userMedia.kind,
          mime: params.userMedia.mime,
          fileName: params.userMedia.fileName ?? null,
          bytes: params.userMedia.bytes,
        })) ?? undefined)
      : undefined;

  const gTrace: TraceGuardrail[] = [];
  // Whether text this turn wrote may be logged with its values (sensitive.ts, TurnValueLog).
  const turnValues = new TurnValueLog(
    loaded.logToolValues,
    sensitiveToolNames(tools),
  );
  bindSensitive(turnValues.sensitive);
  const screen = screensThisTurn(params)
    ? buildGuardrailGate({
        cfg: loaded.guardrails,
        apiKey: loaded.guardrailsApiKey,
        credentialBaseUrl: loaded.guardrailsCredentialBaseUrl,
        announce: (r) => {
          gTrace.push(traceGuardrail(r));
        },
        flow,
        systemPrompt: loaded.systemPrompt,
        logValues: turnValues.logged,
        sensitiveRead: turnValues.sensitive,
        sensitiveTools: sensitiveToolNames(tools),
        customerMessage: text,
        inputContext: async () => {
          const st = await graph.getState({
            configurable: { thread_id: threadId },
          });
          const msgs = (st?.values as { messages?: unknown } | undefined)
            ?.messages;
          return Array.isArray(msgs) ? (msgs as BaseMessage[]) : [];
        },
        makeModel: params.deps?.makeModel,
        langfuseCfg: loaded.langfuseCfg,
      })
    : notScreened;

  // INPUT direction, reproduced faithfully: a violation does not merely alter the reply, it skips
  // the graph. Returning the template while still invoking the agent would read the same to the
  // operator and be a different (and billed) thing, which is the half a reply-only check misses.
  const inGuard = await screen("input", text);
  if (guardrailTripped(inGuard)) {
    const blockedReply = screenedText(inGuard, text) ?? "";
    await upsertPlaygroundSession(
      base,
      ctx,
      agentId,
      threadId,
      params.titleHint ?? text,
    );
    // The graph never ran, so the thread holds neither the message nor the reply and a reload would
    // simply lose the turn. The note carries both, anchored to the last message the transcript
    // SHOWS (see lastRenderedMessageId), which is not always what the thread ends on.
    const blockedMediaId = await saveInboundMedia();
    await savePlaygroundTurnNote(base, {
      ctx,
      agentId,
      threadId,
      messageId: null,
      anchorMessageId: await lastRenderedMessageId(graph, threadId),
      userMessageId: humanId,
      // The RENDERED text, markers and all, because the rebuild unwraps them exactly as it does for
      // a turn that reached the thread. Storing the clean text would need a SECOND renderer, which
      // is what got the audio and file turns wrong to begin with.
      userText: text,
      reply: blockedReply,
      guardrails: [...gTrace],
    });
    return {
      reply: blockedReply,
      threadId,
      trace: [...gTrace],
      sources: [],
      suppressed: blockedReply === "",
      ...(blockedMediaId ? { userMediaId: blockedMediaId } : {}),
    };
  }
  // Everything screened before the graph belongs ahead of the graph's own entries in the trace.
  const beforeGraph = gTrace.length;

  // Dated with the instant the playground says it was written, simulation included, so
  // an operator testing "the customer comes back a week later" sees the history the way a real turn
  // would send it.
  const human = new HumanMessage({
    content: text,
    id: humanId,
    additional_kwargs: sentAtStamp(loaded.promptOpts.messageAt),
  });

  let result: Awaited<ReturnType<typeof graph.invoke>>;
  // So playground tool calls land in the Logs page, as a real turn's do in runLoadedTurn.
  const toolLogger = new ToolFlowLogger(flow, {
    logValues: loaded.logToolValues,
    tools,
    onModelInput: (m) => turnValues.heard(m),
  });
  turnValues.calledBy(() => toolLogger.calledTools());
  try {
    result = await withFlowStage(
      flow,
      "generate",
      {
        provider: loaded.mc.provider,
        model: loaded.mc.model,
        labelsOf: () => answeredBy,
        // A model call that read a sensitive tool's result can fail quoting it back.
        errorTextAllowed: () => !turnValues.sensitive(),
      },
      () =>
        graph.invoke(
          { messages: [human] },
          {
            recursionLimit: recursionLimitFor(loaded.maxToolCalls),
            configurable: { thread_id: threadId },
            // ToolFlowLogger so playground tool calls land in the Logs page (item 3), same as a
            // real turn does in runLoadedTurn.
            callbacks: [...callbacks, toolLogger],
          },
        ),
    );
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw toPlaygroundInvokeError(e);
  } finally {
    toolLogger.settle();
  }
  // Screen the reply BEFORE anything renders it, so the TTS synthesizes what would be delivered.
  // Same sentinel rule as the inbox's reactive path, so a reproduced silence token is not rendered.
  const draftedTurn = customerFacingReply(lastAssistantText(result.messages));
  const raw = draftedTurn.text;
  turnValues.read(result.messages);
  const hiddenNotes = hiddenNotesThisTurn(result.messages as BaseMessage[]);
  if (hiddenNotes.length > 0)
    emitFlowEvent(flow, {
      stage: "generate",
      status: "ok",
      // A note beside a sensitive call can repeat its arguments, or quote its result.
      detail: hiddenNotesDetail(hiddenNotes, turnValues.logged()),
    });
  // NOTE: the token must not stay in the THREAD either: the session is multi-turn on one thread and
  // the next turn would imitate it (runtime.ts rolls back the same way). Inline, since the playground
  // holds no claim on the thread. The TRACE keeps the raw token deliberately: it shows what the model
  // produced.
  if (draftedTurn.bySentinel) {
    emitFlowEvent(flow, {
      stage: "generate",
      level: "warn",
      status: "ok",
      detail: { silenceTokenSuppressed: true },
    });
    try {
      const plan = await undoRefusedTurn({
        checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
        graphThreadId: threadId,
        produced: result.messages as BaseMessage[],
        kind: "reactive",
      });
      if (plan.action !== "remove") {
        // NOTE: Named rather than silent, for the reason the inbox names it: the thread still holds a
        // message nobody was shown, and the next simulated turn will read it.
        logger.warn(
          "playground could not roll back a token-silenced turn: thread=%s reason=%s",
          threadId,
          plan.reason,
        );
      }
    } catch (err) {
      logger.warn(
        { err, threadId },
        "playground: could not roll back a token-silenced turn",
      );
    }
  }
  // A grounding decision stands even with no text: a revise that came back empty is what sets it.
  // Hand-overs are simulated here, so there is no transfer for it to yield to.
  // The turn review's fallback stands ahead of grounding's, as in the inbox.
  const groundingTrip = turnReview?.pending() ?? grounding?.pending() ?? null;
  const outGuard: GuardrailDecision = groundingTrip
    ? groundingTrip
    : raw
      ? await screen("output", raw)
      : { kind: "not-run" as const };
  let reply = screenedText(outGuard, raw) ?? "";
  // The operator's endpoint, as the inbox asks it: after the built-in screening, on what would go
  // out, unless that is already the operator's own text. Its line lands in the trace.
  const external = screensThisTurn(params)
    ? buildExternalCheck({
        cfg: loaded.guardrails,
        ctx: {
          tenantId,
          agentId,
          conversationId: null,
          chatwootConversationId: null,
          turnId,
          customerMessage: text,
        },
        secret: loaded.guardrailsExternalSecret,
        secretMissing: loaded.guardrailsExternalSecretMissing,
        logValues: turnValues.logged,
        flow,
        announce: (r) => {
          gTrace.push(traceGuardrail(r));
        },
        deps: params.deps?.externalCheck,
      })
    : null;
  if (external && reply && !screenedByOperator(outGuard)) {
    const judged = await external({
      text: reply,
      attachments: [],
      model: fallbackAnswered ? "fallback" : "primary",
      toolCalls: turnToolCalls(
        result.messages,
        loaded.guardrails.external.sendToolValues,
      ),
    });
    reply = screenedText(judged, reply) ?? "";
  }
  // NOTE: the next simulated turn reads the thread as production does, so a screening that changed
  // the reply leaves there what the simulated customer received, as in the inbox.
  if (reply !== raw)
    await rememberWhatWasSent({
      checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
      graphThreadId: threadId,
      produced: result.messages as BaseMessage[],
      sent: reply,
      logPrefix: "playground",
    });
  const trace: TraceEntry[] = [
    ...gTrace.slice(0, beforeGraph),
    // A call's verdict beside the call it judged, the rest after the graph's entries.
    ...withCallVerdicts(
      buildPlaygroundTrace(result.messages, traceLabels),
      gTrace.slice(beforeGraph),
    ),
  ];
  await upsertPlaygroundSession(
    base,
    ctx,
    agentId,
    threadId,
    params.titleHint ?? text,
  );

  // NOTE: the checkpointer holds the reply and not the verdict behind it, so every turn the guardrail
  // RAN on gets a note, clean verdicts included (see turn-notes.ts); empty `gTrace` means it never
  // ran. The two stores are not written atomically and cannot be: a second mount reopening the
  // session in that seconds-long window reads the raw reply, left open deliberately
  // (`.codex-review-waived`).
  if (gTrace.length > 0) {
    await savePlaygroundTurnNote(base, {
      ctx,
      agentId,
      threadId,
      messageId: lastAiMessageId(result.messages) ?? null,
      anchorMessageId: null,
      // The reply this annotates can be empty (the agent said nothing), and the rebuild drops an
      // empty AI message, so `messageId` alone is not always an id the transcript shows. The human
      // message always is, and it is the one the verdict belongs next to.
      userMessageId: humanId,
      userText: null,
      reply,
      guardrails: [...gTrace],
    });
  }

  // Persist the user's inbound media (best-effort) for replay on reopen.
  const userMediaId = await saveInboundMedia();

  // TTS reply: the agent's mode decides (mirror/preference), or the manual toggle forces it. Audio
  // is best-effort — synthesis failure falls back to the text reply.
  let ttsMediaId: string | undefined;
  // The same plan production delivers by: the operator hears no URL or e-mail,
  // and a reply that is only the introduction of its link, or one built to be read (too long, a
  // list, a run of prices), gets no audio. The items stay in `reply`.
  const spoken = planAudioReply(reply ?? "", loaded.ttsConfig);
  const asked =
    !!reply &&
    (params.forceAudio ||
      shouldReplyWithAudio(
        loaded.ttsConfig.mode,
        params.userSentAudio ?? false,
        loaded.contactVoiceReply,
      ));
  // The model chose text: the same line production writes, and no synthesis. Checked before
  // the too-long-for-audio gate, which only measures a reply still going as audio.
  const chosenText = asked && replyChoice.textChosen;
  if (chosenText) {
    emitFlowEvent(flow, {
      stage: "tts",
      level: "info",
      status: "skipped",
      detail: { sentAsText: "model_choice" },
    });
  }
  const audioAsked = asked && !chosenText;
  if (audioAsked) logTextInsteadOfAudio(flow, spoken);
  const wantAudio = audioAsked && !spoken.textOnly;
  if (wantAudio) {
    try {
      const tts = await synthesizeReply({
        tenantId,
        cfg: loaded.ttsConfig,
        text: spoken.speech,
        base,
        // NOTE: the playground synthesized WITHOUT the speech normalizer until now, so the operator
        // heard a different rendering of the same reply than the customer does, which is the one setting the
        // playground exists to let them test. Its usage is tagged source=playground (out of the
        // dashboard) and its flow lines never page an alert channel.
        deps: {
          fetchImpl: params.deps?.ttsFetch,
          normalizeSpeech: buildSpeechNormalizer(loaded, {
            makeModel: params.deps?.makeModel,
            callbacks: {
              tenantId,
              threadId,
              base,
              source: "playground",
              turnId,
            },
            flow,
          }),
        },
        flow,
      });
      const aiId = lastAiMessageId(result.messages);
      if (tts && aiId) {
        ttsMediaId =
          (await savePlaygroundMedia(base, {
            ctx,
            agentId,
            threadId,
            messageId: aiId,
            kind: "tts_audio",
            mime: tts.mime,
            fileName: tts.fileName,
            bytes: tts.audio,
          })) ?? undefined;
      }
    } catch (e) {
      logger.warn(
        "playground: tts synthesis failed: %s",
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  // Signed only here, on the way to the operator's screen, by production's own function: not
  // in the thread (production signs at delivery) and not in the TTS text (production's audio branch
  // is unsigned). See docs/signature.md.
  const previewSig = signatureFor(
    loaded.signatureConfig,
    loaded.promptVars,
    loaded.promptOpts,
  );
  const [signedReply = reply] = previewSig
    ? attachSignature([reply], previewSig, loaded.signatureConfig)
    : [reply];

  return {
    reply: signedReply,
    threadId,
    trace,
    sources: collectTraceSources(trace),
    suppressed: suppressedByGuardrail({ guardrails: gTrace, reply }),
    ...(userMediaId ? { userMediaId } : {}),
    ...(ttsMediaId ? { ttsMediaId } : {}),
  };
}

export interface PlaygroundFollowupParams {
  ctx: TenantContext;
  agentId: bigint;
  threadId?: string;
  // Optional operator-supplied situation note; overrides the default "inactive for ~N min" summary.
  context?: string;
  // Run the agent's guardrails over this turn (default true). See `screensThisTurn`.
  guardrails?: boolean;
  overrides?: AgentConfigOverrides;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
}

export interface PlaygroundFollowupResult {
  reply: string;
  threadId: string;
  trace: TraceEntry[];
  sources: TraceSource[];
  // The agent chose not to follow up (empty reply) — a legitimate, common outcome, surfaced so the
  // UI can say "stayed silent" instead of rendering an empty bubble.
  silent: boolean;
  // The agent DID write a follow-up and the guardrail removed it. Mutually exclusive with `silent`:
  // both mean nothing is sent, and only this one has a verdict behind it.
  suppressed: boolean;
  // The step only applies its labels and resolves, with no model call (see closesWithoutModel).
  closesOnly: boolean;
  // What the simulated follow-up spent, and how long it took (see PlaygroundTurnResult).
  usage: TurnUsage;
  timing: TurnTiming;
}

// Simulate a proactive follow-up in the playground: inject the SAME inactivity nudge the scheduler
// would (renderNudge), let the agent DECIDE whether to message, and return what it would say — with
// NO Chatwoot post, no service-window gate, no watermark. The playground always lets the bot message
// (canMessageCustomer = true; there is no human assignee here). The instructions + configured window
// come from the agent's own follow-up settings so the simulation matches production; the enabled
// toggle is ignored (test the behavior before turning it on).
export async function runPlaygroundFollowup(
  params: PlaygroundFollowupParams,
): Promise<PlaygroundFollowupResult> {
  const threadId = resolvePlaygroundThread(
    params.threadId,
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  const turnId = crypto.randomUUID();
  const { result, usage, timing } = await asPlaygroundTurn(
    { ...params, threadId, turnId: () => turnId },
    () =>
      sumTurnUsage(threadId, () =>
        withLateSensitiveScope((bindSensitive) =>
          runPlaygroundFollowupOnce(
            { ...params, threadId },
            turnId,
            bindSensitive,
          ),
        ),
      ),
  );
  return { ...result, usage, timing };
}

async function runPlaygroundFollowupOnce(
  params: PlaygroundFollowupParams,
  turnId: string,
  bindSensitive: (sensitive: () => boolean) => void,
): Promise<Omit<PlaygroundFollowupResult, "usage" | "timing">> {
  const { ctx, agentId } = params;
  const tenantId = ctx.tenantId as bigint;
  const base = params.base ?? basePrisma;

  const threadId =
    params.threadId &&
    isValidPlaygroundThread(params.threadId, tenantId, agentId)
      ? params.threadId
      : newPlaygroundThreadId(tenantId, agentId);

  // The entry point minted the turn id, so a failure is reported under the same one. Tagged
  // source=playground (never pages an alert channel, stays out of the dashboard); built before the
  // graph because the graph's retry callback writes to it.
  const flow: FlowContext = {
    tenantId,
    turnId,
    source: "playground",
    agentId,
    threadId,
    base,
  };
  // The agent is resolved before the spend ceiling is asked: a missing agent or unrunnable
  // model is a 404/400, never a 429 for a call that could not happen. The read is reused below.
  // The SAME widening production applies: the directive asks for `skip_reply`, which is
  // operator-revocable, and without it the simulation replies where production stays silent.
  const loadedConfig = withFollowupSilenceChannel(
    await loadDetachedConfig({
      ctx,
      agentId,
      threadId,
      base,
      overrides: params.overrides,
    }),
  );
  // Draft settings (if present) drive the follow-up instructions/delay so the simulation matches
  // what the operator is editing live; otherwise the saved settings.
  const agent = await runScopedOn(base, ctx, (db) =>
    db.agent.findUnique({ where: { id: agentId }, select: { settings: true } }),
  );
  const settings = params.overrides?.settings ?? agent?.settings;
  const followUp = readFollowUpConfig(settings);
  // The playground previews the FIRST step's message (the simulation has no real schedule). Post
  // actions (label/resolve) are NOT applied here — there is no real conversation to act on.
  const firstStep = followUp.steps[0];
  // A sequence whose only step is an empty closer reaches no model in production, so the preview
  // does not either: it says what the step does instead of showing a message nobody would get.
  if (firstStep && closesWithoutModel(firstStep, followUp.steps.length === 1)) {
    return {
      reply: "",
      threadId,
      trace: [],
      sources: [],
      silent: false,
      suppressed: false,
      closesOnly: true,
    };
  }
  // The playground's token ceiling, before the graph is built and before a single provider call.
  // Its own number, never the inbox one: an operator burning the month testing must not be able to
  // silence the agent for customers, and the two ledgers are already told apart by `source`.
  await assertPlaygroundSpendCeiling({ tenantId, base, flow });

  const { graph, callbacks, loaded, tools, traceLabels } =
    await buildPlaygroundGraph({
      ctx,
      agentId,
      threadId,
      base,
      deps: params.deps,
      overrides: params.overrides,
      turnId,
      flow,
      loaded: loadedConfig,
      silenceProtocol: true,
      onModelRetry: ({ attempt, provider, model }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          provider,
          model,
          detail: { retriedEmptyResponse: attempt },
        }),
      onJsonHeldBack: () => emitJsonHeldBack(flow),
      onModelFallback: (info) =>
        emitFallbackAnswered(flow, "generate", loadedConfig.mc.provider, info),
      // ATTRIBUTION, NOT A SECOND ALARM, which is why this one line is `info` while the failure it
      // describes is an error. The `generate` stage this call sits inside emits its OWN error when the
      // turn throws, and alert coalescing keys on (channel, stage, level): two `generate`/`error` events
      // for one failed turn bump one delivery to "×2" — or, losing the race on the coalesce window, send
      // two — so the operator is paged twice for one outage and the Logs show two errors for one failure.
      // The stage owns the alarm; this line exists only to say WHICH model died, because the stage is
      // labelled with the primary by construction and would otherwise blame the model that never made
      // the second call. `status` stays "error": the call did fail.
      onModelFallbackFailed: (info) =>
        emitFallbackFailed(flow, "generate", info),
      onModelFallbackUnavailable: ({ provider, model, reason }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "warn",
          status: "ok",
          provider,
          model,
          detail: { fallbackUnavailable: reason },
        }),
      onThreadRead: (thread) => followupValues.read(thread),
      onHistoryTrim: ({ kept, dropped, tokens }) =>
        emitFlowEvent(flow, {
          stage: "generate",
          level: "info",
          status: "ok",
          detail: {
            historyKept: kept,
            historyDropped: dropped,
            historyTokens: tokens,
          },
        }),
    });
  // Same reason as the turn path above: set after the settings read, before any callback can emit.
  flow.fullDetail = loaded.fullDetail;

  const summary = params.context?.trim()
    ? clipText(params.context.trim(), 500)
    : `The customer has been inactive for about ${
        firstStep ? stepDelayMinutes(firstStep) : 60
      } minutes.`;
  const nudge: AgentNudge = {
    source: "followup",
    kind: "inactivity",
    summary,
    instructions: firstStep?.instructions || undefined,
  };

  let result: Awaited<ReturnType<typeof graph.invoke>>;
  // From the loaded config, which reads this block off the SAVED bag — never from `settings` here,
  // which is the draft. Recording policy does not follow a draft (see `prepare.ts`), and this line
  // reading it separately is how the follow-up path came to answer differently from the turn path.
  const nudgeToolLogger = new ToolFlowLogger(flow, {
    logValues: loaded.logToolValues,
    tools,
    onModelInput: (m) => followupValues.heard(m),
  });
  // Whether text this turn wrote may be logged with its values (sensitive.ts, TurnValueLog).
  const followupValues = new TurnValueLog(
    loaded.logToolValues,
    sensitiveToolNames(tools),
  );
  followupValues.calledBy(() => nudgeToolLogger.calledTools());
  bindSensitive(followupValues.sensitive);
  try {
    result = await graph.invoke(
      // HUMAN turn, not SystemMessage: the agent node prepends the only system prompt; a second
      // system message makes strict providers (Google) reject the call. See graph.ts agentNode.
      {
        messages: [
          new HumanMessage({
            content: renderNudge(
              nudge,
              true,
              // Same question production answers, asked the same way and of the same thing: THIS
              // turn's assembled toolset. An agent with no `skip_reply` bound would answer a
              // directive naming it with TEXT — a simulation showing a message where production
              // stays silent.
              followupSilenceChannel(loadedConfig, tools),
            ),
            // NOTE: the turn's id, as on a user turn: a reopened session finds the follow-up's
            // usage through it.
            id: turnId,
            additional_kwargs: playgroundNudgeMarker(),
          }),
        ],
      },
      {
        recursionLimit: recursionLimitFor(loadedConfig.maxToolCalls),
        configurable: { thread_id: threadId },
        callbacks: [...callbacks, nudgeToolLogger],
      },
    );
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw toPlaygroundInvokeError(e);
  } finally {
    nudgeToolLogger.settle();
  }
  // Same silence contract as production (runAgentNudge): the skip sentinel / narrated-emptiness is
  // "stayed silent", and a stray sentinel is stripped so it never shows in the simulated reply.
  followupValues.read(result.messages);
  const draftedNudge = proactiveReply(lastAssistantText(result.messages));
  const drafted = draftedNudge.text;
  // NOTE: production's `takeBackUndeliveredSilence`, inline: a silent follow-up that WROTE something
  // left it in this multi-turn thread. The REACTIVE plan, because the proactive one finds its slice by
  // the nudge marker, which this conversation-less directive lacks; the reactive plan removes the
  // trailing assistant run, which is exactly the sentinel answer, and the directive stays.
  if (draftedNudge.silent && draftedNudge.wroteText) {
    try {
      const plan = await undoRefusedTurn({
        checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
        graphThreadId: threadId,
        produced: result.messages as BaseMessage[],
        kind: "reactive",
      });
      if (plan.action !== "remove") {
        logger.warn(
          "playground could not take a silent follow-up's words back out: thread=%s reason=%s",
          threadId,
          plan.reason,
        );
      }
    } catch (err) {
      logger.warn(
        { err, threadId },
        "playground: could not take a silent follow-up's words back out",
      );
    }
  }
  // OUTPUT direction only, exactly as the inbox's proactive path: a follow-up answers
  // no question, so there is no customer message for the relevance check to judge, and the gate
  // drops that check structurally when none is passed. A `silent` verdict reads as silence here for
  // the same reason it does in production — the customer gets nothing either way.
  const gTrace: TraceGuardrail[] = [];
  const screen = screensThisTurn(params)
    ? buildGuardrailGate({
        cfg: loaded.guardrails,
        apiKey: loaded.guardrailsApiKey,
        credentialBaseUrl: loaded.guardrailsCredentialBaseUrl,
        announce: (r) => {
          gTrace.push(traceGuardrail(r));
        },
        flow,
        systemPrompt: loaded.systemPrompt,
        logValues: followupValues.logged,
        sensitiveRead: followupValues.sensitive,
        makeModel: params.deps?.makeModel,
        langfuseCfg: loaded.langfuseCfg,
        proactive: true,
      })
    : notScreened;
  const outGuard = drafted
    ? await screen("output", drafted)
    : ({ kind: "not-run" } as const);
  const reply = screenedText(outGuard, drafted) ?? "";
  if (reply !== drafted)
    await rememberWhatWasSent({
      checkpointer: params.deps?.checkpointer ?? (await getCheckpointer()),
      graphThreadId: threadId,
      produced: result.messages as BaseMessage[],
      sent: reply,
      logPrefix: "playground",
    });
  // "Nothing is sent" has two causes here and the operator needs them apart: the agent deciding a
  // follow-up is not warranted, and the guardrail removing one it did write. Reported as the
  // former, the second renders as "the agent chose not to send anything" and the verdict that
  // explains the silence is thrown away with the trace.
  // Defined on `drafted`, not on the sentinel: a model that answers with nothing at all is the
  // agent staying silent too, and only a follow-up that HAD text and lost it is a suppression.
  const suppressed = drafted.length > 0 && reply.length === 0;
  const silent = reply.length === 0 && !suppressed;
  const trace: TraceEntry[] = [
    ...buildPlaygroundTrace(result.messages, traceLabels),
    ...gTrace,
  ];
  if (gTrace.length > 0) {
    await savePlaygroundTurnNote(base, {
      ctx,
      agentId,
      threadId,
      messageId: lastAiMessageId(result.messages) ?? null,
      anchorMessageId: null,
      // No user message to hang it on: a follow-up is a nudge, and the rebuild renders a nudge as
      // an assistant turn alone. An annotation whose reply was empty therefore lands at the end,
      // which for a follow-up is where it happened anyway.
      userMessageId: null,
      userText: null,
      reply,
      guardrails: [...gTrace],
    });
  }
  // Bump the session (or create one titled by the first message if the follow-up is the first turn).
  await upsertPlaygroundSession(base, ctx, agentId, threadId, "");
  // Signed like the reactive turn, since `runAgentNudge` signs the proactive message too.
  // `attachSignature` declines the empty case, so a silent or suppressed follow-up stays as it was.
  const followUpSig = signatureFor(
    loaded.signatureConfig,
    loaded.promptVars,
    loaded.promptOpts,
  );
  const [signedFollowUp = reply] = followUpSig
    ? attachSignature([reply], followUpSig, loaded.signatureConfig)
    : [reply];
  return {
    reply: signedFollowUp,
    threadId,
    trace,
    sources: collectTraceSources(trace),
    silent,
    suppressed,
    closesOnly: false,
  };
}

export interface PlaygroundTranscribeOnlyParams {
  ctx: TenantContext;
  agentId: bigint;
  file: File;
  // Live draft (live-edit popup): its STT config overrides the saved one, so an unsaved credential
  // can be tested without persisting it first.
  overrides?: AgentConfigOverrides;
  base?: PrismaClient;
  sttDeps?: { fetchImpl?: typeof fetch };
}

// STT-only step for the playground UI: transcribe the uploaded voice note so the console can show
// the transcription IMMEDIATELY, before the (slower) agent turn runs. The full turn is a second
// call that receives this transcription back, skipping a redundant STT round trip (and the doubled
// latency it would add before the reply).
export async function runPlaygroundTranscribe(
  params: PlaygroundTranscribeOnlyParams,
): Promise<{ transcription: string }> {
  const { bytes, mimeType } = await normalizeAudioUpload(params.file);
  const transcription = await transcribePlaygroundAudio({
    ctx: params.ctx,
    agentId: params.agentId,
    audio: bytes,
    mimeType,
    base: params.base,
    deps: params.sttDeps,
    settings: params.overrides?.settings,
    // A step of its own, before any turn exists. No agent on the context: one that names an agent
    // also has to carry its debug mode, which this step never loads.
    flow: {
      tenantId: params.ctx.tenantId as bigint,
      turnId: crypto.randomUUID(),
      source: "playground",
      base: params.base,
    },
  });
  return { transcription };
}

export interface PlaygroundAudioParams {
  ctx: TenantContext;
  agentId: bigint;
  file: File;
  threadId?: string;
  overrides?: AgentConfigOverrides;
  forceAudio?: boolean;
  // See `screensThisTurn`. Forwarded to the turn this delegates to.
  guardrails?: boolean;
  // A transcription already produced by the transcribe-only step (the UI's two-step flow). When
  // present, STT is skipped here — no redundant round trip, no doubled latency before the reply.
  transcription?: string;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
  sttDeps?: { fetchImpl?: typeof fetch };
}

export interface PlaygroundAudioResult extends PlaygroundTurnResult {
  // The cleaned transcription shown to the operator (may be empty for inaudible audio — the agent
  // still receives the production "inaudible voice note" marker so the test stays faithful).
  transcription: string;
}

// Voice-note round trip in the playground: transcribe the uploaded audio with the agent's STT
// provider (unless a transcription is supplied), render it as the SAME <mensagem-de-audio> the
// production inbound path feeds the agent, then run a normal turn. Returns the transcription (for
// display) plus the reply/trace.
export async function runPlaygroundAudioTurn(
  params: PlaygroundAudioParams,
): Promise<PlaygroundAudioResult> {
  const { ctx, agentId, file } = params;
  // The voice note's transcription runs before the turn, so the turn's id and thread are
  // settled here, and a failure in either step is reported as the same turn.
  const threadId = resolvePlaygroundThread(
    params.threadId,
    ctx.tenantId as bigint,
    agentId,
  );
  const turnId = crypto.randomUUID();
  return asPlaygroundTurn(
    { ctx, agentId, threadId, base: params.base, turnId: () => turnId },
    async () => {
      const { bytes, mimeType } = await normalizeAudioUpload(file);

      // Reuse the transcribe-only step's result when supplied (the UI shows it early); otherwise
      // transcribe here. Either way the live draft's STT config overrides the saved one.
      const transcription =
        params.transcription !== undefined
          ? params.transcription
          : await transcribePlaygroundAudio({
              ctx,
              agentId,
              audio: bytes,
              mimeType,
              base: params.base,
              deps: params.sttDeps,
              settings: params.overrides?.settings,
              // The turn's own id and thread; no agent, as in the transcribe-only step.
              flow: {
                tenantId: ctx.tenantId as bigint,
                turnId,
                source: "playground",
                threadId,
                base: params.base,
              },
            });

      // Faithful rendering: the agent sees exactly what production would feed it for a voice note.
      const message = renderInboundMessage({
        text: "",
        transcribedText: transcription,
        attachmentTypes: ["audio"],
      });
      const turn = await runPlaygroundTurn({
        ctx,
        agentId,
        message,
        threadId,
        turnId,
        // Title the session by the clean transcription, not the <mensagem-de-audio> wrapper.
        titleHint: transcription,
        overrides: params.overrides,
        guardrails: params.guardrails,
        // Persist the recording for replay, and let TTS "mirror" trigger (the user sent audio).
        userMedia: {
          kind: "user_audio",
          mime: mimeType ?? "audio/webm",
          fileName: file.name || "recording.webm",
          bytes,
        },
        userSentAudio: true,
        forceAudio: params.forceAudio,
        base: params.base,
        deps: params.deps,
      });
      return { transcription, ...turn };
    },
  );
}

const MAX_FILE_BYTES = 25 * 1024 * 1024;

// Size check + read bytes for an uploaded image/document, shared by the extract-only step and the
// full file turn. (Unlike audio there is no type guard — extractPlaygroundFile reports an
// unsupported type as kind: "unsupported" rather than throwing.)
async function readFileUpload(file: File): Promise<ArrayBuffer> {
  if (file.size > MAX_FILE_BYTES) {
    throw new AppError("file too large", 413, "errors.fileTooLarge");
  }
  return file.arrayBuffer();
}

export type PlaygroundExtractKind = "image" | "document" | "unsupported";

export interface PlaygroundExtractOnlyParams {
  ctx: TenantContext;
  agentId: bigint;
  file: File;
  // The session the file is being sent into, so the read is billed to it. Absent or
  // foreign, a fresh thread is minted and returned, and the turn that follows runs on it.
  threadId?: string;
  // Live draft (live-edit popup): its vision config overrides the saved one (test an unsaved key).
  overrides?: AgentConfigOverrides;
  base?: PrismaClient;
  visionDeps?: { fetchImpl?: typeof fetch };
}

// Vision-only step for the playground UI: extract the uploaded file so the console can show the
// extracted content IMMEDIATELY, before the (slower) agent turn runs. The full turn is a second
// call that receives this extraction back, skipping a redundant vision round trip (and the doubled
// latency it would add before the reply).
export async function runPlaygroundExtract(
  params: PlaygroundExtractOnlyParams,
): Promise<{
  kind: PlaygroundExtractKind;
  extracted: string;
  threadId: string;
  // The id the read was billed under. The file turn that follows is handed it back, so the read and
  // the reply are one turn in the ledger as they are on screen.
  turnId: string;
  usage: TurnUsage;
  timing: TurnTiming;
}> {
  const threadId = resolvePlaygroundThread(
    params.threadId,
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  // Log the read as a `vision` stage on the Logs page (source=playground). This is step 1 of the
  // two-step UI flow, so the extraction runs HERE (step 2 reuses the result and skips it).
  const turnId = crypto.randomUUID();
  return asPlaygroundTurn(
    { ...params, threadId, turnId: () => turnId },
    async () => {
      const bytes = await readFileUpload(params.file);
      const flow: FlowContext = {
        tenantId: params.ctx.tenantId as bigint,
        turnId,
        source: "playground",
        agentId: params.agentId,
        threadId,
        base: params.base,
      };
      const {
        result: { kind, text },
        usage,
        timing,
      } = await sumTurnUsage(threadId, () =>
        extractPlaygroundFile({
          ctx: params.ctx,
          agentId: params.agentId,
          file: bytes,
          mimeType: params.file.type || null,
          base: params.base,
          deps: params.visionDeps,
          settings: params.overrides?.settings,
          flow,
        }),
      );
      return { kind, extracted: text, threadId, turnId, usage, timing };
    },
  );
}

export interface PlaygroundFileParams {
  ctx: TenantContext;
  agentId: bigint;
  file: File;
  threadId?: string;
  overrides?: AgentConfigOverrides;
  forceAudio?: boolean;
  // See `screensThisTurn`. Forwarded to the turn this delegates to.
  guardrails?: boolean;
  // An extraction already produced by the extract-only step (the UI's two-step flow). When both are
  // present, vision is skipped here — no redundant round trip, no doubled latency before the reply.
  kind?: PlaygroundExtractKind;
  extracted?: string;
  // The id the extract-only step billed its read under, sent back by the console. Checked before it
  // is used, since it arrives from the request: see `claimReadTurnId`.
  turnId?: string;
  base?: PrismaClient;
  deps?: PlaygroundDeps;
  visionDeps?: { fetchImpl?: typeof fetch };
}

export interface PlaygroundFileResult extends PlaygroundTurnResult {
  // What the extractor produced, for display: "image" | "document" | "unsupported".
  kind: PlaygroundExtractKind;
  // The extracted content (empty for unsupported files).
  extracted: string;
}

// The vision provider/model that read a playground file, for the trace label (which reader ran —
// e.g. openai-compatible for a local Qwen). Draft settings win; else the saved agent settings.
// Playground-only read; falls back to a generic label if the agent/config vanished.
async function resolveVisionLabel(
  base: PrismaClient,
  ctx: TenantContext,
  agentId: bigint,
  draftSettings: unknown,
): Promise<{ provider: string; model: string | null }> {
  const cfg =
    draftSettings !== undefined
      ? readVisionConfig(draftSettings)
      : await runScopedOn(base, ctx, async (db) => {
          const agent = await db.agent.findUnique({
            where: { id: agentId },
            select: { settings: true },
          });
          return agent ? readVisionConfig(agent.settings) : null;
        });
  return { provider: cfg?.provider ?? "vision", model: cfg?.model || null };
}

// The read's id, when the console hands one back with the file turn, only if it is still a read
// waiting for its turn. The id becomes the turn's human message id, and a message id
// the thread already holds would REPLACE that message (the messages reducer merges by id), so an id
// replayed from an earlier turn is refused, not trusted. What proves it is a pending read: ledger
// rows on this thread under it, all of them the read's own, and nothing else in the thread under it
// yet (no message, no saved media). Anything else gets a fresh id; the read then stays in the
// session total without a line of its own, which is what a malformed request deserves.
async function claimReadTurnId(
  base: PrismaClient,
  ctx: TenantContext,
  threadId: string,
  candidate: string | undefined,
  checkpointer?: BaseCheckpointSaver,
): Promise<string | null> {
  if (!candidate || !UUID_RE.test(candidate)) return null;
  const tenantId = ctx.tenantId as bigint;
  const rows = await runScopedOn(base, ctx, (db) =>
    db.llmUsage.findMany({
      where: { tenantId, threadId, turnId: candidate },
      select: { node: true },
    }),
  );
  if (rows.length === 0 || rows.some((r) => r.node !== "vision")) return null;
  const media = await listThreadMedia(ctx, threadId, base);
  if (media.some((m) => m.messageId === candidate)) return null;
  const tuple = await (checkpointer ?? (await getCheckpointer())).getTuple({
    configurable: { thread_id: threadId },
  });
  const messages = (
    tuple?.checkpoint?.channel_values as { messages?: unknown } | undefined
  )?.messages;
  if (
    Array.isArray(messages) &&
    messages.some((m) => (m as { id?: unknown }).id === candidate)
  )
    return null;
  return candidate;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Image/document round trip in the playground: extract the uploaded file with the agent's vision
// provider (unless an extraction is supplied), render it as the SAME marker the production inbound
// path feeds the agent (<imagem> / <documento> / "could not extract"), then run a normal turn.
// Returns the extraction + the reply.
export async function runPlaygroundFileTurn(
  params: PlaygroundFileParams,
): Promise<PlaygroundFileResult> {
  const threadId = resolvePlaygroundThread(
    params.threadId,
    params.ctx.tenantId as bigint,
    params.agentId,
  );
  // The file read below and the turn after it are one turn to the operator, so one sum covers both.
  // The id is only known once the read id the console sent has been checked, inside the turn; until
  // then a failure is reported under a fresh one.
  let turnId: string = crypto.randomUUID();
  const { result, usage, timing } = await asPlaygroundTurn(
    { ...params, threadId, turnId: () => turnId },
    () =>
      sumTurnUsage(threadId, () =>
        runPlaygroundFileTurnOnce({ ...params, threadId }, (id) => {
          turnId = id;
        }),
      ),
  );
  return { ...result, usage, timing };
}

async function runPlaygroundFileTurnOnce(
  params: PlaygroundFileParams & { threadId: string },
  onTurnId: (turnId: string) => void,
): Promise<PlaygroundFileResult> {
  const { ctx, agentId, file } = params;
  const tenantId = ctx.tenantId as bigint;
  const base = params.base ?? basePrisma;
  const bytes = await readFileUpload(file);
  const turnId =
    (await claimReadTurnId(
      base,
      ctx,
      params.threadId,
      params.turnId,
      params.deps?.checkpointer,
    )) ?? crypto.randomUUID();
  onTurnId(turnId);

  // Reuse the extract-only step's result when supplied (the UI shows it early); otherwise extract
  // here (logging a `vision` stage). Either way the live draft's vision config overrides the saved one.
  const { kind, text } =
    params.kind !== undefined && params.extracted !== undefined
      ? { kind: params.kind, text: params.extracted }
      : await extractPlaygroundFile({
          ctx,
          agentId,
          file: bytes,
          mimeType: file.type || null,
          base: params.base,
          deps: params.visionDeps,
          settings: params.overrides?.settings,
          flow: {
            tenantId,
            turnId,
            source: "playground",
            agentId,
            threadId: params.threadId,
            base,
          },
        });

  // Faithful rendering: the agent sees exactly what production would feed it for this attachment.
  const message =
    kind === "image"
      ? renderInboundMessage({
          text: "",
          imageDescription: text,
          attachmentTypes: ["image"],
        })
      : kind === "document"
        ? renderInboundMessage({
            text: "",
            extractedText: text,
            attachmentTypes: ["file"],
          })
        : renderInboundMessage({
            text: "",
            attachmentTypes: ["file"],
            attachmentName: file.name || null,
          });

  const turn = await runPlaygroundTurn({
    ctx,
    agentId,
    message,
    threadId: params.threadId,
    titleHint: file.name || text || "arquivo",
    turnId,
    overrides: params.overrides,
    guardrails: params.guardrails,
    // Persist the uploaded file for replay (best-effort).
    userMedia: {
      kind: "user_file",
      mime: file.type || "application/octet-stream",
      fileName: file.name || null,
      bytes,
    },
    forceAudio: params.forceAudio,
    base: params.base,
    deps: params.deps,
  });

  // Inject a `vision` entry at the HEAD of the trace so the read shows in "Execution details" — it
  // ran BEFORE the graph, so it is not in the message-derived trace. Unsupported files read nothing.
  const visionTrace: TraceEntry[] = [];
  if (kind === "image" || kind === "document") {
    const label = await resolveVisionLabel(
      base,
      ctx,
      agentId,
      params.overrides?.settings,
    );
    visionTrace.push(
      buildVisionTraceEntry({
        mediaKind: kind,
        provider: label.provider,
        model: label.model,
        text,
      }),
    );
  }
  return {
    kind,
    extracted: text,
    ...turn,
    trace: [...visionTrace, ...turn.trace],
  };
}

/**
 * The agent as a call from the playground hears it: the rendered prompt and the playground's own
 * toolset (conversation tools simulated, the rest real), narrowed to what a call may use.
 */
export async function loadPlaygroundVoiceAgent(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<VoiceAgent> {
  const threadId = newPlaygroundThreadId(ctx.tenantId as bigint, agentId);
  const loaded = await loadPlaygroundConfig({
    ctx,
    agentId,
    threadId,
    base,
    chatModelUnused: true,
  });
  // A call delivers no document and waits its own deadline on an HTTP tool, as in production
  // (`loadVoiceAgent`).
  const all = await buildPlaygroundToolset(
    { ...loaded, documentSelections: [] },
    {
      ctx,
      threadId,
      base,
      flow: undefined,
      replyChoice: undefined,
      httpToolTimeoutMs: CALL_HTTP_TOOL_TIMEOUT_MS,
      outboundFetch: invocationDeadlineFetch(),
    },
  );
  return voiceAgentFrom(loaded.systemPrompt, all);
}
