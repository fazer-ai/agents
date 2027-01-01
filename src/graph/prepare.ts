import type { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import { isValidHttpUrl } from "@/client/lib/validation";
import config from "@/config";
import {
  type ModelOverride,
  resolveModelOverride,
} from "@/graph/model-override";
import type { QuoteChannel } from "@/graph/quote";
import {
  caseHoldOn,
  type ResolveCaseHold,
  resolveCaseHoldFor,
} from "@/graph/resolve-labels";
import { sayInCall, scopedNoEffect } from "@/graph/tools/call-scope";
import {
  choiceCheckOverridden,
  readChoiceCheckConfig,
} from "@/graph/tools/choice-check-settings";
import { type ChoiceCheck, choiceCheck } from "@/graph/tools/customer-choice";
import { modelVisibleLabels } from "@/graph/tools/label-view";
import type { LabelWriteReporter } from "@/graph/tools/label-writes";
import {
  applyToolPreconditions,
  preconditionFlowEvent,
  preconditionStateLoader,
  unmatchedPreconditionEvent,
} from "@/graph/tools/precondition";
import { parseDbId } from "@/lib/db-id";
import type { PermitClass } from "@/lib/semaphore";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { readLimitsConfig } from "@/modules/agents/limits";
import { isMonitoring } from "@/modules/agents/mode";
import { readResolveLabels } from "@/modules/agents/resolve-labels";
import {
  readAllowedLabels,
  readAllowedPriorities,
  readLabelRemoval,
  readOutsideAllowedLabels,
  readProtectedLabels,
  readToolGuidance,
  readWritableAttributes,
  type WritableAttribute,
} from "@/modules/agents/tool-guidance";
import {
  readToolPreconditions,
  type ToolPrecondition,
} from "@/modules/agents/tool-preconditions";
import {
  buildAppointmentContextSection,
  loadAppointmentContext,
} from "@/modules/appointments/context";
import { appointmentSideEffects } from "@/modules/appointments/side-effect";
import { parseSchedule, type Schedule } from "@/modules/business-hours/hours";
import { readSchedule } from "@/modules/business-hours/service";
import type {
  AttributeRefusal,
  AttributeRefusalReporter,
} from "@/modules/chatwoot/attribute-rules";
import {
  ATTRIBUTE_SCOPES,
  attributeBagsFrom,
  buildAttributeContextSection,
  buildContactFieldsSection,
  isAttributeContextEmpty,
  readAttributeContextConfig,
  selectedAttributeValues,
} from "@/modules/chatwoot/attributes";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  type ContactFieldsConfig,
  contactFieldValuesFrom,
  readContactFieldsConfig,
} from "@/modules/chatwoot/contact-fields";
import { mirroredContactIdentifier } from "@/modules/chatwoot/contact-identifier";
import {
  type KanbanContext,
  loadKanbanContext,
} from "@/modules/chatwoot/kanban";
import { literalForChatwoot, markValue } from "@/modules/chatwoot/liquid";
import {
  attributesForModel,
  type ChatwootVocab,
  loadChatwootVocab,
} from "@/modules/chatwoot/vocab";
import {
  type ContactAuthConfig,
  readContactAuthConfig,
} from "@/modules/contact-auth/settings";
import {
  type ConversationNoteFormat,
  readConversationNotesConfig,
} from "@/modules/conversation-notes/settings";
import { ourBotIds } from "@/modules/conversations/held";
import type { ObservedConversation } from "@/modules/conversations/record-resolution";
import { responderBot, responderOf } from "@/modules/conversations/responder";
import type {
  CaseInbox,
  CustomerTextVerdict,
} from "@/modules/cross-inbox-case/service";
import {
  type CrossInboxCaseConfig,
  destinationIdentity,
  readCrossInboxCaseConfig,
  renderCaseSubject,
} from "@/modules/cross-inbox-case/settings";
import { dataTableQueryToolName } from "@/modules/data-tables/slug";
import { resolveVariantOverride } from "@/modules/experiments/service";
import {
  emitFlowEvent,
  type FlowContext,
  type FlowEvent,
  withFlowStage,
} from "@/modules/flowlog/service";
import { readObservabilityConfig } from "@/modules/flowlog/settings";
import {
  followUpModelOverridden,
  readFollowUpModelConfig,
} from "@/modules/followups/model-settings";
import type { DatedContextMessage } from "@/modules/guardrails/context";
import {
  type GroundingReference,
  loadGroundingReference,
} from "@/modules/guardrails/grounding-reference";
import {
  type GroundingReviewerModel,
  type GuardrailsConfig,
  groundingHasSources,
  guardrailCredentialRef,
  guardrailsKeyUsed,
  readGuardrailsConfig,
  resolveGroundingReviewer,
  resolveGuardrailsChatModel,
  turnReviewJudges,
} from "@/modules/guardrails/settings";
import type { TurnReviewFeedback } from "@/modules/guardrails/turn-review";
import {
  type HandoffConfig,
  type HandoffDestination,
  handoffDestinationsFor,
  readHandoffConfig,
} from "@/modules/handoff/settings";
import {
  type HandoffTargets,
  loadHandoffTargets,
  loadInboxMembers,
} from "@/modules/handoff/targets";
import type { ImageFetchDeps } from "@/modules/images/fetch";
import {
  readSendImageConfig,
  type SendImageConfig,
} from "@/modules/images/settings";
import { ensureConversationRef } from "@/modules/integrations/conversation-ref";
import { isGoogleCalendar } from "@/modules/integrations/google-calendar-paths";
import { recordGoogleMcpUsage } from "@/modules/integrations/google-mcp/usage";
import {
  buildToolpackTools,
  type IntegrationSelection,
  type SideEffectErrorReporter,
} from "@/modules/integrations/toolpacks";
import { type KanbanConfig, readKanbanConfig } from "@/modules/kanban/settings";
import { attendanceStartedAt } from "@/modules/memory/attendance-start";
import { readMemoryConfig } from "@/modules/memory/settings";
import type { OtherInboxesReport } from "@/modules/other-inboxes/context";
import {
  type OtherInboxesConfig,
  readOtherInboxesConfig,
} from "@/modules/other-inboxes/settings";
import { agentHasProactiveDefinitions } from "@/modules/proactive-messages/presence";
import { PROACTIVE_PROMPT_SECTION } from "@/modules/proactive-messages/record";
import { proactiveDataReader } from "@/modules/proactive-messages/tool-data";
import { readKnowledgeConfig } from "@/modules/rag/review-settings";
import {
  type ReadReceiptMode,
  readReadReceiptConfig,
} from "@/modules/read-receipt/settings";
import {
  readServiceWindowConfig,
  type ServiceWindowConfig,
} from "@/modules/service-window/service";
import {
  attachSignature,
  readSignatureConfig,
  type SignatureConfig,
  signatureFor,
} from "@/modules/signature/service";
import { readSplitConfig, type SplitConfig } from "@/modules/split/service";
import { llmNormalizeForSpeech } from "@/modules/tts/normalize";
import { resolveNormalizeModel } from "@/modules/tts/normalize-model";
import { readTtsConfig, type TtsConfig } from "@/modules/tts/settings";
import {
  renewInjectableCredential,
  resolveCredentialFields,
  resolveGoogleCredentialAccess,
  resolveInjectableCredential,
} from "@/modules/vault/injectable";
import { tryResolveApiKeyEntry } from "@/modules/vault/service";
import { LAST_MESSAGE_RULE } from "./anthropic-progress-notes";
import { chatwootThreadId, getCheckpointer } from "./checkpointer";
import {
  type FallbackConfig,
  hasModelFallback,
  readModelFallbackConfig,
  resolveFallbackModel,
} from "./fallback-settings";
import {
  buildAgentGraph,
  type FallbackModel,
  type RevisionPlan,
  type SilenceRetryInfo,
  type UnwrittenReplacement,
} from "./graph";
import { DEFAULT_MODEL_CONFIG } from "./model-config";
import { dialsVendorHost } from "./model-endpoint";
import { fallbackDeadlineMs, PRIMARY_MAX_RETRIES } from "./model-fallback";
import type {
  FallbackFailedInfo,
  ModelLabels,
  ModelRetryInfo,
  PermitWaitInfo,
} from "./model-limit";
import {
  createChatModel,
  type ModelConfig,
  modelConfigSchema,
  parseModelConfig,
  type ResolvedModelConfig,
} from "./models";
import {
  buildLangfuseHandler,
  buildToolTraceMetadata,
  type LangfuseConfig,
  resolveLangfuseConfig,
} from "./observability";
import {
  buildPromptVars,
  composeSystemPrompt,
  interpolatePromptVars,
  type PromptRenderOpts,
} from "./prompt";
import { type AuditedSection, buildPromptAudit } from "./prompt-audit";
import { DEFAULT_TIMEZONE, zonedWallClockToInstant } from "./time";
import {
  type AgentToolSelections,
  buildHttpTools,
  type LoadedCodeToolDef,
  type LoadedHttpToolDef,
  loadToolSelections,
  type RagConfig,
} from "./tools/assemble";
import {
  type ConversationPriorityValue,
  type HandoffDestinationReporter,
  NATIVE_TOOL_NAMES,
  type NativeToolName,
  type PriorityCallReporter,
} from "./tools/catalog";
import { buildCodeTools } from "./tools/code";
import {
  buildDataTableTools,
  type DataTableSelection,
} from "./tools/data-tables";
import type { BasisRefusalReporter } from "./tools/declared-basis";
import { buildDocumentTools, type DocumentSelection } from "./tools/documents";
import { sanitizeToolName } from "./tools/http";
import {
  buildMcpContextSection,
  loadMcpToolsForAgent,
  type McpLoadDeps,
  type McpSelection,
} from "./tools/mcp";
import {
  claimNames,
  configNativeNames,
  selectionsFor,
} from "./tools/name-owners";
import { buildRagTools } from "./tools/rag";
import { logSchemaRefusals } from "./tools/refusal-log";
import { buildReplyAsTextTool, type ReplyChoice } from "./tools/reply-as-text";
import { sensitiveDefNames } from "./tools/sensitive";
import { droppedToolNamesEvent } from "./tools/unique-names";
import {
  UsageCapture,
  type UsageNode,
  type UsagePersist,
  type UsageSource,
} from "./usage";

// Shared agent-invocation plumbing used by BOTH entry points: runAgentTurn (incoming customer
// message) and runAgentNudge (inbound domain event). Loading is a short scoped read (DB only);
// tool/client/MCP I/O happens OUTSIDE the tx. Keeping this in one place means the two paths build
// identical models, tools, cost capture, and tracing.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Optional grounding threshold from agent.settings.grounding.maxDistance (a positive cosine
// distance). Anything malformed → null (no filtering), so a bad setting never silently blinds RAG.
function readMaxDistance(settings: unknown): number | null {
  if (!settings || typeof settings !== "object") return null;
  const g = (settings as Record<string, unknown>).grounding;
  if (!g || typeof g !== "object") return null;
  const v = (g as Record<string, unknown>).maxDistance;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

export interface AgentConfig {
  agentId: bigint;
  // Whether the agent observes instead of answering (`isMonitoring`).
  monitoring: boolean;
  // The persona's Chatwoot Agent Bot: numeric id (gate "our bot") + decrypted access token (used to
  // post AS this persona). null when the persona has no bot on this instance yet (e.g. playground).
  agentBotId: number | null;
  agentBotToken: string | null;
  conversationDbId: bigint | null;
  // The conversation's last handover as the config was read, open or ended, and then every bot of ours on
  // the account: the one that had the conversation, or spoke last in it, can be another agent's
  // (`botsOf`). Null, both, for a conversation never handed over.
  handoverId: bigint | null;
  handedOverBots: readonly number[] | null;
  // The agent of the conversation's inbox, whose steps in the thread name no agent (./agent-view.ts).
  // Null when it is this one, and for an agent that is not the one answering the conversation.
  inboxAgentId: bigint | null;
  // The DB Inbox.id this conversation belongs to (null in the playground / no mirror row). Feeds
  // the per-inbox usage attribution on LlmUsage.
  inboxDbId: bigint | null;
  // The inbox's Chatwoot channel class ("Channel::Api", "Channel::Instagram", …; null when unknown
  // or in the playground). Decides the TTS reply container (pickTtsFormat): Meta's Instagram
  // messaging refuses WhatsApp's Ogg/Opus.
  channelType: string | null;
  // The inbox's WhatsApp provider (baileys | zapi | whatsapp_cloud | …; null off WhatsApp or on an
  // inbox that has not synced). It says whether an attendant's reply typed on the paired phone can be
  // told apart from an unmatched echo of our own: see `providerReservesEchoIds` and
  // `foreignReplyBoundary`. Selected from the inbox row the conversation query already reads.
  whatsappProvider: string | null;
  contactDbId: bigint | null;
  // The native Chatwoot ContactInbox id (one contact on one channel) for this conversation. Keys the
  // graph memory thread (see resolveGraphThreadId). null on legacy rows / the playground.
  contactInboxId: number | null;
  systemPrompt: string;
  // The same prompt with every customer-authored value replaced by its name and length, which is the
  // only version `execution_logs.detail` is allowed to keep (prompt-audit.ts). Never given to a model.
  systemPromptAudit: string;
  mc: ModelConfig;
  apiKey: string;
  // The model's credential does not resolve, and the caller asked to be told so
  // (`reportsMissingCredential`): the rest of the config is whole, and no model may be built from it.
  modelCredentialUnavailable?: true;
  // baseURL resolved from the credential entry (entry.baseUrl), taking precedence over mc.baseURL.
  credentialBaseUrl: string | null;
  // Guardrails (input/output moderation): config + the guardrails agent's OWN resolved API key /
  // baseURL (its chat model is separate from the main agent's). apiKey "" ⇒ disabled or the
  // credential did not resolve ⇒ the runtime skips the analysis (fail-open). The gate tells those
  // two apart: switched off reads as `not-run`, an empty key on an ENABLED direction as
  // `unavailable`, which is what puts an unresolvable ref in front of the operator.
  guardrails: GuardrailsConfig;
  guardrailsApiKey: string;
  guardrailsCredentialBaseUrl: string | null;
  // The external check's signing secret: null when none is configured (unsigned) or when the
  // configured entry did not resolve, which `guardrailsExternalSecretMissing` says.
  guardrailsExternalSecret: string | null;
  guardrailsExternalSecretMissing: boolean;
  // The factual-grounding reviewer, resolved as an override of the guardrails chat model
  // (`resolveGroundingReviewer`), key included; null while the check is off.
  groundingReviewer: GroundingReviewerModel | null;
  // The turn reviewer's model and key, or why it cannot run; null when the check is off.
  turnReviewer: GroundingReviewerModel | null;
  // The reference bases' READY documents, read for this turn; null while the check is off or none is
  // picked.
  groundingReference: GroundingReference | null;
  transferWithSummary: boolean;
  nativeToolsAllow?: string[];
  httpToolDefs: LoadedHttpToolDef[];
  // Operator-authored code tools granted to this agent.
  codeToolDefs: LoadedCodeToolDef[];
  mcpSelections: McpSelection[];
  integrationSelections: IntegrationSelection[];
  documentSelections: DocumentSelection[];
  dataTableSelections: DataTableSelection[];
  ragConfig?: RagConfig;
  langfuseCfg: LangfuseConfig | null;
  // TTS (audio reply) config + the contact's stored preference, for the reply-modality decision.
  ttsConfig: TtsConfig;
  // The speech normalizer's OWN resolved key / baseURL, when the operator pointed it at a separate
  // credential. Empty ⇒ it inherits the agent's (the default). Resolved here, next to the agent's and
  // the guardrails agent's, so the audio path never opens a DB read of its own.
  ttsNormalizeApiKey: string;
  ttsNormalizeCredentialBaseUrl: string | null;
  // The second provider behind the agent's own, and its OWN resolved key / baseURL. Resolved here
  // next to the other three, so the turn never opens a DB read while a customer is waiting.
  //
  // Its shape is the two siblings' and its DEFAULT is the opposite: everything absent means no
  // fallback at all, never "the agent's own model" (see graph/fallback-settings). An unresolvable
  // ref leaves the key empty, and `buildModelAndGraph` then builds NO fallback: the turn fails as it
  // would with no fallback configured, rather than sending the agent's key to a vendor that never
  // issued it.
  modelFallback: FallbackConfig;
  modelFallbackApiKey: string;
  modelFallbackCredentialBaseUrl: string | null;
  contactVoiceReply: boolean | null;
  // Humanized text delivery (split into balloons + typing delay).
  splitConfig: SplitConfig;
  signatureConfig: SignatureConfig;
  // The same placeholder values the system prompt was rendered with, carried so the OPERATOR's own
  // texts (the signature) can use them too. Built once per turn and reused rather than rebuilt, so
  // `{{nome_agente}}` in a signature and in the prompt can never disagree.
  promptVars: Record<string, string>;
  // The options those vars were rendered WITH: `{{horario_atendimento}}` and every time variable need
  // the schedule and the instant to resolve, and a caller handed only the map renders them literally.
  // The system prompt and the signature both read them from here, so they cannot disagree about what
  // a placeholder means. `now` is REQUIRED here while the render option is optional: every caller
  // that produces an AgentConfig pins one instant for both renderings, and the re-render needs it.
  promptOpts: PromptRenderOpts & { now: Date };
  // THE INPUTS THE PROMPT WAS RENDERED FROM, so a caller that learns the message's age only AFTER
  // loading the config (the debounce flush, the manual re-engage) re-renders in ONE pass. A second
  // pass over the finished prompt would also resolve placeholders that came from DATA (a mirrored
  // attribute spelling `{{nome_contato}}`), which appending the sections to the FINISHED prompt
  // exists to prevent. See docs/graph.md, System prompt composition.
  promptTemplate: string;
  promptSections: string[];
  auditedSections: AuditedSection[];
  // WhatsApp 24h service-window gate for proactive sends + the contact name for template params.
  serviceWindowConfig: ServiceWindowConfig;
  handoffConfig: HandoffConfig;
  // Contact authorization gate (docs/contact-auth.md). Enforced by the webhook gate, the debounce
  // flush, the proactive nudge and the manual re-engage, NOT here; carried on the config so they
  // need no second settings read.
  contactAuthConfig: ContactAuthConfig;
  // Hosts the send_image tool may fetch an image from (operator-set; empty = the tool refuses).
  sendImageConfig: SendImageConfig;
  // Where `open_case_in_inbox` opens the case (operator-set; no inbox = the tool is not built).
  crossInboxCaseConfig: CrossInboxCaseConfig;
  // Which of the contact's conversations in other inboxes a turn may read
  // (src/modules/other-inboxes/context.ts appends them after the load, outside its transaction).
  otherInboxesConfig: OtherInboxesConfig;
  // The Chatwoot inbox id of this conversation, null on the playground.
  chatwootInboxId: number | null;
  // What `withOtherInboxesContext` read, for the turn's flow line. Absent when it did not run.
  otherInboxesReport?: OtherInboxesReport | null;
  // When the coalesced burst behind this turn started (its oldest message), stamped on the turn's
  // input next to the newest. Absent on a turn of one message.
  burstStartedAt?: Date | null;
  // The contact fields in the prompt and the ones update_contact may write (none = no tool).
  contactFieldsConfig: ContactFieldsConfig;
  // The origin contact as Chatwoot knows it; what `open_case_in_inbox` settles the identity on.
  chatwootContactId: number | null;
  // Per-agent kanban guidance (operator funnel note), surfaced in the kanban_move_card description.
  kanbanConfig: KanbanConfig;
  // Operator-authored guidance for tools whose only config is the note (set_custom_attribute,
  // set_labels, …), keyed by native tool name; merged into the tool descriptions at buildToolset.
  toolGuidance: Partial<Record<NativeToolName, string>>;
  // Labels set_labels may neither add nor remove; the model still sees them, and a call naming one
  // is refused by name. See readProtectedLabels for why an operator control label is not the
  // classifier's to touch.
  protectedLabels: string[];
  // The labels resolve_conversation writes before it closes. See readResolveLabels.
  resolveLabels: string[];
  // Where a contact waiting on a case holds those labels off, read before any path narrows the
  // case tool's config. See graph/resolve-labels.ts resolveCaseHoldFor.
  resolveCaseHold: ResolveCaseHold | null;
  // The labels set_labels may ADD and what a title outside them meets. Empty ⇒ any title. See
  // readAllowedLabels.
  allowedLabels: string[];
  outsideAllowedLabels: "refuse" | "accept";
  // Which labels set_labels may remove: `allowed` limits it to the list above. See readLabelRemoval.
  labelRemoval: "any" | "allowed";
  // The priorities set_conversation_priority may set. Empty ⇒ any. See readAllowedPriorities.
  allowedPriorities: ConversationPriorityValue[];
  // The attributes set_custom_attribute may write. Empty ⇒ any key. See readWritableAttributes.
  writableAttributes: WritableAttribute[];
  // Operator-declared preconditions, keyed by TOOL NAME. Native or custom: the seam
  // that applies them is the one place every source's tools meet, so one map covers all six.
  toolPreconditions: Record<string, ToolPrecondition[]>;
  // Conversation/contact context exposed to custom HTTP tools as {{placeholders}} (contact_name,
  // contact_email, …). conversation_id is merged in at buildToolset time (it lives on ctx). Never
  // holds a secret.
  httpToolContext: Record<string, string>;
  contactName: string | null;
  // IANA timezone resolved from the agent's BusinessHours (fallback DEFAULT_TIMEZONE). Feeds the
  // get_current_time native tool and the {{hora_atual}} prompt variable.
  timezone: string;
  // Soft+hard cap on tool executions within one turn (agent.settings.limits.maxToolCalls).
  maxToolCalls: number;
  // Ceiling on the history tokens sent to the model (agent.settings.limits.maxHistoryTokens).
  // null = no ceiling, send the whole thread.
  maxHistoryTokens: number | null;
  // Retry an unexplained silence once (agent.settings.limits.retrySilence).
  retrySilence: boolean;
  // A reply may carry JSON (agent.settings.limits.allowJsonReply). Off, one that does is never
  // delivered.
  allowJsonReply: boolean;
  // Delivered turns per conversation per rolling hour; 0 = no limit
  // (agent.settings.limits.maxTurnsPerHour).
  maxTurnsPerHour: number;
  // Proactive messages delivered per conversation per rolling 24 hours; 0 = no limit
  // (agent.settings.limits.maxProactivePerDay).
  maxProactivePerDay: number;
  // Whether a closed attendance gets folded into the contact's memory instead of staying raw on
  // the thread (agent.settings.memory.compaction). Read here so the turn that CROSSES an
  // attendance boundary can arm the compaction job without a second query.
  memoryCompaction: boolean;
  // Whether each person's message reaches the model behind the date it was sent
  // (agent.settings.memory.historyDates). Rendered in `timezone` above.
  historyDates: boolean;
  // The summariser's own model, as an override of the agent's, plus the credential it names. Same
  // three-field shape as the speech rewrite above; resolved through graph/model-override.ts.
  memoryCompactionOverride: ModelOverride;
  memoryCompactionApiKey: string;
  memoryCompactionCredentialBaseUrl: string | null;
  // The knowledge suggestion reviewer's own model (agent.settings.knowledge.suggestionReview), with
  // the credential it names. Same shape and resolver as the summariser's above.
  suggestionReviewOverride: ModelOverride;
  suggestionReviewApiKey: string;
  suggestionReviewCredentialBaseUrl: string | null;
  // The customer_choice judge's own model (agent.settings.choiceCheck), with the credential it names.
  // Same shape and resolver as the reviewer's above, but an override that cannot run REFUSES the
  // guarded call instead of letting it through.
  choiceCheckOverride: ModelOverride;
  choiceCheckApiKey: string;
  choiceCheckCredentialBaseUrl: string | null;
  // The follow-up turns' own model (agent.settings.followUpModel), with the credential it names. Read
  // only by the two follow-up ladders' nudges (`followUpTurnModel`); every other turn ignores it.
  followUpModelOverride: ModelOverride;
  followUpModelApiKey: string;
  followUpModelCredentialBaseUrl: string | null;
  // Whether this agent's tool lines log the VALUES the model sent instead of their shape
  // (agent.settings.observability.logToolValues; off by default — see src/modules/flowlog/shape.ts).
  logToolValues: boolean;
  // Whether this agent's debug mode is on for this turn: flow lines keep their `detail` strings
  // whole instead of cutting them at 2000, which is what lets an operator read the audited system
  // prompt past that point (agent.settings.observability.fullDetailUntil; off by default, and it
  // expires on its own — see src/modules/flowlog/settings.ts). Read HERE, with the rest of the
  // agent's settings, so the emit path never pays a settings read per log line.
  fullDetail: boolean;
  // How many days this agent keeps each turn's full detail (every tool result whole, the audited
  // prompt whole) beside the cut log lines, or null when it keeps none
  // (agent.settings.observability.fullDetailRetentionDays). Read here for the same reason.
  fullDetailRetentionDays: number | null;
  // Whether a turn that called a tool leaves a private note naming them in the Chatwoot conversation
  // (agent.settings.conversationNotes.toolsUsed; "off" by default — src/modules/conversation-notes).
  toolsUsedNote: ConversationNoteFormat;
  // Where a turn that hit an error and still ended says so in the conversation
  // (agent.settings.conversationNotes.errors; "off" by default).
  turnErrors: ConversationNoteFormat;
  // When this agent marks the customer's WhatsApp messages as read (agent.settings.readReceipt.mode).
  readReceiptMode: ReadReceiptMode;
}

export interface LoadAgentArgs {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentId: bigint;
  threadId: string;
  // WHEN THE CUSTOMER'S MESSAGE ARRIVED, from the instant the caller already holds: the
  // webhook payload's own timestamp, the newest message of a debounced burst, or the row the
  // re-engage read back from Chatwoot. Absent on the paths with no triggering message (memory
  // compaction, the observer, the playground), and the age variables then render empty.
  lastIncomingAt?: Date | "now" | null;
}

// Live, NON-persisted config override (playground "edit live" popup): the operator tests unsaved
// prompt/model/settings without writing to the DB. The secret NEVER travels — modelConfig carries
// only a credentialRef, resolved server-side from the vault. Grants are intentionally NOT
// overridable in v1 (they need id/ownership re-validation); the playground uses the saved set.
export interface AgentConfigOverrides {
  systemPrompt?: string;
  // Playground: the Availability the operator has selected but not saved yet, as the console's own
  // string ("" = none). Absent = read the saved column. Without it the playground answers
  // {{esta_aberto}} & co. from the schedule the picker no longer shows, which is the same drift
  // between description and enforcement these variables exist to remove.
  businessHoursId?: string;
  modelConfig?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  // Playground tool-simulation: tool name → canned result. Consumed by the playground graph builder
  // (NOT loadAgentConfig, which ignores it). Lets the operator mock any tool's output without a real
  // call. Conversation native tools are simulated regardless; this overrides a tool's result.
  toolMocks?: Record<string, string>;
  // Playground prompt-variable simulation: context-var name → value. The playground has no real
  // conversation, so {{nome_contato}} etc. would resolve empty; this lets the operator inject test
  // values. Keyed by canonical context names (pt-BR or EN alias); fed into buildPromptVars so every
  // alias + the derived first name stay consistent.
  promptVars?: Record<string, string>;
  // Playground time simulation: an offset-less wall-clock ("YYYY-MM-DDTHH:mm") that becomes the
  // "current time" for ALL {{hora_atual}}/{{data_atual}}/… variables, interpreted in the agent's own
  // timezone. Empty/invalid → the real now. Has no effect outside the playground (the real paths
  // never set it).
  promptNow?: string;
}

// Resolves a context-var override (playground) by canonical name (pt-BR or EN alias), falling back
// to the real value. Empty/blank overrides are ignored (the client omits them, but guard anyway).
function pickPromptVar(
  promptVars: Record<string, string> | undefined,
  names: readonly string[],
  fallback: string | null,
): string | null {
  if (promptVars) {
    for (const n of names) {
      const v = promptVars[n];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
  }
  return fallback;
}

// The persona's stored token does not open with this key. It was read, so reading it again answers the
// same.
export class PersonaTokenUnreadableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "PersonaTokenUnreadableError";
  }
}

function personaToken(stored: string): string {
  try {
    return decryptJson<string>(stored);
  } catch (err) {
    throw new PersonaTokenUnreadableError(err);
  }
}

// Loads the agent config + tools + tracing + cost-attribution ids (the caller has resolved which
// agentId owns this conversation). Returns null when the agent is missing/disabled, or its model
// credential is absent and the caller did not ask to be told (`reportsMissingCredential`).
export async function loadAgentConfig(
  db: ScopedDb,
  args: LoadAgentArgs,
  opts: {
    ignoreDisabled?: boolean;
    // The caller never speaks to the customer (memory compaction summarizes a closed attendance), so
    // a monitoring agent's config may load for it. Distinct from `ignoreDisabled`: a switched-off
    // agent is a deliberate operator state that the same callers keep honouring.
    ignoreMode?: boolean;
    overrides?: AgentConfigOverrides;
    // Skips the A/B variant resolution. Resolving one is not a read: it INSERTS the thread's
    // assignment when there is none, and that row lands in the denominator of every result for the
    // experiment. A caller that never runs the tested prompt — memory compaction summarizes with a
    // fixed prompt of its own — would be inventing participants for an experiment it takes no part
    // in, lowering its reported rates with nothing in the numbers to say why.
    skipExperiment?: boolean;
    // The caller never builds the chat model: a monitoring agent that decides through a
    // classification API (docs/decisions.md) needs the rest of the config (tools, fences, limits)
    // and nothing of the model. A bag no schema accepts then loads as an unconfigured one, and a key
    // that does not resolve as no key, where every other caller treats both as an agent that cannot
    // run. `mc` keeps whatever parsed, for the lines that name it.
    chatModelUnused?: boolean;
    // The caller answers a customer: a credential that does not resolve loads as
    // `modelCredentialUnavailable` instead of null, so an agent that should answer and cannot is not
    // taken for one that is off, which is still null.
    reportsMissingCredential?: boolean;
    // The grants to load instead of the saved ones: the editor's unsaved set, for the call-floor
    // estimate of what saving it would send.
    toolSelections?: AgentToolSelections;
    // The mode those grants are for, in place of the saved one: the editor's unsaved mode.
    mode?: string;
  } = {},
): Promise<AgentConfig | null> {
  const agent = await db.agent.findUnique({
    where: { id: args.agentId },
    select: {
      id: true,
      name: true,
      systemPrompt: true,
      modelConfig: true,
      enabled: true,
      mode: true,
      transferWithSummary: true,
      settings: true,
      businessHoursId: true,
    },
  });
  if (!agent) return null;
  // NOTE: The `enabled` toggle gates production auto-replies; the playground tests config regardless.
  if (!agent.enabled && !opts.ignoreDisabled) return null;
  // NOTE: A monitoring agent never answers, and this is the seam that guarantees it: every caller
  // that posts to the customer (the reactive turn, the guardrail's replacement, the nudges, the
  // slow-tool ack) loads its config here first, so refusing here is refusing them all. The
  // playground still loads it (`ignoreDisabled`, an operator talking to the agent in a fenced
  // thread), and so does a caller that says it never speaks (`ignoreMode`).
  if (isMonitoring(agent.mode) && !opts.ignoreDisabled && !opts.ignoreMode) {
    return null;
  }
  // Live override (playground): effective prompt/model/settings come from the draft when present;
  // everything else (grants, ids, tenant) stays as saved. The secret is still resolved from the
  // vault by credentialRef below — the draft never carries it.
  const ov = opts.overrides;
  const effModelConfig = ov?.modelConfig ?? agent.modelConfig;
  const effSettings = (ov?.settings ?? agent.settings) as typeof agent.settings;
  const parsedModel = modelConfigSchema.safeParse(effModelConfig);
  // The default stands in only as a name for the lines; it has no key, so nothing can call it.
  const mc: ModelConfig =
    opts.chatModelUnused && !parsedModel.success
      ? { ...DEFAULT_MODEL_CONFIG }
      : parseModelConfig(effModelConfig);
  let apiKey = "";
  let credentialBaseUrl: string | null = null;
  let modelCredentialUnavailable = false;
  if (mc.credentialRef && !opts.chatModelUnused) {
    const entry = await tryResolveApiKeyEntry(db, mc.credentialRef);
    if (entry.state !== "ok") {
      // NOTE: A credentialRef that no longer resolves (deleted / still-pending / a NAME passed where a
      // vault:<id> ref is required) otherwise makes the agent go silent with no trace — the turn just
      // returns null. Log it so the silent no-reply is diagnosable.
      //
      // `unusable` is the same silence for a different reason and gets its own sentence: the entry is
      // there and filled, and its KIND cannot be an API key (a `google_oauth` pair, a managed blob, a
      // secret the catalog says never leaves). Told apart because the fix is not the same — one is
      // "fill or re-pick this credential", the other is "this credential belongs on another field".
      logger.warn(
        entry.state === "unusable"
          ? "agent %s: model credentialRef %s resolves to a %s credential, which cannot be used as an API key — the agent cannot reply until it is fixed"
          : "agent %s: model credentialRef %s did not resolve — the agent cannot reply until it is fixed",
        String(args.agentId),
        mc.credentialRef,
        entry.state === "unusable" ? entry.kind : "",
      );
      if (!opts.reportsMissingCredential) return null;
      modelCredentialUnavailable = true;
    } else {
      apiKey = entry.secret;
      credentialBaseUrl = entry.baseUrl;
    }
  }
  // Guardrails agent's own credential (separate model). Resolved only when enabled; a missing/
  // unresolvable credential leaves the key empty and the runtime skips the analysis (fail-open,
  // logged), reporting `unavailable` rather than `not-run` so the operator can see it happened.
  const guardrails = readGuardrailsConfig(effSettings);
  let guardrailsApiKey = "";
  let guardrailsCredentialBaseUrl: string | null = null;
  // The chat model's key, or the decisions provider's, whichever the screening uses.
  const guardrailsRef = guardrailCredentialRef(guardrails);
  // Read only when a configured check runs on a model: a turn with the rules alone resolves and
  // decrypts no key, so a stale or unreadable one cannot warn about it or stop it.
  if (guardrailsRef && guardrailsKeyUsed(guardrails)) {
    const gEntry = await tryResolveApiKeyEntry(db, guardrailsRef);
    if (gEntry.state === "ok") {
      guardrailsApiKey = gEntry.secret;
      guardrailsCredentialBaseUrl = gEntry.baseUrl;
    } else {
      logger.warn(
        gEntry.state === "unusable"
          ? "agent %s: guardrails credentialRef %s resolves to a %s credential, which cannot be used as an API key — guardrails analysis is skipped"
          : "agent %s: guardrails credentialRef %s did not resolve — guardrails analysis is skipped",
        String(args.agentId),
        guardrailsRef,
        gEntry.state === "unusable" ? gEntry.kind : "",
      );
    }
  }
  let groundingReviewer: GroundingReviewerModel | null = null;
  let groundingReference: GroundingReference | null = null;
  // A key of the reviewers below: the screening's when it is the same entry, otherwise read now.
  const resolveReviewerKey = async (
    ref: string | null,
  ): Promise<{ key: string; baseUrl: string | null }> => {
    if (!ref) return { key: "", baseUrl: null };
    if (ref === guardrailsRef && guardrailsApiKey)
      return { key: guardrailsApiKey, baseUrl: guardrailsCredentialBaseUrl };
    const e = await tryResolveApiKeyEntry(db, ref);
    return e.state === "ok"
      ? { key: e.secret, baseUrl: e.baseUrl }
      : { key: "", baseUrl: null };
  };
  // With no source it builds no gate (`buildGroundingGate`), so no key is read for it either.
  if (
    guardrails.enabled &&
    guardrails.factualGrounding.enabled &&
    groundingHasSources(guardrails.factualGrounding)
  ) {
    const refIds = guardrails.factualGrounding.referenceKnowledgeBaseIds;
    if (refIds.length > 0)
      groundingReference = await loadGroundingReference(db, refIds);
    // The two keys it may run on: its own credential's and the guardrails chat model's, the one it
    // inherits from (which is the screening's key unless the screening runs on the decisions engine).
    const resolve = resolveReviewerKey;
    const own = await resolve(guardrails.factualGrounding.credentialRef);
    const parent = await resolve(guardrails.credentialRef);
    groundingReviewer = resolveGroundingReviewer(guardrails, {
      ownKey: own.key,
      ownBaseUrl: own.baseUrl,
      parentKey: parent.key,
      parentBaseUrl: parent.baseUrl,
    });
  }
  // The turn reviewer runs on the guardrails chat model and its key, whichever classifier screens.
  let turnReviewer: GroundingReviewerModel | null = null;
  if (turnReviewJudges(guardrails)) {
    const parent = await resolveReviewerKey(guardrails.credentialRef);
    turnReviewer = resolveGuardrailsChatModel(
      guardrails,
      parent.key,
      parent.baseUrl,
    );
  }
  let guardrailsExternalSecret: string | null = null;
  let guardrailsExternalSecretMissing = false;
  if (
    guardrails.enabled &&
    guardrails.external.url &&
    guardrails.external.credentialRef
  ) {
    const sEntry = await tryResolveApiKeyEntry(
      db,
      guardrails.external.credentialRef,
    );
    if (sEntry.state === "ok") guardrailsExternalSecret = sEntry.secret;
    else guardrailsExternalSecretMissing = true;
  }
  // Speech normalizer's own credential, when it runs on a separate model. Same fail-open shape as
  // guardrails: an unresolvable ref leaves the key empty, and buildSpeechNormalizer then SKIPS the
  // rewrite (visibly) rather than quietly falling back to the agent's key on a provider that may not
  // accept it.
  const ttsCfg = readTtsConfig(effSettings);
  let ttsNormalizeApiKey = "";
  let ttsNormalizeCredentialBaseUrl: string | null = null;
  if (ttsCfg.normalize && ttsCfg.normalizeCredentialRef) {
    const nEntry = await tryResolveApiKeyEntry(
      db,
      ttsCfg.normalizeCredentialRef,
    );
    if (nEntry.state === "ok") {
      ttsNormalizeApiKey = nEntry.secret;
      ttsNormalizeCredentialBaseUrl = nEntry.baseUrl;
    } else {
      logger.warn(
        nEntry.state === "unusable"
          ? "agent %s: tts normalize credentialRef %s resolves to a %s credential, which cannot be used as an API key, so the speech rewrite is skipped"
          : "agent %s: tts normalize credentialRef %s did not resolve, so the speech rewrite is skipped",
        String(args.agentId),
        ttsCfg.normalizeCredentialRef,
        nEntry.state === "unusable" ? nEntry.kind : "",
      );
    }
  }
  // The fallback provider's own credential. Same fail-open shape as the three around it, and the
  // failure mode it protects is the loudest of them: without a key the fallback is simply not built,
  // so the turn behaves exactly as an install that configured none. Sending the agent's key instead
  // would hand one vendor's secret to another on every 503.
  const fallbackCfg = readModelFallbackConfig(effSettings);
  let modelFallbackApiKey = "";
  let modelFallbackCredentialBaseUrl: string | null = null;
  if (hasModelFallback(fallbackCfg) && fallbackCfg.credentialRef) {
    const fEntry = await tryResolveApiKeyEntry(db, fallbackCfg.credentialRef);
    if (fEntry.state === "ok") {
      modelFallbackApiKey = fEntry.secret;
      modelFallbackCredentialBaseUrl = fEntry.baseUrl;
    } else {
      logger.warn(
        fEntry.state === "unusable"
          ? "agent %s: model fallback credentialRef %s resolves to a %s credential, which cannot be used as an API key, so there is nothing behind the provider"
          : "agent %s: model fallback credentialRef %s did not resolve, so there is nothing behind the provider",
        String(args.agentId),
        fallbackCfg.credentialRef,
        fEntry.state === "unusable" ? fEntry.kind : "",
      );
    }
  }
  // The summariser's own credential, when it runs on a separate model. Same fail-open shape as the
  // two above: an unresolvable ref leaves the key empty, and runCompaction then FAILS the job rather
  // than quietly falling back to the agent's key on a provider that may not accept it. Failing is
  // right here where skipping is right for the rewrite: a skipped rewrite costs one sentence's
  // delivery, a summary written by the wrong model is memory this contact carries forever.
  const memoryRead = readMemoryConfig(effSettings);
  const memoryCfg = memoryRead.compaction;
  let memoryCompactionApiKey = "";
  let memoryCompactionCredentialBaseUrl: string | null = null;
  // NOTE: the summaries of the contact's other inboxes run on the same override, so its credential is
  // needed whenever either summariser is on.
  if (
    (memoryCfg.enabled || readOtherInboxesConfig(effSettings).enabled) &&
    memoryCfg.credentialRef
  ) {
    const mEntry = await tryResolveApiKeyEntry(db, memoryCfg.credentialRef);
    if (mEntry.state === "ok") {
      memoryCompactionApiKey = mEntry.secret;
      memoryCompactionCredentialBaseUrl = mEntry.baseUrl;
    } else {
      logger.warn(
        mEntry.state === "unusable"
          ? "agent %s: memory compaction credentialRef %s resolves to a %s credential, which cannot be used as an API key, so no summary is written on it"
          : "agent %s: memory compaction credentialRef %s did not resolve, so no summary is written on it",
        String(args.agentId),
        memoryCfg.credentialRef,
        mEntry.state === "unusable" ? mEntry.kind : "",
      );
    }
  }
  // The suggestion reviewer's own credential: an unresolvable ref leaves the key empty, and the
  // review then queues the proposal unreviewed instead of borrowing the agent's key.
  const reviewCfg = readKnowledgeConfig(effSettings).suggestionReview;
  let suggestionReviewApiKey = "";
  let suggestionReviewCredentialBaseUrl: string | null = null;
  if (reviewCfg.credentialRef) {
    const rEntry = await tryResolveApiKeyEntry(db, reviewCfg.credentialRef);
    if (rEntry.state === "ok") {
      suggestionReviewApiKey = rEntry.secret;
      suggestionReviewCredentialBaseUrl = rEntry.baseUrl;
    } else {
      logger.warn(
        "agent %s: suggestion review credentialRef %s did not resolve to an API key, so suggestions reach the queue unreviewed",
        String(args.agentId),
        reviewCfg.credentialRef,
      );
    }
  }
  // The choice judge's own credential: an unresolvable ref leaves the key empty, and every guarded
  // call is then refused rather than judged on the agent's key.
  const choiceCheckCfg = readChoiceCheckConfig(effSettings);
  let choiceCheckApiKey = "";
  let choiceCheckCredentialBaseUrl: string | null = null;
  if (choiceCheckCfg.credentialRef) {
    const cEntry = await tryResolveApiKeyEntry(
      db,
      choiceCheckCfg.credentialRef,
    );
    if (cEntry.state === "ok") {
      choiceCheckApiKey = cEntry.secret;
      choiceCheckCredentialBaseUrl = cEntry.baseUrl;
    } else {
      logger.warn(
        "agent %s: choice check credentialRef %s did not resolve to an API key, so every choice-guarded call is refused",
        String(args.agentId),
        choiceCheckCfg.credentialRef,
      );
    }
  }
  // The follow-up turns' own credential: an unresolvable ref leaves the key empty, and every
  // follow-up step is then held (`followUpTurnModel` answers null) rather than run on the agent's key.
  const followUpModelCfg = readFollowUpModelConfig(effSettings);
  let followUpModelApiKey = "";
  let followUpModelCredentialBaseUrl: string | null = null;
  if (followUpModelCfg.credentialRef) {
    const fuEntry = await tryResolveApiKeyEntry(
      db,
      followUpModelCfg.credentialRef,
    );
    if (fuEntry.state === "ok") {
      followUpModelApiKey = fuEntry.secret;
      followUpModelCredentialBaseUrl = fuEntry.baseUrl;
    } else {
      logger.warn(
        "agent %s: follow-up model credentialRef %s did not resolve to an API key, so no follow-up step is sent",
        String(args.agentId),
        followUpModelCfg.credentialRef,
      );
    }
  }
  const attributeContext = readAttributeContextConfig(effSettings);
  const contactFieldsConfig = readContactFieldsConfig(effSettings);
  // One read for both observability knobs, and one instant for the debug mode's expiry (two
  // reads would let the window close between the answers). Read from the SAVED bag, the only block
  // here that ignores the draft: every other override changes how the agent BEHAVES, this one what
  // the platform STORES about the run. A draft that widened it would record tool values or full-size
  // rows from a switch the operator has not saved, while the console says "Save to apply".
  const obs = readObservabilityConfig(agent.settings);
  const wantsAttributeContext = !isAttributeContextEmpty(attributeContext);
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: args.tenantId,
        chatwootInstanceId: args.instanceId,
        chatwootConversationId: args.conversationId,
      },
    },
    select: {
      id: true,
      handoverId: true,
      contactInboxId: true,
      // NOTE: Mirrored Chatwoot custom attributes (conversation + linked kanban card); the contact's
      // own bag comes from the relation below. Feed the attribute-context block — no API call. The
      // three bags are unbounded jsonb, so they are projected ONLY when the agent selected keys:
      // an agent with the feature off would otherwise pay for them on every single turn.
      customAttributes: wantsAttributeContext,
      kanbanAttributes: wantsAttributeContext,
      contact: {
        select: {
          id: true,
          chatwootContactId: true,
          name: true,
          email: true,
          phone: true,
          attributes: true,
          additionalAttributes: contactFieldsConfig.context.length > 0,
          voiceReply: true,
          customAttributes: wantsAttributeContext,
        },
      },
      inbox: {
        select: {
          id: true,
          chatwootInboxId: true,
          name: true,
          channelType: true,
          provider: true,
        },
      },
    },
  });
  // The persona's own Chatwoot Agent Bot for this instance (id for the gate + token to post AS it).
  const bot = await responderBot(db, args.instanceId, args.agentId);
  const handoverId = conv?.handoverId ?? null;
  const handedOverBots =
    handoverId === null ? null : [...(await ourBotIds(db, args.instanceId))];
  const responder =
    handoverId === null
      ? null
      : await responderOf(db, {
          conversation: {
            tenantId: args.tenantId,
            instanceId: args.instanceId,
            conversationId: args.conversationId,
          },
          stored: "mirrored",
        });
  // The agent's Availability, in one scoped read when configured. It feeds the clock
  // (get_current_time tool + {{hora_atual}} var) through its timezone, and the schedule variables
  // ({{esta_aberto}}, {{proximo_atendimento}}, {{horario_atendimento}}) through the grid and its
  // exceptions, so the hours the agent describes are the ones the gate enforces, not the operator's
  // prose. `null` = no Availability = always on.
  let timezone = DEFAULT_TIMEZONE;
  let schedule: Schedule | null = null;
  // A draft id is console input, so it goes through parseDbId (digits AND range: a value past 2^63-1
  // parses as a BigInt and then fails in the query BIND, turning a bad field into a 500) and is read
  // through the SAME scoped client: another tenant's row simply does not come back, and the turn
  // falls through to always-on rather than to the saved schedule — an unresolvable selection is "no
  // schedule", not "the old one".
  const draftHoursId = ov?.businessHoursId;
  const hoursId =
    draftHoursId === undefined
      ? agent.businessHoursId
      : parseDbId(draftHoursId);
  if (hoursId !== null) {
    const bh = await db.businessHours.findUnique({
      where: { id: hoursId },
      select: { timezone: true, windows: true, exceptions: true },
    });
    if (bh) {
      schedule = parseSchedule(bh);
      if (bh.timezone) timezone = bh.timezone;
    }
  }
  // Company name for the {{nome_empresa}} prompt variable (the tenant's own row under RLS).
  const tenant = await db.tenant.findFirst({ select: { name: true } });
  // A subject template only fits an email destination, and one left over from an earlier
  // destination would still offer the model a summary. The mirror knows the channel; an inbox it does
  // not know keeps the template, and the service writes the subject on an email destination only.
  const crossInboxCaseConfig = readCrossInboxCaseConfig(effSettings);
  if (
    crossInboxCaseConfig.subjectTemplate &&
    crossInboxCaseConfig.targetInboxId != null
  ) {
    const destination = await db.inbox.findFirst({
      where: {
        chatwootInboxId: crossInboxCaseConfig.targetInboxId,
        // NOTE: The tool is built only where the destination's instance is this conversation's.
        chatwootInstanceId: args.instanceId,
      },
      select: { channelType: true },
    });
    if (destination && destinationIdentity(destination.channelType) !== "email")
      crossInboxCaseConfig.subjectTemplate = null;
  }
  const langfuseCfg = await resolveLangfuseConfig(db, args.tenantId);
  const sel = selectionsFor(
    { mode: opts.mode ?? agent.mode, settings: effSettings },
    opts.toolSelections ?? (await loadToolSelections(db, agent.id)),
  );
  // A/B: an active experiment for this agent may override the system prompt for this thread. It enrols the
  // thread, and one no model will answer is no part of its result.
  const promptOverride =
    opts.skipExperiment || modelCredentialUnavailable
      ? null
      : await resolveVariantOverride(db, {
          tenantId: args.tenantId,
          agentId: agent.id,
          threadId: args.threadId,
        });
  // Grounding is a runtime invariant: when the agent can search the KB, append the grounding
  // directive (don't fabricate / cite / "I don't know" → human) instead of trusting the tenant
  // prompt. The threshold lives in agent.settings (no column on the RAG selection row).
  const grounded = !!sel.ragConfig?.tools.includes("search_knowledge");
  if (sel.ragConfig) {
    const md = readMaxDistance(effSettings);
    if (md != null) sel.ragConfig.maxDistance = md;
  }
  // Interpolate allowlisted context variables ({{nome_contato}}, {{hora_atual}}, …) into the final
  // prompt, with the (customer-controlled) values sanitized. Applied here so BOTH the turn and the
  // nudge paths get identical, injection-bounded substitution. Time variables use the agent's tz.
  // An explicit draft prompt wins over the A/B variant (the operator is testing this exact prompt).
  const promptTemplate = composeSystemPrompt(
    ov?.systemPrompt ?? promptOverride ?? agent.systemPrompt,
    {
      grounded,
    },
  );
  const contactIdentifier = mirroredContactIdentifier(
    conv?.contact?.attributes,
  );
  const promptVars = buildPromptVars({
    contactName: pickPromptVar(
      ov?.promptVars,
      ["nome_contato", "contact_name"],
      conv?.contact?.name ?? null,
    ),
    contactEmail: pickPromptVar(
      ov?.promptVars,
      ["email_contato", "contact_email"],
      conv?.contact?.email ?? null,
    ),
    contactPhone: pickPromptVar(
      ov?.promptVars,
      ["telefone_contato", "contact_phone"],
      conv?.contact?.phone ?? null,
    ),
    inboxName: pickPromptVar(
      ov?.promptVars,
      ["canal", "inbox_name"],
      conv?.inbox?.name ?? null,
    ),
    companyName: pickPromptVar(
      ov?.promptVars,
      ["nome_empresa", "company_name"],
      tenant?.name ?? null,
    ),
    agentName: pickPromptVar(
      ov?.promptVars,
      ["nome_agente", "agent_name"],
      agent.name,
    ),
  });
  // Playground time simulation: a valid wall-clock override replaces the real now for every time
  // variable, interpreted in the agent's timezone; anything malformed falls back to the real now.
  // One instant for BOTH renderings, and never `undefined`. `interpolatePromptVars` falls
  // back to its own `new Date()` per call, and the audited prompt is built further down, after the
  // appointment read: an exact-time variable would otherwise cross a minute (or a date) boundary
  // and the logged prompt would report an hour the model never saw.
  const promptNow =
    (ov?.promptNow ? zonedWallClockToInstant(ov.promptNow, timezone) : null) ??
    new Date();
  const promptOpts = {
    timezone,
    // NOTE: The instant the age is measured FROM. `"now"` is the caller saying the message is
    // the one being written at this instant — the playground — and it resolves to the SAME instant
    // every other time variable uses, simulation included. Handing `new Date()` instead would read
    // "há 5 horas" for a message the operator just typed, the moment they simulate an earlier hour.
    messageAt:
      args.lastIncomingAt === "now" ? promptNow : (args.lastIncomingAt ?? null),
    now: promptNow,
    // NOTE: Passed on every real path, so a schedule variable is answered rather than left literal. The
    // playground's time simulation reaches it through `now` above: an operator testing "what does
    // it say at 22:00" sees the agent report itself closed, exactly as the gate would.
    availability: { schedule },
    // NOTE: Only the selected keys, from the same mirrored row the attribute block reads.
    attributes: conv
      ? selectedAttributeValues(
          attributeBagsFrom({
            conversationAttributes: conv.customAttributes,
            contactAttributes: conv.contact?.customAttributes,
            kanbanAttributes: conv.kanbanAttributes,
          }),
          attributeContext,
        )
      : undefined,
  };
  const systemPrompt = interpolatePromptVars(
    promptTemplate,
    promptVars,
    promptOpts,
  );
  // The current values of the attribute keys the operator selected, rendered as an XML block
  // APPENDED to the FINISHED prompt — never interpolated, so a stored value containing
  // `{{nome_contato}}` stays literal. Values come from the mirror (webhook-fed), so this costs one
  // already-loaded row and no Chatwoot call. Absent selection / no conversation ⇒ no block.
  const attributeSection =
    conv && wantsAttributeContext
      ? buildAttributeContextSection(
          attributeBagsFrom({
            conversationAttributes: conv.customAttributes,
            contactAttributes: conv.contact?.customAttributes,
            kanbanAttributes: conv.kanbanAttributes,
          }),
          attributeContext,
          undefined,
          !sel.nativeToolsAllow ||
            sel.nativeToolsAllow.includes("set_custom_attribute"),
        )
      : null;
  // The current values of the contact fields the operator selected, from the same mirrored row,
  // appended like the attribute block and for the same reasons.
  const contactFieldsSection = conv
    ? buildContactFieldsSection(
        contactFieldValuesFrom(conv.contact ?? {}),
        contactFieldsConfig,
      )
    : null;
  // The LIVE appointments booked in THIS conversation, re-read from the reminder scheduler
  // rows on EVERY turn — including after the last reminder fired (job DONE, start still ahead), the
  // exact turn where the customer replies to it. loadAgentConfig is shared by the reactive turn, the
  // nudge and the debounce flush, so the identity reaches all of them. Playground passes
  // conversationId 0 ⇒ no block. One bounded DB read; never a Google call.
  let appointmentSection: string | null = null;
  if (conv && args.conversationId > 0) {
    const canOperate = sel.integrationSelections.some(
      (s) =>
        isGoogleCalendar(s.catalogType) &&
        s.enabledTools.some((t) =>
          [
            "calendar_update_event",
            "calendar_cancel_event",
            "calendar_confirm_appointment",
          ].includes(t),
        ),
    );
    try {
      appointmentSection = buildAppointmentContextSection(
        await loadAppointmentContext(
          db,
          args.tenantId,
          chatwootThreadId(args.tenantId, args.instanceId, args.conversationId),
        ),
        canOperate,
        // NOTE: The SAME instant and zone the prompt variables render, for the reason promptOpts
        // states above: two renderings of one turn's clock must not disagree. The playground's time
        // simulation therefore reaches this block too.
        promptOpts.now,
        timezone,
      );
    } catch (e) {
      // NOTE: Optional context fails OPEN — a read error here must not silence the whole turn.
      logger.warn(
        "appointment context load failed: %s",
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  // The fixed explanation of proactive messages, for an agent that has at least one: the records they
  // leave in the history are read with it. Optional context, so a read error fails open.
  let proactiveSection: string | null = null;
  try {
    if (await agentHasProactiveDefinitions(db, agent.id))
      proactiveSection = PROACTIVE_PROMPT_SECTION;
  } catch (e) {
    logger.warn(
      "proactive message definitions load failed: %s",
      e instanceof Error ? e.message : String(e),
    );
  }
  const promptSections = [
    attributeSection,
    contactFieldsSection,
    appointmentSection,
    proactiveSection,
  ].filter((s): s is string => s !== null);
  // The same prompt with every customer-authored value taken out, for the row the Logs page shows.
  // Built here, from the same parts, so the two can never describe different turns. The alternative
  // (reconstructing it at the emit) would read a prompt that had already lost the seam between the
  // operator's text and what was substituted into it. See prompt-audit.ts for the rule.
  const auditedSections: AuditedSection[] = [];
  if (attributeSection) {
    auditedSections.push({
      label: "atributos",
      keys: ATTRIBUTE_SCOPES.flatMap((scope) =>
        attributeContext[scope].map((k) => `${scope}:${k}`),
      ),
      text: attributeSection,
    });
  }
  if (contactFieldsSection) {
    auditedSections.push({
      label: "contato",
      keys: contactFieldsConfig.context.map((f) => `contact_field:${f}`),
      text: contactFieldsSection,
    });
  }
  if (appointmentSection) {
    auditedSections.push({ label: "agendamentos", text: appointmentSection });
  }
  if (proactiveSection) {
    auditedSections.push({
      label: "mensagens_automaticas",
      text: proactiveSection,
    });
  }
  const limits = readLimitsConfig(effSettings);
  return {
    agentId: agent.id,
    monitoring: isMonitoring(opts.mode ?? agent.mode),
    agentBotId: bot?.chatwootAgentBotId ?? null,
    agentBotToken: bot ? personaToken(bot.accessToken) : null,
    conversationDbId: conv?.id ?? null,
    handoverId,
    handedOverBots,
    inboxAgentId:
      responder?.agentId === agent.id ? responder.inboxAgentId : null,
    inboxDbId: conv?.inbox?.id ?? null,
    channelType: conv?.inbox?.channelType ?? null,
    whatsappProvider: conv?.inbox?.provider ?? null,
    contactDbId: conv?.contact?.id ?? null,
    contactInboxId: conv?.contactInboxId ?? null,
    systemPrompt: promptSections.length
      ? `${systemPrompt}\n\n${promptSections.join("\n\n")}`
      : systemPrompt,
    promptVars,
    promptOpts,
    promptTemplate,
    promptSections,
    auditedSections,
    systemPromptAudit: buildPromptAudit({
      template: promptTemplate,
      vars: promptVars,
      opts: promptOpts,
      sections: auditedSections,
    }),
    mc,
    apiKey,
    credentialBaseUrl,
    ...(modelCredentialUnavailable
      ? { modelCredentialUnavailable: true as const }
      : {}),
    guardrails,
    guardrailsApiKey,
    guardrailsCredentialBaseUrl,
    guardrailsExternalSecret,
    guardrailsExternalSecretMissing,
    groundingReviewer,
    turnReviewer,
    groundingReference,
    transferWithSummary: agent.transferWithSummary,
    nativeToolsAllow: sel.nativeToolsAllow,
    httpToolDefs: sel.httpToolDefs,
    codeToolDefs: sel.codeToolDefs,
    mcpSelections: sel.mcpSelections,
    integrationSelections: sel.integrationSelections,
    documentSelections: sel.documentSelections,
    dataTableSelections: sel.dataTableSelections,
    ragConfig: sel.ragConfig,
    langfuseCfg,
    ttsConfig: ttsCfg,
    ttsNormalizeApiKey,
    ttsNormalizeCredentialBaseUrl,
    modelFallback: fallbackCfg,
    modelFallbackApiKey,
    modelFallbackCredentialBaseUrl,
    contactVoiceReply: conv?.contact?.voiceReply ?? null,
    splitConfig: readSplitConfig(effSettings),
    readReceiptMode: readReadReceiptConfig(effSettings).mode,
    signatureConfig: readSignatureConfig(effSettings),
    serviceWindowConfig: readServiceWindowConfig(effSettings),
    handoffConfig: readHandoffConfig(effSettings),
    contactAuthConfig: readContactAuthConfig(effSettings),
    sendImageConfig: readSendImageConfig(effSettings),
    crossInboxCaseConfig,
    otherInboxesConfig: readOtherInboxesConfig(effSettings),
    chatwootInboxId: conv?.inbox?.chatwootInboxId ?? null,
    contactFieldsConfig,
    chatwootContactId: conv?.contact?.chatwootContactId ?? null,
    kanbanConfig: readKanbanConfig(effSettings),
    toolGuidance: readToolGuidance(effSettings),
    protectedLabels: readProtectedLabels(effSettings),
    resolveLabels: readResolveLabels(effSettings),
    resolveCaseHold: resolveCaseHoldFor(crossInboxCaseConfig),
    allowedLabels: readAllowedLabels(effSettings),
    outsideAllowedLabels: readOutsideAllowedLabels(effSettings),
    labelRemoval: readLabelRemoval(effSettings),
    allowedPriorities: readAllowedPriorities(effSettings),
    writableAttributes: readWritableAttributes(effSettings),
    toolPreconditions: readToolPreconditions(effSettings),
    httpToolContext: {
      ...(conv?.contact?.chatwootContactId != null
        ? { contact_id: String(conv.contact.chatwootContactId) }
        : {}),
      ...(conv?.contact?.name ? { contact_name: conv.contact.name } : {}),
      ...(conv?.contact?.email ? { contact_email: conv.contact.email } : {}),
      ...(conv?.contact?.phone ? { contact_phone: conv.contact.phone } : {}),
      ...(contactIdentifier ? { contact_identifier: contactIdentifier } : {}),
      ...(conv?.inbox?.chatwootInboxId != null
        ? { inbox_id: String(conv.inbox.chatwootInboxId) }
        : {}),
      ...(conv?.inbox?.name ? { inbox_name: conv.inbox.name } : {}),
      ...(tenant?.name ? { company_name: tenant.name } : {}),
      agent_name: agent.name,
    },
    contactName: conv?.contact?.name ?? null,
    timezone,
    maxToolCalls: limits.maxToolCalls,
    maxHistoryTokens: limits.maxHistoryTokens,
    retrySilence: limits.retrySilence,
    allowJsonReply: limits.allowJsonReply,
    maxTurnsPerHour: limits.maxTurnsPerHour,
    maxProactivePerDay: limits.maxProactivePerDay,
    memoryCompaction: memoryCfg.enabled,
    historyDates: memoryRead.historyDates.enabled,
    memoryCompactionOverride: {
      provider: memoryCfg.provider,
      model: memoryCfg.model,
      credentialRef: memoryCfg.credentialRef,
      baseURL: memoryCfg.baseURL,
    },
    memoryCompactionApiKey,
    memoryCompactionCredentialBaseUrl,
    suggestionReviewOverride: reviewCfg,
    suggestionReviewApiKey,
    suggestionReviewCredentialBaseUrl,
    choiceCheckOverride: choiceCheckCfg,
    choiceCheckApiKey,
    choiceCheckCredentialBaseUrl,
    followUpModelOverride: followUpModelCfg,
    followUpModelApiKey,
    followUpModelCredentialBaseUrl,
    logToolValues: obs.logToolValues,
    fullDetail: obs.fullDetail,
    fullDetailRetentionDays: obs.fullDetailRetentionDays,
    toolsUsedNote: readConversationNotesConfig(effSettings).toolsUsed,
    turnErrors: readConversationNotesConfig(effSettings).errors,
  };
}

// A IDADE DA MENSAGEM, quando ela só é conhecida DEPOIS do load: o fluxo do debounce e o religamento
// manual carregam a config e só então buscam a rajada no Chatwoot. Recompõe o prompt a partir das
// MESMAS entradas numa passada só, sobre o template do operador e nunca sobre o texto já renderizado,
// o que preserva a garantia de que um valor vindo de dado não forja placeholder. Sem instante, ou com
// um que não muda nada, devolve a config intocada, sem interpolar e sem trocar a identidade do objeto.
export function withMessageAge(
  cfg: AgentConfig,
  at: Date | null | undefined,
): AgentConfig {
  if (!at) return cfg;
  const current = cfg.promptOpts.messageAt;
  if (current && current.getTime() === at.getTime()) return cfg;
  const opts = { ...cfg.promptOpts, messageAt: at };
  const rendered = interpolatePromptVars(
    cfg.promptTemplate,
    cfg.promptVars,
    opts,
  );
  return {
    ...cfg,
    promptOpts: opts,
    systemPrompt: cfg.promptSections.length
      ? `${rendered}\n\n${cfg.promptSections.join("\n\n")}`
      : rendered,
    systemPromptAudit: buildPromptAudit({
      template: cfg.promptTemplate,
      vars: cfg.promptVars,
      opts,
      sections: cfg.auditedSections,
    }),
  };
}

export interface ToolsetCtx {
  tenantId: bigint;
  // Called once per send a tool made straight to the customer (the slow-tool ack, a file a toolpack
  // delivers). The reactive turn learns it from turnState; a nudge, which has none, from this.
  onCustomerSend?: () => void;
  instanceId: bigint;
  base: PrismaClient;
  // The saver the turn's graph runs on, when the caller injected one. Absent ⇒ the global one.
  checkpointer?: BaseCheckpointSaver;
  client: ChatwootClient;
  conversationId: number;
  threadId: string;
  // A WhatsApp call's turn: it answers by voice, so no slow-tool acknowledgement is posted to the
  // chat (the call fills the pause with its own sound). Unlike a muted client, the conversation's
  // reference and an appointment's reminders stay, since the call is answering this customer.
  onCall?: boolean;
  // The HTTP tools' deadline on this turn, when it is not the instance's (HTTP_TOOL_TIMEOUT_MS).
  httpToolTimeoutMs?: number;
  // The turn's OUTPUT guardrail, for customer-facing text a tool sends itself. Absent ⇒ nothing
  // screens it on this path. See ToolCtx.screenCustomerText.
  screenCustomerText?: (text: string) => Promise<CustomerTextVerdict>;
  // The conversation for the `customer_choice` judge, when the graph state is not it: the observer's
  // graph reads one rendered prompt, which would read as a single customer message.
  choiceTranscript?: () => DatedContextMessage[];
  // The caller's whole-turn deadline, when it has one (the observer's tick). Reaches the Chatwoot
  // client as `expiresOn` and the HTTP tools as the same signal, so a handler that outlives the
  // budget cannot still write. Absent on a reactive turn, which has no deadline.
  expiresOn?: AbortSignal;
  // The caller's send fence, for the one customer-facing write a tool makes on its own: the
  // slow-tool ack, whose send is a wait after the graph's own ask at the tool boundary. Asked after
  // that send, before the typing indicator and before the tool runs; absent, both proceed.
  // `afterOwnTransfer`: a structural mirror of `StillWanted` in tools/native.ts.
  stillWanted?: (asked?: { afterOwnTransfer?: boolean }) => Promise<boolean>;
  // As in tools/native.ts.
  wentToAnother?: () => Promise<boolean>;
  // Awaited right before a message a tool sends the customer mid-turn (the slow-tool ack, a Drive
  // file, a reaction).
  // Absent when there is nothing to do first. See docs/graph.md, "The read receipt".
  beforeCustomerSend?: () => Promise<void>;
  // Called by a handler that refused WITHOUT writing, with that tool's own name (effect-free.ts).
  // Threaded to every source that has such an exit, so the caller counting committed effects hears
  // about all of them — and can apply to each report the same test it applied at dispatch.
  onNoEffect?: (toolName: string) => void;
  // Called by `set_labels` with what a write moved, for a caller whose own flow line is the record of
  // the turn (the observation tick). See graph/tools/label-writes.ts.
  onLabelsWritten?: LabelWriteReporter;
  // A follow-up turn (ToolCtx.proactive).
  proactive?: boolean;
  // An observer turn a person's private note started (ToolCtx.noteTurn).
  noteTurn?: boolean;
  // The conversation's status as this turn observed it, before any close of ours. Feeds the
  // IMMEDIATE resolve_conversation path (nudge turns, which carry no turnState): a close that had
  // already happened when the turn started is not the agent's. See record-resolution.ts rule 2.
  observed?: ObservedConversation;
  // THE CONVERSATION'S LABELS, WHEN THE CALLER ALREADY READ THEM. The observer builds its own prompt
  // block from them, and handing them over keeps the labels in that block and the `shownLabels` the
  // tool grounds on one value rather than two reads apart. Absent ⇒ this module reads them itself,
  // which is what the reactive turn does.
  conversationLabels?: string[];
  // The same read, dated, for a caller whose writes follow it at once: `set_labels` then applies
  // its delta to it instead of reading again (`ToolCtx.conversationLabelsRead`).
  conversationLabelsRead?: { labels: string[]; at: number };
  // Whether each conversation write goes out alone (`ToolCtx.writesAlone`).
  writesAlone?: () => boolean;
  // Chatwoot id of the message that triggered this turn, exposed to HTTP tools as {{message_id}}.
  // Direct path: the incoming message's id. Debounce flush: the burst's last incoming message id
  // (the watermark), since the coalesced turn answers up to that message. 0/absent ⇒ not exposed.
  messageId?: number;
  // The fetch the OUTBOUND tools use (HTTP tools and toolpacks). Injectable so a caller's tool path
  // can be exercised without the network; production leaves it absent and every builder falls back
  // to the global fetch. Named apart from `imageDeps.fetchImpl`, which is the inbound image fetch.
  outboundFetch?: typeof fetch;
  // Injectable for tests: the download + SSRF assertion send_image performs before queueing
  // (defaults are the real ones). The assertion resolves DNS, so a hermetic test has to stub it,
  // same convention as ToolpackCtx.assertSafe.
  imageDeps?: ImageFetchDeps;
  // Injectable for tests: where a document tool writes and reads its rendered PDF (default: the
  // configured documents directory).
  documentsStorageDir?: string;
  // Mutable per-turn state shared between runLoadedTurn and the native tools (deferred resolve).
  // Only runLoadedTurn passes it; nudge/playground omit it on purpose (structural mirror of
  // TurnState in tools/native.ts, since this module deliberately does not import that file).
  turnState?: {
    resolveRequested: boolean;
    // Mirror of TurnState.pendingAttachments: send_image and the document tools queue here and the
    // runtime delivers after the turn's gates.
    pendingAttachments: {
      bytes: ArrayBuffer;
      mime: string;
      fileName: string;
      caption?: string;
      order: number;
      tool: string;
      kind: "image" | "document";
    }[];
    imagesInFlight: number;
    documentsInFlight: number;
    attachmentsSeq: number;
    // Mirror of TurnState.spokeOutsideTheReply: the slow-tool ack below records here that a message
    // already reached the customer from outside the reply path.
    spokeOutsideTheReply?: boolean;
    // Mirror of TurnState.answeredOutsideTheReply: a tool delivered something the customer asked for.
    answeredOutsideTheReply?: boolean;
  };
  // Structural mirror of HandoffTurnState in tools/native.ts, for the same reason as turnState.
  // Two fields, not one: the line the model wants delivered, and whether the transfer completed.
  handoffState?: { customerMessage: string | null; completed: boolean };
  // Where `reply_as_text` records the model's choice, passed by the callers that deliver
  // a reply that can be spoken: the reactive turn and the playground. Absent, the tool is not built,
  // which is every path that never synthesizes (nudge, observation).
  replyChoice?: ReplyChoice;
  // What the reply of THIS turn would be once the customer's stored preference is `voiceReply`, for
  // `set_voice_preference` to tell the model how the reply it is writing will go out.
  replyIsAudioWith?: (voiceReply: boolean | null) => boolean;
}

// The flow line a tool's side effect reports. A failure is an `error` line (warn unless the tool asks
// for info); `status: "ok"` is the record of one that went through, never an error.
// The names this agent's sensitive HTTP and code tools and tables reach the model under, for a
// caller built before the toolset is (the guardrails' value logging).
export function sensitiveToolNamesOf(cfg: {
  httpToolDefs: readonly LoadedHttpToolDef[];
  codeToolDefs: readonly LoadedCodeToolDef[];
  dataTableSelections: readonly DataTableSelection[];
}): Set<string> {
  return sensitiveDefNames(
    [
      ...cfg.httpToolDefs,
      ...cfg.codeToolDefs,
      ...cfg.dataTableSelections.map((d) => ({
        name: dataTableQueryToolName(d.slug),
        sensitive: d.sensitive,
      })),
    ],
    sanitizeToolName,
  );
}

export function sideEffectFlowEvent(
  e: Parameters<SideEffectErrorReporter>[0],
): FlowEvent {
  return {
    stage: "tool",
    level: e.status === "ok" ? "info" : (e.level ?? "warn"),
    status: e.status ?? "error",
    // NOTE: Spread first — the canonical tool/phase discriminators must win over any
    // caller-supplied detail keys (the Logs page and alerting key on detail.phase).
    detail: { ...(e.detail ?? {}), tool: e.tool, phase: e.phase },
    ...(e.status === "ok"
      ? {}
      : {
          errorMessage: e.err instanceof Error ? e.err.message : String(e.err),
        }),
  };
}

// The native tools that read this conversation's kanban card from the turn's snapshot (`ctx.kanban`):
// the two card tools, and the two whose `task` scope is one use among several (buildToolset).
const KANBAN_CARD_TOOLS: readonly string[] = [
  "kanban_move_card",
  "update_kanban_task",
];
const KANBAN_CARD_SCOPE_TOOLS: readonly string[] = [
  "set_custom_attribute",
  "set_labels",
];

export interface ToolBuildDeps {
  buildNativeTools: (
    ctx: {
      client: ChatwootClient;
      conversationId: number;
      quoteChannel?: QuoteChannel;
      instanceId?: bigint;
      turnState?: {
        resolveRequested: boolean;
        // Mirror of TurnState.pendingAttachments: send_image and the document tools queue here and
        // the runtime delivers after the turn's gates.
        pendingAttachments: {
          bytes: ArrayBuffer;
          mime: string;
          fileName: string;
          caption?: string;
          order: number;
          tool: string;
          kind: "image" | "document";
        }[];
        imagesInFlight: number;
        documentsInFlight: number;
        attachmentsSeq: number;
        spokeOutsideTheReply?: boolean;
        quote?: { messageId: number; snippet: string };
      };
      handoffState?: { customerMessage: string | null; completed: boolean };
      proactive?: boolean;
      noteTurn?: boolean;
      transferWithSummary?: boolean;
      handoff?: HandoffConfig;
      handoffTargets?: HandoffTargets;
      handoffDestinations?: HandoffDestination[];
      onHandoffDestination?: HandoffDestinationReporter;
      tenantId?: bigint;
      base?: PrismaClient;
      contactDbId?: bigint | null;
      conversationDbId?: bigint | null;
      // Mirrors ToolCtx.observed (this whole ctx is a structural copy of it, so a field added
      // there has to be added here too or the call below stops type-checking).
      observed?: ObservedConversation;
      contactVoiceReply?: boolean | null;
      replyIsAudioWith?: (voiceReply: boolean | null) => boolean;
      timezone?: string;
      vocab?: ChatwootVocab;
      shownLabels?: {
        conversation?: string[];
        contact?: string[];
        task?: string[];
      };
      protectedLabels?: string[];
      resolveLabels?: string[];
      resolveCaseHold?: CaseInbox | null;
      allowedLabels?: string[];
      outsideAllowedLabels?: "refuse" | "accept";
      labelRemoval?: "any" | "allowed";
      allowedPriorities?: ConversationPriorityValue[];
      onPriorityCall?: PriorityCallReporter;
      writableAttributes?: WritableAttribute[];
      onAttributeRefused?: AttributeRefusalReporter;
      onBasisRefused?: BasisRefusalReporter;
      vocabUnavailable?: boolean;
      expiresOn?: AbortSignal;
      beforeCustomerSend?: () => Promise<void>;
      wentToAnother?: () => Promise<boolean>;
      stillWanted?: (asked?: {
        afterOwnTransfer?: boolean;
      }) => Promise<boolean>;
      kanban?: KanbanContext;
      sendImage?: SendImageConfig;
      contactFields?: ContactFieldsConfig;
      crossInboxCase?: {
        config: CrossInboxCaseConfig;
        contactId: number | null;
        sign?: (text: string) => string;
        renderSubject?: (summary: string | null) => string | null;
        interpolate?: (template: string) => string;
        attendanceStartedAt?: () => Promise<Date | null>;
      };
      screenCustomerText?: (text: string) => Promise<CustomerTextVerdict>;
      fetchImpl?: typeof fetch;
      assertSafe?: ImageFetchDeps["assertSafe"];
      toolInstructions?: Partial<Record<NativeToolName, string>>;
      kanbanRequireBasis?: boolean;
      onSideEffectError?: SideEffectErrorReporter;
      onNoEffect?: (toolName: string) => void;
      onLabelsWritten?: LabelWriteReporter;
    },
    allowed?: Iterable<string>,
  ) => StructuredToolInterface[];
  mcp?: McpLoadDeps;
  // What a channel with no conversation does with document tools, which need a turn to attach the
  // file to: the playground simulates them (see DocumentToolDeps.simulate), the client channel does
  // not offer them. Absent means they run.
  documents?: "simulated" | "omitted";
  // Flow telemetry context for THIS turn. When present, an MCP discovery failure is surfaced as a
  // flowlog warn (visible in the Logs page; paged on inbox traffic) instead of only a stdout log.
  flow?: FlowContext;
  // The `customer_choice` judge's model factory and ledger writer, injectable like the turn's own.
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  persistUsage?: UsagePersist;
  // The scheduler job's signal, for a tool that makes its own model call (the `customer_choice`
  // judge): a job past its deadline starts no call, as the turn's own model does not.
  signal?: AbortSignal;
  // The permit class of that call, the turn's own (BuildAgentGraphParams.modelPriority).
  modelPriority?: PermitClass;
  // Swaps tools of the assembled list before the precondition wrapper goes on (the playground's
  // canned results), so a stand-in is refused by the same rules as the tool it replaces.
  replaceTools?: (
    tools: StructuredToolInterface[],
  ) => StructuredToolInterface[];
}

// Native Chatwoot tools + allowlisted custom HTTP tools + allowlisted MCP tools. buildNativeTools
// is injected so this module does not import the native-tools file (which the nudge path may want
// to vary), keeping the dependency graph shallow.
export async function buildToolset(
  cfg: AgentConfig,
  ctx: ToolsetCtx,
  deps: ToolBuildDeps,
): Promise<StructuredToolInterface[]> {
  const resolveCredential = (ref: string) =>
    resolveInjectableCredential(ctx.base, ctx.tenantId, ref);
  // Resolves an integration's chosen BusinessHours by id → the whole schedule (scoped read; RLS
  // fences it to this tenant, so a stale/other-tenant id yields null ⇒ the Calendar availability tool
  // treats the schedule as "always on"). Mirrors resolveCredential's bound-closure shape.
  const resolveBusinessHours = (id: string): Promise<Schedule | null> =>
    readSchedule(sysCtx(ctx.tenantId), id, ctx.base);
  const flow = deps.flow;
  const spokeToCustomer = (): void => {
    if (ctx.turnState) ctx.turnState.spokeOutsideTheReply = true;
    ctx.onCustomerSend?.();
  };
  const answeredCustomer = (): void => {
    if (ctx.turnState) ctx.turnState.answeredOutsideTheReply = true;
    spokeToCustomer();
  };
  // A side effect that fails INSIDE a tool that still returns success is invisible in the
  // tool's own flowlog line (the tool legitimately succeeded for the model). This binding lets toolpacks and
  // native tools surface those failures as their OWN `tool`-stage warn line (same shape as the MCP
  // onDiscoverError below): visible in the Logs page, and inbox traffic pages minLevel:warn alert
  // channels. detail.tool names the trail card; detail.phase discriminates the side effect.
  const onSideEffectError = flow
    ? (e: Parameters<SideEffectErrorReporter>[0]) =>
        emitFlowEvent(flow, sideEffectFlowEvent(e))
    : undefined;
  // The two closures a tool calls to say a booking now stands, or no longer does: the Calendar
  // toolpack and any HTTP tool whose definition declares an appointment. The POLICY
  // (offsets/confirmation, or none at all) comes from the caller; this only binds the MECHANISM to
  // the tenant and THIS conversation's thread. Wired on any real conversation, regardless of the
  // per-integration reminder toggle: the RECORD is not about sending a reminder.
  const apptThreadId =
    ctx.conversationId > 0
      ? chatwootThreadId(ctx.tenantId, ctx.instanceId, ctx.conversationId)
      : null;
  const apptSideEffects = apptThreadId
    ? appointmentSideEffects({
        tenantId: ctx.tenantId,
        threadId: apptThreadId,
        contactId: cfg.contactDbId ?? null,
        base: ctx.base,
        report: onSideEffectError,
        // NOTE: A MUTED CLIENT DOES NOT REACH A JOB THAT RUNS LATER. A reminder is armed now and
        // delivered on its own tick through the inbox's RESPONDER and a client of its own, so an
        // observation could reach the customer through a door the mute never sees. The booking
        // itself is still recorded: the record is not the reminder.
        armReminders: !ctx.client.muted,
      })
    : undefined;
  const appointmentBookedFn = apptSideEffects?.booked;
  const cancelAppointmentFn = apptSideEffects?.cancel;
  // `{{conversation_ref}}`: the handle an HTTP tool gives the operator's own system so
  // it can send an event back to THIS conversation later. Bound to the same thread key the
  // appointment closures use. NOT on a muted turn, for the reason the reminders above give: the
  // event is delivered later, through the inbox's responder and a client of its own, so handing the
  // door out from a turn whose sends are refused is a send through a door the mute never sees.
  const conversationRefFn =
    apptThreadId && !ctx.client.muted
      ? (integrationInstanceId: bigint) =>
          ensureConversationRef({
            tenantId: ctx.tenantId,
            integrationInstanceId,
            threadId: apptThreadId,
            base: ctx.base,
          })
      : undefined;
  // `{{proactive.<field>}}` and `context.proactive`: the data of the message sent in this conversation.
  // On a muted turn too, since it only reads.
  const proactiveData =
    ctx.conversationId > 0
      ? proactiveDataReader({
          base: ctx.base,
          tenantId: ctx.tenantId,
          chatwootInstanceId: ctx.instanceId,
          chatwootConversationId: ctx.conversationId,
        })
      : undefined;
  // Slow-tool ack: posts the per-tool "I'll look into that…" message (with a typing indicator)
  // before the tool runs; a failure is swallowed so it never blocks the tool. Only on a real
  // conversation (the playground uses conversationId 0 and a dummy client), and not on a muted turn,
  // whose transport refuses it: an observation would log a failed ack before every slow tool. It
  // answers whether the tool may still RUN: the send is a wait after the graph's ask at the tool
  // boundary, so a run called off inside it (the operator's flip to monitoring) shows no typing and
  // makes no request after it. Only an explicit `false` stops the tool; an unanswered fence does not.
  const emitAck =
    ctx.conversationId > 0 && !ctx.client.muted && !ctx.onCall
      ? async (message: string): Promise<boolean> => {
          try {
            if (ctx.beforeCustomerSend) {
              await ctx.beforeCustomerSend();
              // NOTE: that is a wait of its own, so the fence is asked again at the send.
              if (ctx.stillWanted && !(await ctx.stillWanted())) return false;
            }
            await ctx.client.sendMessage(ctx.conversationId, message);
            // NOTE: recorded the instant it lands, and before the withdrawal check below: the
            // message is on the customer's phone either way, and the operator's timeline must not
            // call that turn silent.
            spokeToCustomer();
            sayInCall(message, { holding: true });
            if (ctx.stillWanted && !(await ctx.stillWanted())) {
              logger.info(
                "tool ack: the run was called off after the acknowledgement (conv=%s); the tool will not run",
                String(ctx.conversationId),
              );
              return false;
            }
            await ctx.client.toggleTyping(ctx.conversationId, true);
          } catch (e) {
            logger.warn(
              "tool ack failed (conv=%s): %s",
              String(ctx.conversationId),
              e instanceof Error ? e.message : String(e),
            );
          }
          return true;
        }
      : undefined;
  // The conversation variables an HTTP tool's {{context}} placeholders read and a code tool's
  // `context` argument and an MCP connection's headers carry: one object, so the three cannot disagree
  // about a name.
  const turnContext = {
    ...(ctx.conversationId > 0
      ? { conversation_id: String(ctx.conversationId) }
      : {}),
    ...(ctx.messageId && ctx.messageId > 0
      ? { message_id: String(ctx.messageId) }
      : {}),
    ...cfg.httpToolContext,
  };
  const mcpTools = await loadMcpToolsForAgent(ctx.tenantId, cfg.mcpSelections, {
    context: turnContext,
    // NOTE: Default google_oauth refresh (overridable by tests via deps.mcp). Resolves the entry id from
    // the `vault:<id>` ref and returns a fresh access token, refreshing via Google when stale.
    refreshCredential: (tenantId, ref) =>
      resolveInjectableCredential(ctx.base, tenantId, ref),
    renewCredential: (tenantId, ref, rejected) =>
      renewInjectableCredential(ctx.base, tenantId, ref, rejected),
    // NOTE: A connection that fails discovery degrades the toolset silently (fail-open). When a flow ctx is
    // present, also surface it as a flowlog `tool` warn → visible in the Logs page and (inbox traffic
    // only) paged to alert channels. Best-effort: the emit is fire-and-forget and never throws.
    onDiscoverError: flow
      ? (sel, err) =>
          emitFlowEvent(flow, {
            stage: "tool",
            level: "warn",
            status: "error",
            detail: {
              mcp: sel.name,
              connId: String(sel.connId),
              phase: "discover",
            },
            errorMessage: err instanceof Error ? err.message : String(err),
          })
      : undefined,
    ...deps.mcp,
  });
  const toolpackTools = buildToolpackTools(cfg.integrationSelections, {
    tenantId: ctx.tenantId,
    expiresOn: ctx.expiresOn,
    // NOTE: Wrapped onto the pack's fetch at the build seam, next to the deadline and for the same reason:
    // four packs with four request helpers is four places to forget.
    stillWanted: ctx.stillWanted,
    onNoEffect: scopedNoEffect(ctx.onNoEffect),
    ...(ctx.outboundFetch ? { fetchImpl: ctx.outboundFetch } : {}),
    base: ctx.base,
    threadId: ctx.threadId,
    // NOTE: The current customer, so a toolpack can isolate per-contact data (e.g. Calendar appointments).
    // null on the playground (no mirrored contact) → such tools fail closed.
    contactDbId: cfg.contactDbId,
    resolveCredential,
    resolveGoogleAccess: (ref: string) =>
      resolveGoogleCredentialAccess(ctx.base, ctx.tenantId, ref),
    // NOTE: Read at call time, like every other resolver here: a turn that sends no email pays no query.
    resolveContactEmail: async () => {
      const id = cfg.contactDbId;
      if (id == null) return null;
      const row = await runScopedOn(ctx.base, sysCtx(ctx.tenantId), (db) =>
        db.contact.findUnique({ where: { id }, select: { email: true } }),
      );
      const email = row?.email?.trim();
      return email ? email : null;
    },
    // NOTE: Live from Chatwoot, for the Calendar invite: the mirror misses an email an agent typed in
    // Chatwoot (no contact_updated reaches a bot). Read only when a create invites, so a turn that
    // books nothing pays no call. Only a real conversation has a client that reaches Chatwoot.
    ...(ctx.conversationId > 0
      ? {
          readContactEmail: async () => {
            const id = cfg.chatwootContactId;
            return id == null ? null : ctx.client.getContactEmail(id);
          },
        }
      : {}),
    resolveBusinessHours,
    appointmentBooked: appointmentBookedFn,
    cancelAppointment: cancelAppointmentFn,
    onSideEffectError,
    // NOTE: Fire-and-forget: the count never holds the tool call, and its own failure is logged.
    onGoogleMcpUsage: (credentialRef, event) => {
      void recordGoogleMcpUsage(ctx.tenantId, credentialRef, event, ctx.base);
    },
    ...(ctx.client.muted ? { muted: true } : {}),
    // NOTE: Only a real conversation gets the live handle (mirrors the emitAck gate); the playground
    // builds with conversationId 0 + a stub client, so customer-delivery tools degrade.
    ...(ctx.conversationId > 0
      ? {
          chatwoot: {
            client: ctx.client,
            conversationId: ctx.conversationId,
            onSent: answeredCustomer,
            ...(ctx.beforeCustomerSend
              ? { beforeSend: ctx.beforeCustomerSend }
              : {}),
          },
        }
      : {}),
  });
  // Ground agent_choice handoff: resolve the conversation's inbox members and the instance's teams
  // (network, outside the tx; cached per inbox) so the tool description lists real names and the
  // model's pick resolves to an id. Only on a real conversation — the playground builds with conversationId 0 + a stub client.
  // Best-effort: a failure leaves it ungrounded (the tool still works, with a private note on a miss).
  // A pinned target is account-scoped: if the conversation's account differs from where the target
  // was picked (targetInstanceId), the stored id is invalid here — fall back to agent_choice so the
  // model can pick a valid target from THIS account. null targetInstanceId ⇒ legacy/single-account
  // pinned, honored as-is. The editor already blocks pinning across accounts; this covers later drift.
  const hc = cfg.handoffConfig;
  const pinnedForeign =
    hc.mode === "pinned" &&
    hc.targetInstanceId != null &&
    hc.targetInstanceId !== Number(ctx.instanceId);
  const effectiveHandoff = pinnedForeign
    ? { ...hc, mode: "agent_choice" as const }
    : hc;
  let handoffTargets: HandoffTargets | undefined;
  // The operator's closed list, when one applies in this account: it is the whole offer. Asked of the
  // saved config, so a pin turned into agent_choice above is offered the live list. An agent on it is
  // offered only when a member of THIS conversation's inbox, since the list is per account and an
  // agent serving two inboxes lists the members of both: one who cannot see the conversation is
  // dropped, the default included, and a member list that cannot be read drops them all. What is
  // left stays the offer even when empty, which is never the live roster.
  let handoffDestinations = handoffDestinationsFor(hc, ctx.instanceId);
  if (
    handoffDestinations?.some((d) => d.kind === "agent") &&
    ctx.conversationId > 0
  ) {
    let members: Set<number> = new Set();
    try {
      if (cfg.chatwootInboxId !== null)
        members = new Set(
          (
            await loadInboxMembers(
              ctx.client,
              ctx.instanceId,
              cfg.chatwootInboxId,
            )
          ).map((a) => a.id),
        );
    } catch (e) {
      logger.warn(
        "handoff inbox members fetch failed (tenant=%s): %s",
        String(ctx.tenantId),
        e instanceof Error ? e.message : String(e),
      );
    }
    handoffDestinations = handoffDestinations.filter(
      (d) => d.kind === "team" || members.has(d.id),
    );
  }
  // The conversation's inbox, for the members the model may choose from, is the mirror's: a
  // conversation never changes inbox (docs/chatwoot.md). A row that does not know it yet offers the
  // teams and no agent.
  if (
    effectiveHandoff.mode === "agent_choice" &&
    !handoffDestinations &&
    ctx.conversationId > 0
  ) {
    try {
      handoffTargets = await loadHandoffTargets(
        ctx.client,
        ctx.instanceId,
        cfg.chatwootInboxId,
      );
    } catch (e) {
      logger.warn(
        "handoff targets fetch failed (tenant=%s): %s",
        String(ctx.tenantId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  // Ground set_labels / set_custom_attribute with the account's real labels + attribute
  // definitions (network, outside the tx; cached per instance). Only on a real conversation and only
  // when one of those tools is actually granted (undefined allowlist ⇒ all). Best-effort: a failure
  // leaves the tools with generic descriptions.
  const vocabTools = ["set_labels", "set_custom_attribute"];
  const needsVocab =
    !cfg.nativeToolsAllow ||
    cfg.nativeToolsAllow.some((n) => vocabTools.includes(n));
  let vocab: ChatwootVocab | undefined;
  let vocabUnavailable = false;
  if (needsVocab && ctx.conversationId > 0) {
    try {
      vocab = await loadChatwootVocab(
        ctx.client,
        `${ctx.tenantId}:${ctx.instanceId}`,
      );
    } catch (e) {
      vocabUnavailable = true;
      logger.warn(
        "chatwoot vocab fetch failed (tenant=%s): %s",
        String(ctx.tenantId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  // Resolve this conversation's kanban card (board + current step + steps) ONLY when a tool that reads
  // it is granted: kanban_move_card and update_kanban_task always. set_custom_attribute and set_labels
  // use the `task` scope only sometimes, so they resolve it only when the account defines card
  // attributes or the operator listed a task key for set_custom_attribute; otherwise every attribute
  // or label agent, the decisions observer included, would pay the read on accounts with no funnel.
  // The cost is one conversation GET per turn (the board's steps are cached). Best-effort.
  const allow = cfg.nativeToolsAllow;
  const grantsKanban =
    !allow ||
    allow.some((n) => KANBAN_CARD_TOOLS.includes(n)) ||
    (allow.some((n) => KANBAN_CARD_SCOPE_TOOLS.includes(n)) &&
      attributesForModel(vocab, "task_attribute").length > 0) ||
    (allow.includes("set_custom_attribute") &&
      (cfg.writableAttributes ?? []).some((a) => a.scope === "task"));
  let kanban: KanbanContext | undefined;
  if (grantsKanban && ctx.conversationId > 0) {
    try {
      kanban =
        (await loadKanbanContext(
          ctx.client,
          ctx.conversationId,
          `${ctx.tenantId}:${ctx.instanceId}`,
        )) ?? undefined;
    } catch (e) {
      logger.warn(
        "kanban context fetch failed (tenant=%s): %s",
        String(ctx.tenantId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  // THE LABELS RIGHT NOW, read once and handed to the tool as `shownLabels`: GROUNDING, not
  // authority. The tool names a delta, so a removal comes from `remove`, never from a label missing
  // here; the read lets the model ask for the canonical value instead of inventing a synonym. A
  // scope that fails to read is ABSENT, never `[]`, which would say "no labels" and invite a
  // redundant `add`. The conversation's set is one GET, only when the tool is granted on a real
  // conversation; the card's comes with the kanban snapshot. The CONTACT's is not read (a DB lookup
  // plus a GET every turn, for durable traits a turn rarely retracts), so that scope stays additive.
  const grantsLabels =
    !cfg.nativeToolsAllow || cfg.nativeToolsAllow.includes("set_labels");
  const shownLabels: {
    conversation?: string[];
    contact?: string[];
    task?: string[];
  } = {};
  // A guarded label is SHOWN and refused at write time: nothing is removed unless named, and
  // hiding it would make a fenced agent invent a name for the canonical value. Applied at the SEAM,
  // so every scope answers with the same function (graph/tools/label-view.ts).
  const shownProjection = (labels: string[]): string[] =>
    modelVisibleLabels(labels);
  if (grantsLabels && ctx.conversationId > 0) {
    if (kanban) shownLabels.task = shownProjection(kanban.card.labels);
    try {
      shownLabels.conversation = shownProjection(
        ctx.conversationLabels ??
          (await ctx.client.getConversationLabels(ctx.conversationId)),
      );
    } catch (e) {
      logger.warn(
        "conversation labels fetch failed (tenant=%s): %s",
        String(ctx.tenantId),
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  // Operator-authored per-tool guidance (handoff transfer logic / funnel notes), appended to the
  // respective native tool descriptions. Only keys with text are set.
  const toolInstructions: Partial<Record<NativeToolName, string>> = {
    ...cfg.toolGuidance,
  };
  // NOTE: handoff/kanban guidance lives in their own grouped config; let it win over the flat map for those
  // two tools (the editor writes them there, not into settings.toolGuidance).
  if (cfg.handoffConfig.instructions) {
    toolInstructions.handoff_to_human = cfg.handoffConfig.instructions;
  }
  if (cfg.kanbanConfig.instructions) {
    toolInstructions.kanban_move_card = cfg.kanbanConfig.instructions;
  }
  // The order below IS the precedence when two sources claim one name — see unique-names.ts. Native
  // first, because those are the tools the operator cannot rename.
  const nativeTools = deps.buildNativeTools(
    {
      client: ctx.client,
      conversationId: ctx.conversationId,
      quoteChannel: {
        channelType: cfg.channelType,
        whatsappProvider: cfg.whatsappProvider,
      },
      instanceId: ctx.instanceId,
      turnState: ctx.turnState,
      handoffState: ctx.handoffState,
      ...(ctx.proactive ? { proactive: true } : {}),
      ...(ctx.noteTurn ? { noteTurn: true } : {}),
      transferWithSummary: cfg.transferWithSummary,
      handoff: effectiveHandoff,
      handoffTargets,
      ...(handoffDestinations ? { handoffDestinations } : {}),
      // NOTE: The name the model asked for and the destination's name are values of the call, so they
      // travel only where the agent logs tool values: the outcome and the target's kind and id always do.
      ...(flow
        ? {
            onHandoffDestination: (
              c: Parameters<HandoffDestinationReporter>[0],
            ) =>
              emitFlowEvent(flow, {
                stage: "tool",
                level: "info",
                status: "ok",
                detail: {
                  tool: "handoff_to_human",
                  phase: "destination",
                  ...(cfg.logToolValues ? { asked: c.asked } : {}),
                  outcome: c.outcome,
                  destination: c.destination
                    ? {
                        kind: c.destination.kind,
                        id: c.destination.id,
                        ...(cfg.logToolValues
                          ? { name: c.destination.name }
                          : {}),
                      }
                    : null,
                },
              }),
          }
        : {}),
      tenantId: ctx.tenantId,
      base: ctx.base,
      contactDbId: cfg.contactDbId,
      conversationDbId: cfg.conversationDbId,
      observed: ctx.observed,
      contactVoiceReply: cfg.contactVoiceReply,
      replyIsAudioWith: ctx.replyIsAudioWith,
      timezone: cfg.timezone,
      vocab,
      ...(vocabUnavailable ? { vocabUnavailable } : {}),
      shownLabels,
      ...(ctx.conversationLabelsRead
        ? { conversationLabelsRead: ctx.conversationLabelsRead }
        : {}),
      ...(ctx.writesAlone ? { writesAlone: ctx.writesAlone } : {}),
      protectedLabels: cfg.protectedLabels,
      resolveLabels: cfg.resolveLabels,
      resolveCaseHold: caseHoldOn(
        cfg.resolveCaseHold,
        ctx.instanceId,
        cfg.chatwootContactId,
      ),
      allowedLabels: cfg.allowedLabels,
      outsideAllowedLabels: cfg.outsideAllowedLabels,
      labelRemoval: cfg.labelRemoval,
      allowedPriorities: cfg.allowedPriorities,
      // NOTE: The value always travels: it is one of five fixed words, never customer text.
      ...(flow
        ? {
            onPriorityCall: (c: Parameters<PriorityCallReporter>[0]) =>
              emitFlowEvent(flow, {
                stage: "tool",
                level: "info",
                status: c.outcome === "set" ? "ok" : "skipped",
                detail: {
                  tool: "set_conversation_priority",
                  phase: "priority",
                  priority: c.priority,
                  outcome: c.outcome,
                },
              }),
          }
        : {}),
      writableAttributes: cfg.writableAttributes,
      // NOTE: A refused attribute write is its own `tool` line at info: the model is told and asks
      // again, and the operator sees which rule held the value back. The rule, never the value.
      ...(flow
        ? {
            onAttributeRefused: (r: AttributeRefusal) =>
              emitFlowEvent(flow, {
                stage: "tool",
                level: "info",
                status: "skipped",
                detail: {
                  tool: "set_custom_attribute",
                  phase: "attribute_refused",
                  scope: r.scope,
                  rule: r.rule,
                  ...(r.key ? { key: r.key } : {}),
                },
              }),
          }
        : {}),
      // NOTE: A call refused on the basis it declared is its own `tool` line at info. The value
      // always travels: it is one of the tool's own fixed words, never customer text.
      ...(flow
        ? {
            onBasisRefused: (r: Parameters<BasisRefusalReporter>[0]) =>
              emitFlowEvent(flow, {
                stage: "tool",
                level: "info",
                status: "skipped",
                detail: {
                  tool: r.tool,
                  phase: "basis_refused",
                  basis: r.basis,
                },
              }),
          }
        : {}),
      // NOTE: The same fence the ack above asks, handed on to set_labels: its write waits for a queue
      // that `/reset` also uses, and that wait is after the graph's ask at the tool boundary.
      stillWanted: ctx.stillWanted,
      wentToAnother: ctx.wentToAnother,
      beforeCustomerSend: ctx.beforeCustomerSend,
      onNoEffect: ctx.onNoEffect,
      // NOTE: A caller with its own record of the turn (the observation tick) keeps it. Every other
      // turn gets the write as its own `tool` line, so `outsideAllowed` under `accept` is counted on
      // a responder and a follow-up turn too, as the setting promises. Counts and operator titles
      // only: see graph/tools/label-writes.ts.
      onLabelsWritten:
        ctx.onLabelsWritten ??
        (flow
          ? (write) =>
              emitFlowEvent(flow, {
                stage: "tool",
                level: "info",
                status: "ok",
                detail: { ...write, tool: "set_labels", phase: "labels" },
              })
          : undefined),
      kanban,
      sendImage: cfg.sendImageConfig,
      contactFields: cfg.contactFieldsConfig,
      // NOTE: The inbox id is account-scoped: on a conversation of another account it names a different
      // inbox or none, so the tool is not built there (same drift the pinned handoff covers above).
      // The playground (conversationId 0, instance 0) belongs to no account and only simulates the
      // tool, so it keeps it: an operator testing the escalation is what the playground is for.
      crossInboxCase:
        ctx.conversationId === 0 ||
        cfg.crossInboxCaseConfig.targetInstanceId == null ||
        cfg.crossInboxCaseConfig.targetInstanceId === Number(ctx.instanceId)
          ? {
              config: cfg.crossInboxCaseConfig,
              contactId: cfg.chatwootContactId,
              // NOTE: Read only when the files block asks for the attendance scope, and only on a real
              // conversation of a known contact-inbox, which is what keys the memory thread.
              ...(ctx.conversationId > 0 &&
              cfg.contactInboxId != null &&
              cfg.crossInboxCaseConfig.carryAttachments.mode === "attendance"
                ? {
                    attendanceStartedAt: async () =>
                      attendanceStartedAt(
                        {
                          // NOTE: The saver the running graph writes to, so the boundary reads the same thread.
                          checkpointer:
                            ctx.checkpointer ?? (await getCheckpointer()),
                          base: ctx.base,
                        },
                        {
                          tenantId: ctx.tenantId,
                          instanceId: ctx.instanceId,
                          contactInboxId: cfg.contactInboxId as number,
                        },
                      ),
                  }
                : {}),
              renderSubject: (summary: string | null) =>
                renderCaseSubject(
                  cfg.crossInboxCaseConfig.subjectTemplate,
                  summary,
                  (t) =>
                    interpolatePromptVars(t, cfg.promptVars, cfg.promptOpts),
                ),
              // NOTE: The operator's opening and note templates take the same context variables, fenced
              // as values: a contact's name is theirs, not the operator's, and must not run as Liquid.
              interpolate: (t: string) =>
                interpolatePromptVars(t, cfg.promptVars, {
                  ...cfg.promptOpts,
                  wrap: markValue,
                }),
              // NOTE: The opening reaches the customer, so it carries the agent's signature like every reply
              // (docs/signature.md); one message, one chunk. The model's text is escaped for Chatwoot's
              // Liquid and the signature is not.
              sign: (text: string) => {
                const sig = signatureFor(
                  cfg.signatureConfig,
                  cfg.promptVars,
                  cfg.promptOpts,
                );
                if (!sig) return literalForChatwoot(text);
                const [out = literalForChatwoot(text)] = attachSignature(
                  [text],
                  sig,
                  cfg.signatureConfig,
                  undefined,
                  literalForChatwoot,
                );
                return out;
              },
            }
          : undefined,
      screenCustomerText: ctx.screenCustomerText,
      fetchImpl: ctx.imageDeps?.fetchImpl,
      assertSafe: ctx.imageDeps?.assertSafe,
      toolInstructions,
      kanbanRequireBasis: cfg.kanbanConfig.requireBasis,
      onSideEffectError,
    },
    cfg.nativeToolsAllow,
  );
  // The names no other source may answer under, which is every native name this agent did NOT build:
  // the ones it did are already first in the list and win by order. See unique-names.ts for why the
  // reservation cannot be left to ordering alone.
  const builtNativeNames = new Set(nativeTools.map((t) => t.name));
  // `reply_as_text`, on every turn of an agent that turned it on, text and audio alike.
  // Only a caller that delivers a reply which can be spoken hands over the holder (the reactive turn
  // and the playground), so the observer and the nudge, which never synthesize, are not offered it.
  // Placed with the natives so a tenant tool that happens to share the name is the one dropped: the
  // operator switched this one on in the audio settings.
  const tts = cfg.ttsConfig;
  const replyAsText =
    ctx.replyChoice && configNativeNames(tts).length > 0
      ? [
          buildReplyAsTextTool({
            choice: ctx.replyChoice,
            note: tts.textChoiceNote,
          }),
        ]
      : [];
  // The same rule `resolveNameForAgent` reads a name's owner by (name-owners.ts), over the built tools.
  const { kept: tools, dropped } = claimNames<StructuredToolInterface>(
    {
      native: [...nativeTools, ...replyAsText],
      // NOTE: A DOCUMENT IS AN ATTACHMENT TO THE CUSTOMER, so a muted turn is not offered one:
      // without a turnState to queue into it refuses every call anyway, and with one it would
      // deliver through the very send this client exists to refuse. Same reading
      // `buildNativeTools` and the toolpacks make.
      document:
        ctx.client.muted || deps.documents === "omitted"
          ? []
          : buildDocumentTools(cfg.documentSelections, {
              tenantId: ctx.tenantId,
              turnState: ctx.turnState,
              // NOTE: The document is bound to the conversation by its THREAD key, never by the conversation id
              // alone: that id only identifies a conversation within one Chatwoot account, and a tenant can
              // have several. Absent off a real conversation, and the document is then issued unbound.
              threadId: apptThreadId ?? undefined,
              chatwootInstanceId:
                ctx.conversationId > 0 ? ctx.instanceId : null,
              conversationDbId: cfg.conversationDbId,
              base: ctx.base,
              storageDir: ctx.documentsStorageDir,
              // NOTE: The same zone the agent tells the time in, so a document's date and a message saying "hoje"
              // cannot disagree by a day.
              timezone: cfg.timezone,
              simulate: deps.documents === "simulated",
            }),
      http: buildHttpTools(cfg.httpToolDefs, {
        resolveCredential,
        renewCredential: (ref: string, rejected: string) =>
          renewInjectableCredential(ctx.base, ctx.tenantId, ref, rejected),
        resolveCredentialFields: (ref: string) =>
          resolveCredentialFields(ctx.base, ctx.tenantId, ref),
        emitAck,
        ...(ctx.httpToolTimeoutMs !== undefined
          ? { timeoutMs: ctx.httpToolTimeoutMs }
          : {}),
        expiresOn: ctx.expiresOn,
        // NOTE: The same fence the native tools and the precondition wrapper ask, at the same point: past
        // every wait, immediately before the request leaves for somebody else's system.
        stillWanted: ctx.stillWanted,
        onNoEffect: scopedNoEffect(ctx.onNoEffect),
        ...(ctx.outboundFetch ? { fetchImpl: ctx.outboundFetch } : {}),
        // NOTE: HTTP tools are https-only unless allowHttp. In dev (where SSRF_ALLOW_PRIVATE_TARGETS is on by
        // default) operators legitimately point tools at local http services (see .env.example); prod
        // keeps the flag false → https-only. Ties the two so a local HTTP tool works without extra config.
        allowHttp: config.ssrf.allowPrivateTargets,
        context: turnContext,
        // NOTE: The zone an offset-less start from a declared response is read in. Same value the documents
        // tool gets, and for the same reason: two readers of the operator's own wall clock must not
        // disagree by three hours.
        timezone: cfg.timezone,
        // NOTE: The same two closures the toolpacks get, for a tool whose DEFINITION declares that
        // its response describes an appointment. Wired identically: undefined on the
        // playground, where nothing is recorded, and the declaration then simply does nothing.
        appointmentBooked: appointmentBookedFn,
        cancelAppointment: cancelAppointmentFn,
        conversationRef: conversationRefFn,
        proactiveData,
        onSideEffectError,
      }),
      code: buildCodeTools(cfg.codeToolDefs, {
        timezone: cfg.timezone,
        context: turnContext,
        // NOTE: The two attribute bags, read when the tool is CALLED, through the same loader a
        // precondition uses (tool-preconditions.ts is the one vocabulary for both). Off a real
        // conversation the ids are null and the bags come back empty.
        loadState: preconditionStateLoader({
          base: ctx.base,
          tenantId: ctx.tenantId,
          conversationDbId: cfg.conversationDbId ?? null,
          contactDbId: cfg.contactDbId ?? null,
        }),
        proactiveData,
        onSideEffectError,
      }),
      table: buildDataTableTools(cfg.dataTableSelections, {
        tenantId: ctx.tenantId,
        agentId: cfg.agentId,
        base: ctx.base,
      }),
      mcp: mcpTools,
      toolpack: toolpackTools,
      rag: buildRagTools(
        {
          tenantId: ctx.tenantId,
          base: ctx.base,
          knowledgeBaseIds: cfg.ragConfig?.knowledgeBaseIds ?? [],
          knowledgeBases: cfg.ragConfig?.knowledgeBases,
          threadId: ctx.threadId,
          agentId: cfg.agentId,
          maxDistance: cfg.ragConfig?.maxDistance,
        },
        cfg.ragConfig?.tools,
        // A note turn answers in a private note and writes nothing else: the knowledge search stays,
        // the suggestion writer (an entry queued for review) does not.
      ).filter((t) => !(ctx.noteTurn && t.name === "suggest_kb_entry")),
    },
    (t) => t.name,
    NATIVE_TOOL_NAMES.filter((n) => !builtNativeNames.has(n)),
  );
  // The precondition seam, and the reason the whole feature is six lines: every source's tools have
  // already been merged into ONE name-unique list above, so a map keyed by name reaches native,
  // document, HTTP, MCP, toolpack and RAG at once. An agent with no preconditions gets the same
  // array back, untouched.
  const guarded = applyToolPreconditions(
    deps.replaceTools ? deps.replaceTools(tools) : tools,
    cfg.toolPreconditions,
    preconditionStateLoader({
      base: ctx.base,
      tenantId: ctx.tenantId,
      conversationDbId: cfg.conversationDbId ?? null,
      contactDbId: cfg.contactDbId ?? null,
    }),
    flow
      ? (info) => emitFlowEvent(flow, preconditionFlowEvent(info))
      : undefined,
    (unmatched) => {
      // NOTE: A rule that matches no assembled tool guards nothing and reads on screen exactly like one
      // that does. Reported at assembly because this is the first and only point where the whole
      // toolset is known.
      if (flow) emitFlowEvent(flow, unmatchedPreconditionEvent(unmatched));
      logger.warn(
        "agent %s: precondition(s) on tool(s) not in this turn's toolset (%s) — the tool is NOT guarded",
        String(cfg.agentId),
        unmatched.join(", "),
      );
    },
    // NOTE: The same fence every handler that waits before writing asks: this wrapper puts a state
    // read between the graph's ask and the call, so a tool whose first act is a write would
    // otherwise lose the cover that ask gives it.
    ctx.stillWanted,
    scopedNoEffect(ctx.onNoEffect),
    customerChoiceCheck(cfg, ctx, deps),
  );
  if (dropped.length > 0) {
    // NOTE: The operator is the only one who can fix this, and the symptom they would otherwise see
    // is a tool that quietly does nothing (or, on a provider that rejects a duplicated function
    // name, an agent that stops replying). So it goes where they look at the turn, not only to the
    // process log, which on a managed deploy they may have no way to read at all.
    if (flow) emitFlowEvent(flow, droppedToolNamesEvent(dropped));
    // NOTE: the line names the tool that lost and not what to rename: renaming exists for an MCP
    // connection (the slug comes from its display name) but not for the commonest case, two
    // instances of one toolpack exposing identical names that come from the pack.
    logger.warn(
      "agent %s: %d tool(s) dropped for a duplicate name (%s)",
      String(cfg.agentId),
      dropped.length,
      [...new Set(dropped)].join(", "),
    );
  }
  // NOTE: LAST, so it is the outermost wrapper: the schema parse that refuses a call happens in the
  // innermost tool, and this has to be the frame the exception passes through on its way out. One
  // wrap here covers every caller of this builder (turn, nudge, observation, playground), whose own
  // ToolFlowLogger cannot see such a refusal.
  return logSchemaRefusals(guarded, flow, cfg.logToolValues);
}

export interface CallbacksArgs {
  tenantId: bigint;
  threadId: string;
  base?: PrismaClient;
  persistUsage?: UsagePersist;
  node?: UsageNode;
  // The model to LABEL the usage row with. Defaults to the agent's own model, which is right for the
  // turn itself; a secondary call on a separately-configured model (the speech normalizer) must pass
  // the model it actually billed, or the row attributes that spend to the wrong model. The provider
  // travels with it, because the price of a model is its provider's.
  billedModel?: { provider: string; model: string };
  // The conversation to ATTRIBUTE the usage row and the trace to. Defaults to the one the config was
  // loaded for, which is right for a turn; memory compaction is the exception, because a claimed job
  // can find the thread already past the conversation its payload named, and the summary it bills is
  // of the segment it actually cut.
  conversationId?: bigint | null;
  // Passed through to the Langfuse handler: false for a secondary call sharing the turn's trace.
  // See TraceContext.updateRoot.
  updateRoot?: boolean;
  // Usage segmentation: "inbox" (real traffic, default) | "playground" (operator test turns).
  source?: UsageSource;
  // A client-channel turn for an anonymous visitor's session, marked on its usage rows.
  anonymous?: boolean;
  // Per-turn id → the Langfuse trace id (correlates a trace with the ExecutionLog turn). Omitted
  // lets Langfuse generate its own id.
  turnId?: string;
  // The toolset bound to the model this turn → trace metadata (names always, schemas in debug mode).
  tools?: StructuredToolInterface[];
  // Every span is sent without content (TraceContext.redactAll): a call handed text flattened from
  // messages that carry a sensitive call or result, where the mark no longer travels (compaction).
  redactAll?: boolean;
}

// Omitted and explicitly-null are different answers, so this does not use `??`: compaction passes an
// explicit null when the segment it summarized belongs to a conversation whose mirrored row is gone
// (an owed backlog, a conversation deleted since), and coalescing that back to the config's own
// conversation would charge the generation to an unrelated attendance.
function resolveUsageConversation(
  cfg: AgentConfig,
  args: CallbacksArgs,
): bigint | null {
  return args.conversationId !== undefined
    ? args.conversationId
    : cfg.conversationDbId;
}

export function buildCallbacks(
  cfg: AgentConfig,
  args: CallbacksArgs,
): BaseCallbackHandler[] {
  const usage = new UsageCapture({
    tenantId: args.tenantId,
    agentId: cfg.agentId,
    conversationId: resolveUsageConversation(cfg, args),
    inboxId: cfg.inboxDbId,
    threadId: args.threadId,
    turnId: args.turnId ?? null,
    provider: (args.billedModel ?? cfg.mc).provider,
    model: (args.billedModel ?? cfg.mc).model,
    node: args.node ?? "agent",
    source: args.source,
    anonymous: args.anonymous,
    persist: args.persistUsage,
    base: args.base,
  });
  const toolTrace = buildToolTraceMetadata(args.tools, cfg.langfuseCfg?.debug);
  const langfuse = buildLangfuseHandler(cfg.langfuseCfg, {
    tenantId: args.tenantId,
    threadId: args.threadId,
    conversationId: resolveUsageConversation(cfg, args),
    agentId: cfg.agentId,
    userId: cfg.langfuseCfg?.tenantSlug,
    turnId: args.turnId,
    source: args.source,
    availableTools: toolTrace.availableTools,
    availableToolSchemas: toolTrace.availableToolSchemas,
    sensitiveTools: toolTrace.sensitiveTools,
    updateRoot: args.updateRoot,
    ...(args.redactAll ? { redactAll: true } : {}),
  });
  return langfuse ? [usage, langfuse] : [usage];
}

// What a follow-up turn (either ladder) generates on: `undefined` while `settings.followUpModel` is
// unset (the agent's own model, as before), the resolved model when it is set and can run, and null
// when it is set and cannot (an unknown provider, no key where one is needed, its own key unresolved,
// an unusable endpoint). Null holds the step: running it on the agent's model would send the agent's
// key, or the conversation, where the operator moved the follow-ups away from.
// Only the GENERATION moves. The secondary calls inside the turn (the choice judge, the guardrails
// judge) keep their own models, and the agent's `modelFallback` still backs the turn, since the
// operator chose it as the safety net for the agent's answers.
export function followUpTurnModel(
  cfg: AgentConfig,
): ResolvedModelConfig | null | undefined {
  const o = cfg.followUpModelOverride ?? {};
  if (!followUpModelOverridden(o)) return undefined;
  const r = resolveModelOverride(
    o,
    {
      provider: cfg.mc.provider,
      model: cfg.mc.model,
      baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL,
    },
    // The same endpoint check config health makes, so a base URL it reports holds the step here.
    {
      ownCredentialBaseURL: cfg.followUpModelCredentialBaseUrl,
      isUsableBaseURL: isValidHttpUrl,
    },
  );
  if (!r.runnable) {
    logger.warn(
      { agentId: String(cfg.agentId), reason: r.reason },
      "follow-up: the follow-up turns' own model cannot run, so the step is held",
    );
    return null;
  }
  if (r.credential === "own" && !cfg.followUpModelApiKey) {
    logger.warn(
      { agentId: String(cfg.agentId) },
      "follow-up: the follow-up turns' own credential did not resolve, so the step is held",
    );
    return null;
  }
  // Built from the resolution alone, never spread from the agent's config, like the sibling overrides.
  // The temperature carries as the fallback's does: this answers the customer in the agent's place,
  // in the register the operator tuned. The reasoning effort carries only to the same model, since
  // the efforts a model accepts are its own and an explicit one skips the effort-floor recovery.
  return {
    provider: r.provider as ModelConfig["provider"],
    model: r.model,
    apiKey:
      r.credential === "own"
        ? cfg.followUpModelApiKey
        : r.credential === "agent"
          ? cfg.apiKey
          : "",
    baseURL: r.baseURL ?? undefined,
    temperature: cfg.mc.temperature,
    ...(r.provider === cfg.mc.provider &&
    r.model === cfg.mc.model &&
    cfg.mc.reasoningEffort
      ? { reasoningEffort: cfg.mc.reasoningEffort }
      : {}),
  };
}

// The `customer_choice` judge runs on the agent's OWN model and key, so the condition needs no
// configuration of its own, and is billed under its own ledger node inside the turn that called the
// tool. Pinned like the speech rewrite: temperature 0 and no reasoning effort, since the answer is a
// YES or a NO the customer is waiting on.
export function customerChoiceCheck(
  cfg: AgentConfig,
  ctx: ToolsetCtx,
  deps: ToolBuildDeps,
): ChoiceCheck {
  // The agent's model and key unless `settings.choiceCheck` names another, resolved like every
  // secondary call's override. Unlike the suggestion reviewer, an override that cannot run refuses the
  // call (null below): falling back to the agent's model would send its key where the operator moved
  // the check away from, and letting the call through would drop the guard.
  const mc = (): ResolvedModelConfig | null => {
    const o = cfg.choiceCheckOverride ?? {};
    if (!choiceCheckOverridden(o)) {
      return {
        provider: cfg.mc.provider,
        model: cfg.mc.model,
        apiKey: cfg.apiKey,
        baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL,
        temperature: 0,
      };
    }
    const r = resolveModelOverride(
      o,
      {
        provider: cfg.mc.provider,
        model: cfg.mc.model,
        baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL,
      },
      { ownCredentialBaseURL: cfg.choiceCheckCredentialBaseUrl },
    );
    if (!r.runnable) {
      logger.warn(
        { agentId: String(cfg.agentId), reason: r.reason },
        "customer choice: the judge's own model cannot run, so a guarded call is refused",
      );
      return null;
    }
    if (r.credential === "own" && !cfg.choiceCheckApiKey) {
      logger.warn(
        { agentId: String(cfg.agentId) },
        "customer choice: the judge's own credential did not resolve, so a guarded call is refused",
      );
      return null;
    }
    return {
      provider: r.provider as ModelConfig["provider"],
      model: r.model,
      apiKey:
        r.credential === "own"
          ? cfg.choiceCheckApiKey
          : r.credential === "agent"
            ? cfg.apiKey
            : "",
      baseURL: r.baseURL ?? undefined,
      temperature: 0,
    };
  };
  let resolvedMc: ResolvedModelConfig | null | undefined;
  const judgeMc = (): ResolvedModelConfig | null => {
    if (resolvedMc === undefined) resolvedMc = mc();
    return resolvedMc;
  };
  let built: BaseChatModel | null | undefined;
  return choiceCheck({
    // NOTE: the clock and zone the agent's own prompt rendered, so the playground's simulated hour
    // reaches the judge too and "tomorrow" means the same day to both.
    clock: () => ({
      now: cfg.promptOpts.now,
      timezone: cfg.promptOpts.timezone ?? cfg.timezone,
    }),
    transcript: ctx.choiceTranscript,
    priority: deps.modelPriority,
    reference: () => cfg.systemPrompt,
    signal: () => {
      const turn = [ctx.expiresOn, deps.signal].filter(
        (s): s is AbortSignal => s !== undefined,
      );
      return turn.length > 1 ? AbortSignal.any(turn) : turn[0];
    },
    model: () => {
      if (built !== undefined) return built;
      try {
        const resolved = judgeMc();
        // NOTE: no key is not a reason to refuse here: an `openai-compatible` endpoint may run keyless,
        // and the factory is what knows which configurations are runnable.
        built = resolved ? (deps.makeModel ?? createChatModel)(resolved) : null;
      } catch (err) {
        logger.warn(
          { err, agentId: String(cfg.agentId) },
          "customer choice: the agent's model is not runnable, so a guarded call is refused",
        );
        built = null;
      }
      return built;
    },
    callbacks: () =>
      deps.flow
        ? buildCallbacks(cfg, {
            tenantId: ctx.tenantId,
            threadId: ctx.threadId,
            base: ctx.base,
            persistUsage: deps.persistUsage,
            node: "choice_check",
            billedModel: judgeMc() ?? undefined,
            turnId: deps.flow.turnId,
            source: deps.flow.source,
            anonymous: deps.flow.anonymous,
            updateRoot: false,
          })
        : [],
  });
}

export interface SpeechNormalizerArgs {
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  // The turn's identity for the usage row and the trace. What makes this call READ as a secondary
  // call (the node label, the model label, updateRoot) is fixed below, not by the caller: every
  // transport that synthesizes audio has to record it the same way.
  callbacks?: Omit<CallbacksArgs, "node" | "model" | "updateRoot" | "tools">;
  // Its own `normalize` stage on the turn trail, NOT an event on the `tts` line: the provider/model
  // columns of a tts row mean the voice engine, and folding a second timing into that row would make
  // "how long does synthesis take" unanswerable.
  flow?: FlowContext;
}

// The reply's own rewrite-for-speech pass, as a separate model call. The agent writes the answer; this
// rewrites a COPY of it for the ear, so the agent's prompt never carries a delivery concern and the
// customer's transcript keeps the original wording. Returns undefined when the agent opted out, which
// is what tells synthesizeReply to send the raw text.
export function buildSpeechNormalizer(
  cfg: AgentConfig,
  args: SpeechNormalizerArgs = {},
): ((text: string) => Promise<string>) | undefined {
  if (!cfg.ttsConfig.normalize) return undefined;
  const resolved = resolveNormalizeModel(
    cfg.ttsConfig,
    {
      provider: cfg.mc.provider,
      model: cfg.mc.model,
      baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL,
    },
    { ownCredentialBaseURL: cfg.ttsNormalizeCredentialBaseUrl },
  );
  const own = resolved.credential === "own";
  // Skipping the rewrite must never cost the customer the AUDIO: the caller wraps the whole TTS
  // branch in one try/catch, so anything that throws out of here degrades the reply to text. Every
  // way this builder can fail therefore returns undefined with a visible line instead.
  const skip = (reason: string): undefined => {
    if (args.flow) {
      emitFlowEvent(args.flow, {
        stage: "normalize",
        level: "warn",
        status: "skipped",
        provider: resolved.provider,
        model: resolved.model,
        detail: { reason },
      });
    }
    return undefined;
  };
  // NOTE: Every configuration the resolver refuses: an unsupported provider name, a switched provider with
  // no key of its own (running it on the AGENT's key would transmit one vendor's secret to another),
  // and an openai-compatible endpoint that is missing. REST and MCP write the settings bag directly,
  // so the editor's warning is not the guard here.
  if (!resolved.runnable) return skip(resolved.reason ?? "not_runnable");
  // NOTE: Its own credential was configured and did not resolve. Falling back to the AGENT's key would be a
  // silent substitution on a provider that may not even accept it.
  if (own && !cfg.ttsNormalizeApiKey) return skip("credential_not_found");
  const makeModel = args.makeModel ?? createChatModel;
  // Built from the resolution alone, never spread from the agent's config: everything the rewrite
  // is allowed to inherit came back through the resolver by name, and a spread would carry whatever
  // else the agent's config holds (today its credentialRef, tomorrow any field the schema grows)
  // across a provider switch, which is the one thing this whole resolution exists to refuse. The
  // guardrails model is built the same way.
  const mc: ResolvedModelConfig = {
    provider: resolved.provider as ModelConfig["provider"],
    model: resolved.model,
    // NOTE: WHOSE key travels, decided by the resolver rather than here: the agent's is reachable only
    // while the provider is unchanged, and `none` is an openai-compatible endpoint that authenticates
    // by its URL, where sending the agent's key would be the leak this whole rule exists to prevent.
    apiKey:
      resolved.credential === "own"
        ? cfg.ttsNormalizeApiKey
        : resolved.credential === "agent"
          ? cfg.apiKey
          : "",
    baseURL: resolved.baseURL ?? undefined,
    // NOTE: Pinned, and the agent's reasoningEffort deliberately NOT carried: this pass rewrites an answer
    // that already exists, and the effort the operator chose is about how the agent THINKS.
    // Reasoning here would only add latency to an audio reply the customer is waiting on.
    temperature: 0,
  };
  // createChatModel REJECTS some configurations synchronously (openai-compatible with no effective
  // base URL throws a 400), and this normalizer config is separately editable, so that throw is
  // reachable without the agent's own model being broken. Uncaught it would cost the audio reply.
  let model: BaseChatModel;
  try {
    model = makeModel(mc);
  } catch (err) {
    logger.warn(
      { err, agentId: String(cfg.agentId) },
      "tts normalize: model config is not runnable, skipping the speech rewrite",
    );
    return skip("model_not_runnable");
  }
  const callbacks = args.callbacks
    ? buildCallbacks(cfg, {
        ...args.callbacks,
        node: "tts_normalize",
        billedModel: mc,
        // NOTE: The turn's trace already exists under this turnId; this call is a generation INSIDE it.
        updateRoot: false,
      })
    : undefined;
  return (text) =>
    withFlowStage(
      args.flow,
      "normalize",
      {
        provider: mc.provider,
        model: mc.model,
        detail: { inChars: text.length },
        // NOTE: counts only. The rewritten text IS the customer's message, so no excerpt, prefix or
        // hash of it may reach a row an operator exports.
        detailOf: (out: string) => ({
          outChars: out.length,
          rewritten: out !== text,
        }),
        // NOTE: Best-effort: synthesizeReply catches and synthesizes the raw text, so this is an advisory.
        errorLevel: "warn",
      },
      () => llmNormalizeForSpeech(model, text, callbacks),
    );
}

export interface GraphBuildDeps {
  // The model the turn generates on in place of the agent's (a follow-up turn's own model, see
  // `followUpTurnModel`). Absent: the agent's model.
  primaryModel?: ResolvedModelConfig;
  makeModel?: (cfg: ResolvedModelConfig) => BaseChatModel;
  checkpointer?: BaseCheckpointSaver;
  // Fired when the hard tool-call limit forces a no-tools answer (runtime emits a flow warn).
  onToolLimit?: (info: { maxToolCalls: number; toolCalls: number }) => void;
  onModelRetry?: (info: ModelRetryInfo) => void;
  // A model call that waited past the capacity threshold for a permit.
  onModelPermitWait?: (info: PermitWaitInfo) => void;
  // See BuildAgentGraphParams.modelPriority.
  modelPriority?: PermitClass;
  // The scheduler job's signal; see BuildAgentGraphParams.signal.
  signal?: AbortSignal;
  // Fired when the configured second provider took the turn, so the runtime can put it on the trail.
  // A fallback that answers is a SUCCESSFUL turn, so nothing else on the turn would say it happened
  // — and a cost break-down that cannot see it reads the fallback's spend as the primary's.
  onModelFallback?: (info: {
    provider: string;
    model: string;
    reason: string;
    failure: string;
  }) => void;
  // Fired when the fallback ALSO failed, which is the turn's real ending. Its own line, because the
  // `generate` stage is labelled with the primary by construction.
  onModelFallbackFailed?: (info: FallbackFailedInfo) => void;
  // The caller's own "is this run still wanted", carried down to the graph's TOOL BOUNDARY, which is
  // the one seam inside the invoke. The reactive turn and the nudge both pass one; the playground
  // passes none and the tool node then runs unfenced. No `strict`: the graph states why.
  stillWanted?: () => Promise<boolean>;
  // Fired when a fallback was configured and could not be built, the state that looks exactly like
  // having none; separate from `onModelFallback`, which says the net caught the turn. WHICH fallback
  // is carried and NOT optional: the line is written by handlers whose only other labels are the
  // PRIMARY's, so a bare `reason` would be published under the model that is working. Only reached
  // after `hasModelFallback` said yes, so the configured labels always exist.
  onModelFallbackUnavailable?: (info: ModelLabels & { reason: string }) => void;
  // Fired when a turn dropped history to fit maxHistoryTokens (runtime records it in the trail).
  onHistoryTrim?: (info: {
    kept: number;
    dropped: number;
    tokens: number;
  }) => void;
  // See BuildAgentGraphParams.onHistoryRead.
  onHistoryRead?: (history: readonly BaseMessage[]) => void;
  // See BuildAgentGraphParams.onThreadRead.
  onThreadRead?: (thread: readonly BaseMessage[]) => void;
  // See BuildAgentGraphParams.clientToolNames.
  clientToolNames?: ReadonlySet<string>;
  // Fired when a round took tool calls no result ever answered out of the thread. See
  // BuildAgentGraphParams.onDanglingToolCalls.
  onDanglingToolCalls?: (info: { calls: number }) => void;
  // See BuildAgentGraphParams.onUnansweredInputs.
  onUnansweredInputs?: (info: {
    directives: number;
    duplicates: number;
  }) => void;
  // See BuildAgentGraphParams.onContradictedHandoff.
  onContradictedHandoff?: (info: { calls: number }) => void;
  // Forwarded to the graph: this caller's turn has no reply channel, so the tool budget's wrap-up
  // must not tell the model to answer a customer. The observation tick passes it.
  noReplyChannel?: boolean;
  // See BuildAgentGraphParams.noEffectCount.
  noEffectCount?: () => number;
  // See BuildAgentGraphParams.answerSent.
  answerSent?: () => boolean;
  // The spoken-reply notice, asked every round. See BuildAgentGraphParams.spokenNotice.
  spokenNotice?: () => string | null;
  // See BuildAgentGraphParams.standingNotices.
  standingNotices?: string[];
  // The retry of an unexplained silence. See BuildAgentGraphParams.retrySilence. Only
  // the reactive turn passes it; the agent's own switch is read by the caller, which also knows what
  // the turn already delivered.
  retrySilence?: () => boolean;
  onSilenceRetry?: (info: SilenceRetryInfo) => void;
  // See BuildAgentGraphParams.onJsonHeldBack.
  onJsonHeldBack?: (text: string) => void;
  // See BuildAgentGraphParams.reviewReply. The reactive turn and the playground pass it.
  reviewReply?: (
    turn: BaseMessage[],
    reply: string,
  ) => Promise<TurnReviewFeedback | null>;
  revisionPlan?: () => RevisionPlan | null;
  onReplyRevised?: (text: string) => void;
  // See BuildAgentGraphParams.onUnwrittenReplacements.
  onUnwrittenReplacements?: (drafts: UnwrittenReplacement[]) => void;
  recoversReply?: () => boolean;
  // See BuildAgentGraphParams.reviewCall / reviewTurnReply. The reactive turn and the playground pass them.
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
}

// The second provider, built or deliberately absent. Every undefined leaves the install behaving as
// one with no fallback configured, so the fallback can only ever ADD an attempt. The three cases:
//   * nothing named: the ordinary state, and the only one with no line (the operator did not ask);
//   * named but unrunnable: `resolveModelOverride` refused the destination (unknown provider, a key
//     that belongs to another vendor, an endpoint that would be dropped);
//   * named with a credential that did not resolve: the ref is stale or was deleted.
export function buildFallbackModel(
  cfg: AgentConfig,
  makeModel: (mc: ResolvedModelConfig) => BaseChatModel,
  deps: GraphBuildDeps,
): FallbackModel | undefined {
  if (!hasModelFallback(cfg.modelFallback)) return undefined;
  const unavailable = (reason: string): undefined => {
    logger.warn(
      "agent %s: a model fallback is configured but cannot run (%s), so the provider has nothing behind it",
      String(cfg.agentId),
      reason,
    );
    deps.onModelFallbackUnavailable?.({
      provider: cfg.modelFallback.provider ?? "",
      model: cfg.modelFallback.model ?? "",
      reason,
    });
    return undefined;
  };
  const resolved = resolveFallbackModel(
    cfg.modelFallback,
    {
      provider: cfg.mc.provider,
      model: cfg.mc.model,
      baseURL: cfg.credentialBaseUrl ?? cfg.mc.baseURL,
    },
    { ownCredentialBaseURL: cfg.modelFallbackCredentialBaseUrl },
  );
  if (!resolved.runnable) return unavailable(resolved.reason ?? "not_runnable");
  const own = resolved.credential === "own";
  if (own && !cfg.modelFallbackApiKey)
    return unavailable("credential_not_found");
  // Built from the resolution alone, never spread from the agent's config: a spread would carry the
  // agent's credentialRef (and every field the schema grows later) across a provider switch, which
  // is the one thing the resolution exists to refuse. The two sibling overrides are built the same
  // way.
  const mc: ResolvedModelConfig = {
    provider: resolved.provider as ModelConfig["provider"],
    model: resolved.model,
    apiKey:
      resolved.credential === "own"
        ? cfg.modelFallbackApiKey
        : resolved.credential === "agent"
          ? cfg.apiKey
          : "",
    baseURL: resolved.baseURL ?? undefined,
    // NOTE: The agent's temperature and reasoningEffort DO carry, unlike the two sibling overrides: those
    // rewrite or summarise something that already exists, while this answers the customer in the
    // agent's place. A fallback that answers in a different register than the primary is a worse
    // fallback, and the operator tuned those values for the answer, not for the vendor.
    temperature: cfg.mc.temperature,
    ...(resolved.provider === cfg.mc.provider && cfg.mc.reasoningEffort
      ? { reasoningEffort: cfg.mc.reasoningEffort }
      : {}),
    maxRetries: PRIMARY_MAX_RETRIES,
    timeoutMs: fallbackDeadlineMs(cfg.modelFallback),
  };
  // NOTE: `createChatModel` REFUSES some configurations synchronously (openai-compatible with no effective
  // base URL throws a 400). Uncaught here that would cost the turn the fallback exists to save, and
  // it would cost it on EVERY turn, not just the ones the primary failed.
  try {
    return {
      model: makeModel(mc),
      provider: mc.provider,
      modelId: mc.model,
      deadlineMs: fallbackDeadlineMs(cfg.modelFallback),
      primaryOnVendorHost: dialsVendorHost(
        cfg.mc.provider,
        cfg.credentialBaseUrl ?? cfg.mc.baseURL,
      ),
    };
  } catch (err) {
    logger.warn(
      { err, agentId: String(cfg.agentId) },
      "model fallback config is not runnable",
    );
    deps.onModelFallbackUnavailable?.({
      provider: mc.provider,
      model: mc.model,
      reason: "model_not_runnable",
    });
    return undefined;
  }
}

export async function buildModelAndGraph(
  cfg: AgentConfig,
  tools: StructuredToolInterface[],
  deps: GraphBuildDeps = {},
) {
  const makeModel = deps.makeModel ?? createChatModel;
  const effectiveBaseUrl = cfg.credentialBaseUrl ?? cfg.mc.baseURL;
  const fallback = buildFallbackModel(cfg, makeModel, deps);
  // Two bounds, and exactly one of them applies. With a fallback behind it, the primary gets
  // one attempt under the fallback's ceiling (`fallbackDeadlineMs`, 45 s by default). With none, it keeps LangChain's
  // six retries, and the whole call, retries included, runs under `config.agent.modelCallTimeoutMs`:
  // a per-attempt ceiling alone does not bound it, because the SDK retries a timeout and the Google
  // adapter drops it.
  // NOTE: a follow-up turn may generate on a model of its own (`followUpTurnModel`); the fallback
  // above is still the agent's, built from the agent's config.
  const primary: ResolvedModelConfig = deps.primaryModel ?? {
    ...cfg.mc,
    apiKey: cfg.apiKey,
    baseURL: effectiveBaseUrl,
  };
  const model = makeModel({
    ...primary,
    ...(fallback
      ? {
          maxRetries: PRIMARY_MAX_RETRIES,
          timeoutMs: fallbackDeadlineMs(cfg.modelFallback),
        }
      : {}),
  });
  const checkpointer = deps.checkpointer ?? (await getCheckpointer());
  // Append the MCP server-context block (each connected server's scope + native `instructions` + its
  // namespaced tool names) so the agent understands what an `mcp__<server>__<tool>` call operates on.
  // Built from the assembled toolset metadata here so turn / nudge / playground all get it uniformly.
  const mcpContext = buildMcpContextSection(tools);
  // An Anthropic model is told where its reply has to be written (./anthropic-progress-notes). Last,
  // and the same on every turn, so the cached prefix and the thinking bound to it hold.
  const systemPrompt = [
    cfg.systemPrompt,
    mcpContext,
    primary.provider === "anthropic" ? LAST_MESSAGE_RULE : null,
  ]
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
  return buildAgentGraph({
    agentId: String(cfg.agentId),
    inboxAgentId: String(cfg.inboxAgentId ?? cfg.agentId),
    model,
    systemPrompt,
    checkpointer,
    tools,
    maxToolCalls: cfg.maxToolCalls,
    primary: { provider: primary.provider, model: primary.model },
    fallback,
    onToolLimit: deps.onToolLimit,
    onModelRetry: deps.onModelRetry,
    onModelPermitWait: deps.onModelPermitWait,
    modelPriority: deps.modelPriority,
    signal: deps.signal,
    onModelFallback: deps.onModelFallback,
    onModelFallbackFailed: deps.onModelFallbackFailed,
    maxHistoryTokens: cfg.maxHistoryTokens,
    historyDates: cfg.historyDates ? { timezone: cfg.timezone } : null,
    onHistoryTrim: deps.onHistoryTrim,
    onHistoryRead: deps.onHistoryRead,
    onThreadRead: deps.onThreadRead,
    onDanglingToolCalls: deps.onDanglingToolCalls,
    onUnansweredInputs: deps.onUnansweredInputs,
    onContradictedHandoff: deps.onContradictedHandoff,
    noReplyChannel: deps.noReplyChannel,
    noEffectCount: deps.noEffectCount,
    answerSent: deps.answerSent,
    spokenNotice: deps.spokenNotice,
    standingNotices: deps.standingNotices,
    stillWanted: deps.stillWanted,
    retrySilence: deps.retrySilence,
    onSilenceRetry: deps.onSilenceRetry,
    allowJsonReply: cfg.allowJsonReply,
    onJsonHeldBack: deps.onJsonHeldBack,
    reviewReply: deps.reviewReply,
    revisionPlan: deps.revisionPlan,
    onReplyRevised: deps.onReplyRevised,
    onUnwrittenReplacements: deps.onUnwrittenReplacements,
    recoversReply: deps.recoversReply,
    reviewCall: deps.reviewCall,
    reviewsCall: deps.reviewsCall,
    reviewTurnReply: deps.reviewTurnReply,
    turnReviewHalted: deps.turnReviewHalted,
    clientToolNames: deps.clientToolNames,
    primaryDeadlineMs: fallback
      ? fallbackDeadlineMs(cfg.modelFallback)
      : config.agent.modelCallTimeoutMs,
  });
}
