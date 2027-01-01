import {
  ArrowLeft,
  BookOpen,
  Clock,
  Copy,
  Download,
  ListChecks,
  Megaphone,
  MessageSquare,
  Phone,
  RadioTower,
  Settings2,
  Share2,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  CredentialForm,
  DataBoundary,
  FormField,
  Input,
  Modal,
  PageContainer,
  RangeHolds,
  Skeleton,
  StrongConfirmModal,
  type StrongConfirmPayload,
  type TabItem,
  Tabs,
  TestModeBadge,
  useModalController,
  useToast,
} from "@/client/components";
import { BusinessHoursForm } from "@/client/components/BusinessHoursForm";
import { MonitoringBadge } from "@/client/components/MonitoringBadge";
import type { DiscoveredMcpTool } from "@/client/components/mcp/DiscoveredMcpTools";
import { useBreadcrumbLabel } from "@/client/contexts/BreadcrumbContext";
import { useNavGuard } from "@/client/contexts/NavGuardContext";
import { useActiveTenantName } from "@/client/hooks/useActiveTenantName";
import type { FieldRefusal } from "@/client/hooks/useFieldRefusal";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { useTenantEvents } from "@/client/hooks/useTenantEvents";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import {
  type EditorControlsShown,
  type EditorTab,
  editorRefusalFields,
  editorTargetFor,
  followUpStepField,
  hasNoConsoleControl,
  sentFromPatch,
  snoozedFollowUpStepField,
  turnRulePatternField,
} from "@/client/lib/editorRefusal";
import {
  firstRefusalAt,
  readRefusal,
  settlesRefusal,
} from "@/client/lib/fieldRefusal";
import {
  agentStopPreview,
  type HeldNotice,
  type HeldPreview,
  heldOnSaveText,
  heldText,
  releasedText,
  releaseLabel,
  stillHeldText,
} from "@/client/lib/heldConversations";
import { importWarningMessage } from "@/client/lib/importWarningMessage";
import { serverNowDate } from "@/client/lib/serverClock";
import { afterTrapRelease } from "@/client/lib/unsavedGuard";
import { formatRelativeTime, slugify } from "@/client/lib/utils";
import {
  invalidateVault,
  useVaultBaseUrls,
  useVaultRefs,
} from "@/client/lib/vaultCache";
import { CodeToolEditModal } from "@/client/pages/resources/CodeToolEditModal";
import { IntegrationEditModal } from "@/client/pages/resources/IntegrationEditModal";
import { McpEditModal } from "@/client/pages/resources/McpEditModal";
import { ToolEditModal } from "@/client/pages/resources/ToolEditModal";
import { useKnowledgeManager } from "@/client/pages/resources/useKnowledgeManager";
import { readModelFallbackConfig } from "@/graph/fallback-settings";
import { modelOptionalFor } from "@/graph/model-defaults";
import {
  computeConfigIssues,
  issueHasAction,
  VOICE_AGENT_ISSUES,
} from "@/modules/agents/config-health";
import { configIssueMessage } from "@/modules/agents/config-health-message";
import { worstFirst } from "@/modules/agents/config-health-severity";
import { readLimitsConfig } from "@/modules/agents/limits";
import { type AgentMode, normalizeAgentMode } from "@/modules/agents/mode";
import { protectedResolveLabels } from "@/modules/agents/resolve-labels";
import { collectOversizedTextChanges } from "@/modules/agents/text-caps";
import {
  ALLOWED_LABELS_MAX,
  PROTECTED_LABELS_MAX,
  WRITABLE_ATTRIBUTES_MAX,
} from "@/modules/agents/tool-guidance";
import {
  type OutOfHoursChoice,
  readAvailabilityConfig,
} from "@/modules/availability/away";
import type { Schedule } from "@/modules/business-hours/hours";
import {
  CHANNEL_REDIRECT_DEFAULTS,
  type ChannelRedirectConfig,
  readChannelRedirectConfig,
} from "@/modules/channel-redirect/service";
import {
  type ContactFieldsConfig,
  readContactFieldsConfig,
} from "@/modules/chatwoot/contact-fields";
import { readConversationNotesConfig } from "@/modules/conversation-notes/settings";
import { dataTableQueryToolName } from "@/modules/data-tables/slug";
import {
  DECISION_ACTION_TOOLS,
  decisionsBlockFingerprint,
} from "@/modules/decisions/config";
import { isFullDetailWindowOpen } from "@/modules/flowlog/settings";
import {
  GUARDRAILS_DEFAULTS,
  type GuardrailsConfig,
  guardrailsHealthInput,
} from "@/modules/guardrails/settings";
import { readMemoryConfig } from "@/modules/memory/settings";
import type { MonitoringEngine } from "@/modules/observe/settings";
import {
  type ReadReceiptConfig,
  readReadReceiptConfig,
} from "@/modules/read-receipt/settings";
import { DEFAULT_EXTRACTION_PROMPT } from "@/modules/vision/prompt-default";
import { DEFAULT_CALL_VOICE } from "@/modules/voice-call/settings";
import {
  BehaviorTab,
  type ContactAuthState,
  type ConversationNotesState,
  type MemoryState,
  MONITORING_SECTIONS,
  type ModelFallbackState,
  type TakeoverState,
  TtsOptionPicker,
} from "./BehaviorTab";
import {
  type BehaviorBlock,
  type BehaviorState,
  behaviorSnapshot,
  editedBlocks,
} from "./behaviorSave";
import { type CallFloor, CallFloorContext } from "./CallFloor";
import {
  type ChannelRedirectFormState,
  ChannelRedirectTab,
} from "./ChannelRedirectTab";
import { ChannelsTab } from "./ChannelsTab";
import {
  type ConversationPriorityState,
  readConversationPriorityState,
  serializeAllowedPriorities,
} from "./ConversationPriorityFields";
import {
  type CrossInboxCaseState,
  invalidCaseAttributeKey,
  readCrossInboxCaseState,
  serializeCrossInboxCase,
} from "./CrossInboxCaseFields";
import {
  callsByTab,
  callsFormErrors,
  callsSettingsFrom,
  liveness,
  playgroundHasKey,
  readCallsFormState,
} from "./callsFormState";
import { fromChannelRedirectForm } from "./channelRedirectSave";
import {
  type ChoiceCheckState,
  choiceCheckToForm,
  choiceCheckToStored,
} from "./choiceCheckFormState";
import {
  contactAuthGateEmpty,
  contactAuthRuleToSave,
  EMPTY_CONTACT_AUTH_RULE_FORM,
  readContactAuthEndpointEnabled,
  readContactAuthRuleForm,
} from "./contactAuthRuleForm";
import { ClassifierFields, DecisionsFields } from "./DecisionsFields";
import {
  customToolsOf,
  type DecisionsRefusalHeld,
  decisionsFormIssues,
  decisionsRefusalFrom,
  decisionsRefusalStanding,
  grantsAfterAllow,
  nativeToolsGranted,
  withNativeToolGranted,
} from "./decisionsFormState";
import { DecisionsSetupMissing, EngineCards } from "./EngineChoice";
import { ExportAgentModal } from "./ExportAgentModal";
import {
  nativeToolAnchor,
  VOICE_AGENT_TABS,
  watcherFieldUsed,
  watcherIssueUsed,
  watcherSectionUsed,
  watcherTabKeys,
} from "./editorTabs";
import { followUpToForm, followUpToStored } from "./followUpFormState";
import {
  followUpModelToForm,
  followUpModelToStored,
} from "./followUpModelFormState";
import { GeneralTab } from "./GeneralTab";
import { GuardrailsTab } from "./GuardrailsTab";
import {
  guardrailsChatModelShown,
  type LastWholeTurnRules,
  noTurnRuleRefusals,
  playgroundGuardrailsUsable,
  readGuardrailsFormState,
  storedWholeTurnRules,
  type TurnRuleRefusals,
} from "./guardrailsFormState";
import { handoffDestinationsState, serializeHandoff } from "./handoffFormState";
import { grantsToSave } from "./hiddenGrants";
import { KnowledgeTab } from "./KnowledgeTab";
import {
  type SuggestionReviewState,
  suggestionReviewToForm,
  suggestionReviewToStored,
} from "./knowledgeFormState";
import { limitsToForm, limitsToStored } from "./limitsFormState";
import { memoryToForm, memoryToStored } from "./memoryFormState";
import {
  modelFallbackToForm,
  modelFallbackToStored,
} from "./modelFallbackFormState";
import {
  type OtherInboxesState,
  otherInboxesPatch,
  readOtherInboxesState,
} from "./OtherInboxesFields";
import {
  observabilityToForm,
  observabilityToStored,
} from "./observabilityFormState";
import {
  decisionsBaseline,
  decisionsBlockToStore,
  decisionsBodyOf,
  decisionsHeadOf,
  editDecisions,
  monitoringPatch,
  type ObservationState,
  observationToForm,
  timingMissing,
  timingOf,
  withDecisionsOf,
  withDraftEngine,
  withEngine,
  withSavedDecisions,
  withStoredOf,
} from "./observationFormState";
import { PlaygroundFab } from "./PlaygroundFab";
import { PlaygroundTab } from "./PlaygroundTab";
import { ProactiveMessagesTab } from "./ProactiveMessagesTab";
import { playgroundModelMissing } from "./playgroundReadiness";
import { promptCacheToStored } from "./promptCacheFormState";
import {
  type ResolveConversationState,
  readResolveConversationState,
  serializeResolveConversation,
} from "./ResolveConversationFields";
import {
  readSendImageState,
  type SendImageState,
  serializeSendImage,
} from "./SendImageFields";
import {
  SERVICE_WINDOW_FORM_DEFAULTS,
  type ServiceWindowForm,
  serviceWindowToForm,
  serviceWindowToStored,
} from "./ServiceWindowTemplates";
import {
  StaleNoticeCard,
  StaleNoticeContext,
  staleNoticeOf,
} from "./StaleNotice";
import {
  focusableIn,
  revealFirstProblem,
  setupSaveBlocked,
} from "./saveAttempt";
import {
  type SignatureSeed,
  signatureToForm,
  signatureToStored,
} from "./signatureFormState";
import {
  snoozedFollowUpBlocksSave,
  snoozedFollowUpStoredIndices,
  snoozedFollowUpToForm,
  snoozedFollowUpToStored,
} from "./snoozedFollowUpFormState";
import {
  type EditorBar,
  EditorBarContext,
  PlaygroundIsCallContext,
  TabActionBar,
} from "./TabActionBar";
import {
  parseToolPreconditionRows,
  serializeToolPreconditions,
} from "./ToolPreconditionsEditor";
import { ToolsTab } from "./ToolsTab";
import {
  guidanceDraftHidden,
  guidanceToSave,
  kanbanBlockOf,
  type ToolGuidance,
} from "./toolGuidance";
import { readTtsFormState, ttsSettingsFrom } from "./ttsFormState";
import type {
  GrantState,
  HandoffUiState,
  Hours,
  ToolCatalog,
  ToolPreconditionRow,
  ToolSelectionView,
  VaultEntry,
} from "./types";
import { usePlaygroundChat } from "./usePlaygroundChat";
import {
  CallSettings,
  useVoiceCallWarning,
  VoiceCard,
  type VoiceStatus,
} from "./VoiceAgentSettings";
import { VoiceChannelsTab } from "./VoiceChannelsTab";
import { VoicePlayground } from "./VoicePlayground";
import { visionToForm, visionToStored } from "./visionFormState";
import { voiceToolCatalog } from "./voiceToolCatalog";
import {
  EMPTY_WRITABLE_ATTRIBUTES,
  readWritableAttributesState,
  serializeWritableAttributes,
  type WritableAttributesState,
} from "./WritableAttributesFields";

// The Schedule a saved businessHoursId points at, built field by field rather than passed through:
// rows can come back without windows/exceptions (the sibling picker guards them the same way), and
// the question asked of it — can this schedule ever close — must not turn on that.
function scheduleOf(
  hours: Hours[],
  businessHoursId: string | null | undefined,
): Schedule | null {
  if (!businessHoursId) return null;
  const h = hours.find((x) => String(x.id) === String(businessHoursId));
  return h
    ? {
        windows: (h.windows ?? []) as Schedule["windows"],
        exceptions: (h.exceptions ?? []) as Schedule["exceptions"],
        timezone: h.timezone,
      }
    : null;
}

type AgentResp = Awaited<
  ReturnType<ReturnType<typeof api.api.v1.agents>["get"]>
>;
type Agent = NonNullable<AgentResp["data"]>["agent"];
// Derived, never hand-declared (docs/eden-treaty.md): a mirrored interface drifts the moment the
// controller adds a field, and a missing `lastError` (the part that names the vendor's refusal)
// leaves the warning it feeds with generic advice about a cause the server already identified.
type GoogleHealthResp = NonNullable<
  Awaited<
    ReturnType<ReturnType<typeof api.api.v1.agents>["google-health"]["get"]>
  >["data"]
>;
type GuardrailHealthResp = NonNullable<
  Awaited<
    ReturnType<
      ReturnType<typeof api.api.v1.agents>["guardrails"]["health"]["get"]
    >
  >["data"]
>;
type TabKey =
  | "general"
  | "channels"
  | "call"
  | "decisions"
  | "tools"
  | "knowledge"
  | "behavior"
  | "guardrails"
  | "channelRedirect"
  | "proactive"
  | "playground";

// Ordered tab keys; also the source of truth for validating the URL `:tab` segment. Unknown segments
// (including stale /model and /experiments links) are normalized to /general by the effect below.
// The tabs that hold a section of their own to save, in the order a save of the whole agent writes
// them (agents#1520).
const SAVE_SECTIONS = [
  "general",
  "decisions",
  "behavior",
  "channelRedirect",
  "guardrails",
  "tools",
  "knowledge",
] as const satisfies readonly TabKey[];

// The parts one Save writes, General's carrying the decision setup and a voice agent's call settings.
const WRITE_UNITS = [
  "general",
  "behavior",
  "channelRedirect",
  "guardrails",
  "tools",
  "knowledge",
] as const;
type WriteUnit = (typeof WRITE_UNITS)[number];

const TAB_KEYS: TabKey[] = [
  "general",
  "channels",
  "call",
  "decisions",
  "tools",
  "knowledge",
  "behavior",
  "guardrails",
  "channelRedirect",
  "proactive",
  "playground",
];

// Whether a configuration warning has a CONTROL BEHIND IT in a watcher's editor, asked of the
// issue's own deep-link target rather than of a list of keys: a key list answers only for the keys
// somebody remembered (`textCap`, say, targets whichever section holds the oversized field, Vision
// included). A warning pointing at a control not on screen is what the warnings exist to prevent.
function watcherCanActOn(
  issue: {
    key: string;
    tab?: string;
    sectionId?: string;
    field?: string;
  },
  engine: MonitoringEngine,
): boolean {
  // NOTE: RAG issues are kept for the language model: it runs the ordinary graph, so a knowledge
  // base it was granted is one it searches. The decisions engine searches none, so they go. An
  // issue with no target points nowhere for any agent, so it is kept rather than singled out.
  if (!watcherIssueUsed(engine, issue.key)) return false;
  // A field this engine does not draw (tool guidance on the decisions engine) has no control here.
  if (!watcherFieldUsed(engine, issue.field)) return false;
  if (issue.tab === undefined) return true;
  return watcherSectionReachable(issue.tab, issue.sectionId, engine);
}

// Whether a deep-link target is somewhere a watcher's editor actually shows. Shared with the import
// warnings' Review button, which deep-links by the same tab+section pair: a target on a hidden tab is
// redirected straight back to General, and one on a hidden Behavior section scrolls to something CSS
// keeps invisible, an action that appears to work and exposes no setting.
function watcherSectionReachable(
  tab: string,
  sectionId: string | undefined,
  engine: MonitoringEngine,
): boolean {
  if (!watcherTabKeys(engine).has(tab)) return false;
  // NOTE: Each engine replaces some cards (General's Model or Classifier, Behavior's memory and
  // fallback), and Behavior is drawn with only some of its sections.
  if (!watcherSectionUsed(engine, sectionId)) return false;
  return (
    tab !== "behavior" ||
    sectionId === undefined ||
    MONITORING_SECTIONS.has(sectionId)
  );
}

// The structured import warnings from POST /agents/import (derived from the Eden client, never
// hand-declared — see docs/eden-treaty). Each carries a `code` the editor localizes + an optional
// deep-link `target`.
type ImportWarning = NonNullable<
  Awaited<ReturnType<typeof api.api.v1.agents.import.post>>["data"]
>["warnings"][number];

// Map the (readonly) server grant view into the mutable working set. Used both
// on load and after a PUT, so the local set always mirrors the backend-
// normalized result (no silent drift if normalization ever diverges).
function mapGrants(grants: ToolSelectionView["grants"]): GrantState[] {
  return grants.map((g) => ({
    source: g.source,
    toolDefinitionId: g.toolDefinitionId,
    mcpServerConnectionId: g.mcpServerConnectionId,
    integrationInstanceId: g.integrationInstanceId,
    documentTemplateId: g.documentTemplateId,
    codeToolDefinitionId: g.codeToolDefinitionId,
    dataTableId: g.dataTableId,
    knowledgeBaseIds: [...g.knowledgeBaseIds],
    enabledTools: [...g.enabledTools],
  }));
}

// Canonical, order-independent serialization of a grant subset for the dirty
// check. enabledTools/knowledgeBaseIds come from a Set via [...set], so toggling
// a tool off then on reorders them and a naive JSON.stringify would report a
// false "unsaved changes". Sort the inner arrays and the grant list by a stable
// composite key so logically-identical selections always serialize the same.
function canonicalGrants(grants: GrantState[]): string {
  const norm = grants
    .map((g) => ({
      source: g.source,
      toolDefinitionId: g.toolDefinitionId ?? null,
      mcpServerConnectionId: g.mcpServerConnectionId ?? null,
      integrationInstanceId: g.integrationInstanceId ?? null,
      documentTemplateId: g.documentTemplateId ?? null,
      codeToolDefinitionId: g.codeToolDefinitionId ?? null,
      dataTableId: g.dataTableId ?? null,
      knowledgeBaseIds: [...(g.knowledgeBaseIds ?? [])].sort(),
      enabledTools: [...(g.enabledTools ?? [])].sort(),
    }))
    .sort((a, b) =>
      `${a.source}:${a.toolDefinitionId}:${a.mcpServerConnectionId}:${a.integrationInstanceId}:${a.documentTemplateId}:${a.codeToolDefinitionId}:${a.dataTableId}`.localeCompare(
        `${b.source}:${b.toolDefinitionId}:${b.mcpServerConnectionId}:${b.integrationInstanceId}:${b.documentTemplateId}:${b.codeToolDefinitionId}:${b.dataTableId}`,
      ),
    );
  return JSON.stringify(norm);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function num(v: unknown): string {
  return typeof v === "number" ? String(v) : "";
}
// Pure per-section readers: map a synced Agent into the editor's working state.
// Shared by `applyAgent` (initial load / post-save) and the per-tab discard, so
// reverting a section reproduces exactly what the last sync produced.
function readModelState(a: Agent) {
  const mc = a.modelConfig as Record<string, unknown>;
  return {
    provider: str(mc.provider),
    model: str(mc.model),
    credentialRef: str(mc.credentialRef),
    baseURL: str(mc.baseURL),
    temperature: num(mc.temperature),
    reasoningEffort: str(mc.reasoningEffort),
    promptCache: str(mc.promptCache),
    promptCacheTtl: str(mc.promptCacheTtl),
    promptCacheConversationTtl: str(mc.promptCacheConversationTtl),
  };
}

// The guidance half of the tool config read from a synced agent (./toolGuidance).
function guidanceOf(b: ReturnType<typeof readBehaviorState>): ToolGuidance {
  return {
    handoffInstructions: b.handoff.instructions,
    kanbanInstructions: b.kanbanInstructions,
    kanbanRequireBasis: b.kanbanRequireBasis,
    customAttributeInstructions: b.customAttributeInstructions,
    labelInstructions: b.labelInstructions,
    updateKanbanTaskInstructions: b.updateKanbanTaskInstructions,
    transferWithSummary: b.transferWithSummary,
    resolveConversation: b.resolveConversation,
    crossInboxCase: b.crossInboxCase,
    sendImage: b.sendImage,
    conversationPriority: b.conversationPriority,
  };
}

function readBehaviorState(a: Agent) {
  const s = (a.settings ?? {}) as Record<string, unknown>;
  const d = (s.debounce ?? {}) as Record<string, unknown>;
  const st = (s.stt ?? {}) as Record<string, unknown>;
  const tt = (s.tts ?? {}) as Record<string, unknown>;
  const cl = (s.calls ?? {}) as Record<string, unknown>;
  const sp = (s.split ?? {}) as Record<string, unknown>;
  const sw = (s.serviceWindow ?? {}) as Record<string, unknown>;
  const ho = (s.handoff ?? {}) as Record<string, unknown>;
  const ka = (s.kanban ?? {}) as Record<string, unknown>;
  const tg = (s.toolGuidance ?? {}) as Record<string, unknown>;
  const ac = (s.attributeContext ?? {}) as Record<string, unknown>;
  const av = (s.availability ?? {}) as Record<string, unknown>;
  const savedAvailability = readAvailabilityConfig(s);
  const ca = (s.contactAuth ?? {}) as Record<string, unknown>;
  const caRule = readContactAuthRuleForm(ca.rule);

  // Attribute keys per scope: plain string lists (the runtime reader trims/dedups/caps them).
  const attrKeys = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  return {
    transferWithSummary: a.transferWithSummary,
    kanbanInstructions: str(ka.instructions),
    kanbanRequireBasis: ka.requireBasis === true,
    customAttributeInstructions: str(tg.set_custom_attribute),
    labelInstructions: str(tg.set_labels),
    // NOTE: Stored as an ARRAY and edited as one line, so the field reads like the rule it is ("these are
    // not yours to touch") instead of a list widget for two entries. Joined on the way in and split
    // on the way out; the reader trims and de-duplicates, so a trailing comma is harmless.
    protectedLabels: (Array.isArray(
      (s.setLabels as Record<string, unknown> | undefined)?.protected,
    )
      ? ((s.setLabels as Record<string, unknown>).protected as unknown[])
      : []
    )
      .filter((l): l is string => typeof l === "string")
      .join(", "),
    // NOTE: The labels set_labels may ADD, edited the same way as the guard above.
    allowedLabels: (Array.isArray(
      (s.setLabels as Record<string, unknown> | undefined)?.allowed,
    )
      ? ((s.setLabels as Record<string, unknown>).allowed as unknown[])
      : []
    )
      .filter((l): l is string => typeof l === "string")
      .join(", "),
    outsideAllowedLabels: ((s.setLabels as Record<string, unknown> | undefined)
      ?.outsideAllowed === "accept"
      ? "accept"
      : "refuse") as "refuse" | "accept",
    labelRemoval: ((s.setLabels as Record<string, unknown> | undefined)
      ?.removal === "allowed"
      ? "allowed"
      : "any") as "any" | "allowed",
    writableAttributes: readWritableAttributesState(s.setCustomAttribute),
    updateKanbanTaskInstructions: str(tg.update_kanban_task),
    toolPreconditions: parseToolPreconditionRows(s.toolPreconditions),
    choiceCheck: choiceCheckToForm(s),
    businessHoursId: a.businessHoursId ?? "",
    followUpHoursId: a.followUpHoursId ?? "",
    settings: s,
    awayEnabled: av.enabled === true,
    awayMessage: str(av.awayMessage),
    outOfHours: {
      action: savedAvailability.outOfHoursAction,
      unconfirmed: savedAvailability.outOfHoursUnconfirmed,
    },
    debounce: {
      enabled: typeof d.enabled === "boolean" ? d.enabled : true,
      windowSeconds: num(d.windowSeconds) || "15",
      maxMessagesPerBurst: num(d.maxMessagesPerBurst) || "20",
      maxWindowSeconds: num(d.maxWindowSeconds) || "60",
    },
    stt: {
      enabled: typeof st.enabled === "boolean" ? st.enabled : true,
      provider: str(st.provider) || "openai",
      model: str(st.model),
      language: str(st.language) || "pt",
      credentialRef: str(st.credentialRef),
      baseURL: str(st.baseURL),
    },
    contactAuth: {
      ...caRule,
      enabled: ca.enabled === true,
      // NOTE: Strict like the reader: beside conditions only `true` asks the endpoint after them.
      endpointEnabled: readContactAuthEndpointEnabled(
        caRule,
        ca.url,
        ca.askEndpointAfterRule,
      ),
      url: str(ca.url),
      credentialRef: str(ca.credentialRef),
      timeoutMs: num(ca.timeoutMs) || "5000",
      // NOTE: "0" is meaningful (notify on every refused message), and num(0) is the truthy
      // string "0", so the fallback only fills a genuinely absent value.
      noticeCooldownSeconds: num(ca.noticeCooldownSeconds) || "60",
      includeMessageText: ca.includeMessageText === true,
      denyMessage: str(ca.denyMessage),
      // NOTE: The reader is strict about the mode for the same reason it is strict about the
      // switch, so anything else reads back as the default.
      mode: ca.mode === "once" ? "once" : "perMessage",
      grantTtlSeconds: num(ca.grantTtlSeconds) || "86400",
      handoffEnabled:
        typeof ca.handoffEnabled === "boolean" ? ca.handoffEnabled : true,
      handoffTeamId: num(ca.handoffTeamId),
      handoffTeamInstanceId: num(ca.handoffTeamInstanceId),
      // NOTE: Only an explicit `false` turns the note off, as in the reader.
      operatorNoteEnabled: ca.operatorNoteEnabled !== false,
    },
    tts: readTtsFormState(tt),
    calls: readCallsFormState(cl),
    split: {
      enabled: typeof sp.enabled === "boolean" ? sp.enabled : true,
      maxChars: num(sp.maxChars) || "600",
      typingWpm: num(sp.typingWpm) || "250",
      maxDelayMs: num(sp.maxDelayMs) || "8000",
    },
    signature: signatureToForm(s),
    serviceWindow: serviceWindowToForm(sw),
    followUp: followUpToForm(s),
    snoozedFollowUp: snoozedFollowUpToForm(s),
    followUpModel: followUpModelToForm(s),
    handoff: {
      mode: str(ho.mode) || "route",
      target: num(ho.targetAgentId)
        ? `agent:${num(ho.targetAgentId)}`
        : num(ho.targetTeamId)
          ? `team:${num(ho.targetTeamId)}`
          : "",
      targetInstanceId:
        typeof ho.targetInstanceId === "number" ? ho.targetInstanceId : null,
      instructions: str(ho.instructions),
      ...handoffDestinationsState(ho),
    },
    vision: visionToForm(s),
    limits: limitsToForm(s),
    attributeContext: {
      conversation: attrKeys(ac.conversation),
      contact: attrKeys(ac.contact),
      task: attrKeys(ac.task),
    },
    contactFields: readContactFieldsConfig(s),
    sendImage: readSendImageState(s.sendImage),
    conversationPriority: readConversationPriorityState(s),
    resolveConversation: readResolveConversationState(s.resolveConversation),
    crossInboxCase: readCrossInboxCaseState(s.crossInboxCase),
    otherInboxes: readOtherInboxesState(s),
    // NOTE: ON unless the stored bag says otherwise, mirroring readTakeoverConfig. A bag written
    // before this block existed has no key and must read as on, or loading an old agent would show
    // the switch off while the runtime has it on.
    takeover: {
      onHumanReply:
        ((s.takeover ?? {}) as Record<string, unknown>).onHumanReply !== false,
    },
    // NOTE: Off unless the stored bag says otherwise, through readConversationNotesConfig.
    conversationNotes: readConversationNotesConfig(s),
    readReceipt: readReadReceiptConfig(s),
    // NOTE: through the SAME reader the runtime uses, not a hand-rolled check: a bag that came from
    // REST or an import can carry the string "true", which the runtime honors — reading it stricter
    // here would show the switch off while values were being logged, and would then persist that lie
    // on the next save.
    observability: observabilityToForm(s),
    // NOTE: Same reason as observability above — through the runtime's own reader, because this one
    // defaults to ON and a hand-rolled `=== true` would show the switch off on every agent whose bag
    // predates the feature, then persist that lie on the next save.
    memory: memoryToForm(s),
    modelFallback: modelFallbackToForm(s),
    // NOTE: Through the runtime's reader as well, and for the same reason as memory.
    observation: observationToForm(s),
  };
}

// Map a normalized ChannelRedirectConfig into the editor's form shape (numbers as strings, inbox refs
// as select values). Both inboxes (entry + widget) are picked manually from the tenant's synced inboxes.
function toChannelRedirectForm(
  cfg: ChannelRedirectConfig,
): ChannelRedirectFormState {
  return {
    enabled: cfg.enabled,
    entryInboxId: cfg.entryInboxId === null ? "" : String(cfg.entryInboxId),
    widgetInboxId: cfg.widgetInboxId,
    redirectMessage: cfg.redirectMessage,
    resendDelayValue: String(cfg.resendDelayValue),
    resendDelayUnit: cfg.resendDelayUnit,
    maxResends: String(cfg.maxResends),
    openWidget: cfg.openWidget,
    cloneWaMessage: cfg.cloneWaMessage,
    chatFollowupEnabled: cfg.chatFollowupEnabled,
    chatFollowupDelayValue: String(cfg.chatFollowupDelayValue),
    chatFollowupDelayUnit: cfg.chatFollowupDelayUnit,
    chatFollowupInstructions: cfg.chatFollowupInstructions,
    waFollowupEnabled: cfg.waFollowupEnabled,
    waFollowupDelayValue: String(cfg.waFollowupDelayValue),
    waFollowupDelayUnit: cfg.waFollowupDelayUnit,
    waFollowupMessage: cfg.waFollowupMessage,
    closingEnabled: cfg.closingEnabled,
    closingDelayValue: String(cfg.closingDelayValue),
    closingDelayUnit: cfg.closingDelayUnit,
    closingMessage: cfg.closingMessage,
  };
}

// Read the agent's channelRedirect block into the form (the shared reader normalizes + clamps).
function readChannelRedirectState(a: Agent): ChannelRedirectFormState {
  return toChannelRedirectForm(readChannelRedirectConfig(a.settings));
}

// The dirty-tracking snapshot of the channelRedirect form.
function channelRedirectSnapshot(f: ChannelRedirectFormState): string {
  return JSON.stringify(f);
}

// Static keys so the skeleton tabs don't key off the array index (one per editor tab:
// general / channels / tools / knowledge / behavior / guardrails / channelRedirect / proactive /
// playground).
const EDITOR_TAB_KEYS = [
  "tab-0",
  "tab-1",
  "tab-2",
  "tab-3",
  "tab-4",
  "tab-5",
  "tab-6",
  "tab-7",
  "tab-8",
];

// Bespoke loading placeholder mirroring the editor chrome (header row + tab bar)
// and the default general-tab form (name field + tall prompt textarea + save).
function AgentEditorSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-hidden="true">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Skeleton className="h-6 w-6" />
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-5 w-20" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-20" />
        </div>
      </div>
      <div className="flex gap-2">
        {EDITOR_TAB_KEYS.map((key) => (
          <Skeleton key={key} className="h-8 w-24" />
        ))}
      </div>
      <div className="border-border flex flex-col gap-4 rounded-xl border p-4">
        <Skeleton className="h-4 w-16" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-9 w-24" />
      </div>
    </div>
  );
}

// The one name the clone dialog draws a control for: a refusal about the new name lands on that
// input, and one about the copied settings has no control in the dialog and stays a toast.
const CLONE_FIELDS = ["name"] as const;

// The forms that write, as a union rather than loose strings: each one holds its own refusal, and a
// section name that does not match a holder would otherwise be a holder nobody ever captures into,
// which is the orphan the fence exists to catch. See docs/ui.md, one refusal per form.
type RefusalSection =
  | "general"
  | "behavior"
  | "knowledge"
  | "tools"
  | "guardrails"
  | "channelRedirect"
  | "decisions";

// A refusal about the decision setup, under either spelling the server uses for it.
// The observability of an agent with nothing stored: the default, read once.
const NO_OBSERVABILITY = observabilityToForm({});

const DECISIONS_REFUSAL_FIELD = /^(settings\.)?monitoring\.decisions(\.|$)/;

// Keyed by the record: the route element is REUSED when `:id` changes (cloning lands straight on the
// clone's editor), and this page keeps state that means something for one record only, such as the
// playground turns `usePlaygroundChat` does not reload. Keyed rather than reset field by field,
// since each reset would have to know when its field is repopulated. `:tab` is NOT in the key, so
// moving between tabs of the same agent keeps everything.

// Config-health warnings whose fix is the model card itself, and those whose fix is picking a key.
const MODEL_SETUP_ISSUES: ReadonlySet<string> = new Set([
  "modelNotRunnable",
  "modelNoEndpoint",
  "modelBadEndpoint",
]);
const KEY_ISSUES: ReadonlySet<string> = new Set([
  "model",
  "stt",
  "tts",
  "vision",
  "guardrails",
  "decisions",
]);

// How often a move the operator asked for is looked at again.
const HELD_RECHECK_MS = 10_000;

export function AgentEditorPage() {
  const { id = "" } = useParams();
  return <AgentEditor key={id} />;
}

function AgentEditor() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { id = "", tab: tabParam } = useParams();
  // The active tab is the URL `:tab` segment; an unknown value falls back to
  // "general" (and is normalized in the effect below so the URL stays canonical).
  const urlTab: TabKey = TAB_KEYS.includes(tabParam as TabKey)
    ? (tabParam as TabKey)
    : "general";
  // A tab picked here that the URL does not say yet (agents#1647). A tab change is no history entry:
  // the guard's Back trap copies the page's URL into its sentinel, so with an unsaved edit Back must
  // always leave the agent. The URL follows the pick in place once nothing is unsaved (effect near
  // useNavGuard). Any other navigation (a link, a deep link, even to the tab the URL already names)
  // is the tab again, and drops a place asked for in the page (focusRequest, below).
  const [picked, setPicked] = useState<TabKey | null>(null);
  // A place in this editor asked for from inside it (goToEditorTarget), keyed per request so asking
  // for the same section again highlights it again.
  const [focusRequest, setFocusRequest] = useState<{
    section: string;
    key: string;
  } | null>(null);
  // The URL's tab, or the one a write below already asked for and the router has not drawn yet, so a
  // pick made in between compares against where the URL is going.
  const urlTabRef = useRef(urlTab);
  urlTabRef.current = urlTab;
  // Set by the URL write below, so the navigation it causes keeps the page's own pick and focus.
  const ownUrlWrite = useRef(false);
  const { key: locationKey } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a navigation only.
  useEffect(() => {
    const own = ownUrlWrite.current;
    ownUrlWrite.current = false;
    if (own) {
      // A pick made after the write was asked for and before the router drew it still stands (the
      // follow effect then writes it); the pick the write satisfied goes.
      setPicked((p) => (p === urlTabRef.current ? null : p));
      return;
    }
    setPicked(null);
    setFocusRequest(null);
  }, [locationKey]);
  const tab: TabKey = picked ?? urlTab;
  // The tab on screen now, for code that resumes after an await: the render that started it may be
  // gone, and the operator may have moved.
  const tabRef = useRef(tab);
  tabRef.current = tab;

  // Origin breadcrumb: when the operator reached this editor from a conversation
  // ("Configure agent"), `?from=/conversations/:id` lets us offer a one-click way back. Validated to
  // an internal conversation path so it can never become an open redirect.
  const [searchParams] = useSearchParams();
  const fromParam = searchParams.get("from");
  const backToConversation =
    fromParam && /^\/conversations\/\d+$/.test(fromParam) ? fromParam : null;

  const location = useLocation();
  // Import warnings threaded from AgentsPage: captured once at mount, shown as a dismissible
  // banner so the operator sees exactly what was skipped/unset on import.
  const [importWarnings, setImportWarnings] = useState<ImportWarning[]>(
    () =>
      (location.state as { importWarnings?: ImportWarning[] } | null)
        ?.importWarnings ?? [],
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  // A save, or a "Allow" grant, is out.
  const [saving, setSaving] = useState(false);
  // WHAT the last failed save was, never its sentence: the sentence lives in the holder (see
  // `message` there), and a copy here would be a second source of truth for one fact. Keyed by the
  // section whose write produced it, so a success elsewhere cannot take it down. `named` is the value
  // the server refused, when it named one, so the banner can say WHY it offers no way to it
  // (`toolGuidance` takes a note for all thirteen native tools and the console draws three). Written
  // by every `capture` and read only while the holder has a sentence, so neither goes stale.
  const [refusedSave, setRefusedSave] = useState<
    Partial<Record<RefusalSection, { named: string | null } | null>>
  >({});
  const refusedSaveRef = useRef(refusedSave);
  refusedSaveRef.current = refusedSave;
  // What the server last refused about a field of the decisions block, with the block that was
  // sent. The block is a list of questions and rules, so its marks are placed from the path by the
  // section that draws it rather than by one owned name per input (./decisionsFormState).
  const [decisionsRefused, setDecisionsRefused] =
    useState<DecisionsRefusalHeld | null>(null);
  // Whether the operator tried to save the questions and rules while something was missing: the
  // tab says what is missing in a neutral tone until then, and as an error after.
  const [decisionsAttempted, setDecisionsAttempted] = useState(false);
  // Which tab's first problem to go to after a Save that could not write; `n` makes a second press
  // go there again. Read after the render that lit the problems, so the marks are on the page.
  const [revealOn, setRevealOn] = useState<{
    tab: "general" | "decisions" | "behavior";
    n: number;
  } | null>(null);

  // Agent fields
  const [name, setName] = useState("");
  // Resolved here, in the page, so BehaviorTab stays renderable without an auth context.
  const tenantName = useActiveTenantName();
  const [systemPrompt, setSystemPrompt] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [agentMode, setAgentMode] = useState<AgentMode>("production");
  const watcher = agentMode === "monitoring";
  const [transferWithSummary, setTransferWithSummary] = useState(true);
  const [businessHoursId, setBusinessHoursId] = useState("");
  const [awayEnabled, setAwayEnabled] = useState(false);
  const [awayMessage, setAwayMessage] = useState("");
  const [outOfHours, setOutOfHours] = useState<OutOfHoursChoice>({
    action: "answer_at_opening",
    unconfirmed: false,
  });
  const [followUpHoursId, setFollowUpHoursId] = useState("");
  const [debounce, setDebounce] = useState({
    enabled: true,
    windowSeconds: "15",
    maxMessagesPerBurst: "20",
    maxWindowSeconds: "60",
  });
  // Speech-to-text (voice notes). Provider list mirrors modules/stt/providers.
  const [stt, setStt] = useState({
    enabled: true,
    provider: "openai",
    model: "",
    language: "pt",
    credentialRef: "",
    baseURL: "",
  });
  // Contact authorization gate. Mirrors agent.settings.contactAuth (modules/contact-auth).
  const [contactAuth, setContactAuth] = useState<ContactAuthState>({
    ...EMPTY_CONTACT_AUTH_RULE_FORM,
    enabled: false,
    endpointEnabled: false,
    url: "",
    credentialRef: "",
    timeoutMs: "5000",
    noticeCooldownSeconds: "60",
    includeMessageText: false,
    denyMessage: "",
    mode: "perMessage",
    grantTtlSeconds: "86400",
    handoffEnabled: true,
    handoffTeamId: "",
    handoffTeamInstanceId: "",
    operatorNoteEnabled: true,
  });
  // Text-to-speech (audio replies). Mode + provider mirror modules/tts.
  // Same reader the saved agent goes through, so a new field can never exist in one and not the
  // other: the Behavior save REPLACES this block wholesale.
  const [tts, setTts] = useState(() => readTtsFormState({}));
  // WhatsApp calls (modules/voice-call/settings): the agent bound to the inbox answers them.
  const [calls, setCalls] = useState(() => readCallsFormState({}));
  // Reply in multiple messages (split + typing delay). Mirrors modules/split
  // (on by default, wpm 250 — matches SPLIT_DEFAULTS).
  const [split, setSplit] = useState({
    enabled: true,
    maxChars: "600",
    typingWpm: "250",
    maxDelayMs: "8000",
  });
  // The operator's closing line. Mirrors modules/signature (off by default, `top`, `blank`, and
  // `all`, which is what `top` implies: a badge above the message answers "who is talking to me"
  // on every message, where a farewell below it is said once).
  // What the signature switch last seeded, kept here so it outlives the Behavior tab (`signatureOnToggle`).
  const signatureSeed = useRef<SignatureSeed | null>(null);
  const [signature, setSignature] = useState({
    enabled: false,
    text: "",
    position: "top" as "top" | "bottom",
    frequency: "all" as "all" | "once",
    separator: "blank" as "blank" | "--",
  });
  // Proactive follow-up sequence. Mirrors agent.settings.followUp ({ enabled, steps[] }).
  const [followUp, setFollowUp] = useState(() => followUpToForm({}));
  // The snoozed follow-up (a person waiting on the customer). Mirrors agent.settings.snoozedFollowUp
  // through ./snoozedFollowUpFormState.
  const [snoozedFollowUp, setSnoozedFollowUp] = useState(() =>
    snoozedFollowUpToForm({}),
  );
  // The follow-up turns' own model, one value for both ladders. Mirrors agent.settings.followUpModel
  // through ./followUpModelFormState.
  const [followUpModel, setFollowUpModel] = useState(() =>
    followUpModelToForm({}),
  );
  // Image/document extraction (vision). Mirrors agent.settings.vision (modules/vision).
  const [vision, setVision] = useState(() => visionToForm({}));
  // Runtime limits. Mirrors agent.settings.limits (modules/agents/limits): the per-turn tool-call
  // cap and the per-turn history ceiling.
  const [limits, setLimits] = useState(() => limitsToForm({}));
  // Whether this agent's tool lines log the values the model sent instead of their shape, and
  // whether the log debug mode is armed. Mirrors agent.settings.observability
  // (modules/flowlog/settings), and seeded from the reader over an empty bag rather than a literal
  // so a field added to that block cannot default differently here than it does at runtime.
  // Null until the tenant settings answer, which reads as "not known yet" and never as "off".
  const [langfuseSendContent, setLangfuseSendContent] = useState<
    boolean | null
  >(null);
  const [observability, setObservability] = useState(observabilityToForm({}));
  // Whether an attendance that ended is folded into a summary, and which model writes it. Seeded
  // from the reader over an empty bag rather than a literal: the pre-load state is the same shape
  // the round-trip pair produces, so a field added to `compaction` cannot default differently here
  // than it does everywhere else.
  const [memory, setMemory] = useState<MemoryState>(() => memoryToForm({}));
  const [review, setReview] = useState<SuggestionReviewState>(() =>
    suggestionReviewToForm({}),
  );
  // The last server-synced agent/grants: what a discard restores, what every unsaved mark is
  // measured against, and what each save carries for the blocks it does not write.
  const syncedAgentRef = useRef<Agent | null>(null);
  // A voice agent: fixed at creation, so the stored copy answers for the whole session.
  const voiceAgent = syncedAgentRef.current?.kind === "voice";
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>({
    state: "checking",
  });
  // The provider's verdict on the saved voice agent, up in the configuration warnings: a text agent's
  // status never leaves "checking", so it adds nothing there.
  const voiceCallWarning = useVoiceCallWarning(voiceStatus, calls.provider);
  const syncedGrantsRef = useRef<ToolSelectionView["grants"]>([]);
  const [observationDraft, setObservation] = useState<ObservationState>(() =>
    observationToForm({}),
  );
  // The stored setup read off the synced agent once per sync, and laid over the draft: everything
  // below reads `observation`, so no save or mark judges against a stored block the form kept.
  const syncedObservationRef = useRef<{
    agent: Agent;
    form: ObservationState;
  } | null>(null);
  const syncedAgentNow = syncedAgentRef.current;
  if (
    syncedAgentNow &&
    syncedObservationRef.current?.agent !== syncedAgentNow
  ) {
    syncedObservationRef.current = {
      agent: syncedAgentNow,
      form: observationToForm(syncedAgentNow.settings),
    };
  }
  const observation = withStoredOf(
    observationDraft,
    syncedAgentNow ? (syncedObservationRef.current?.form ?? null) : null,
  );
  // A watcher on questions and rules runs no chat model: General draws the classifier in place of
  // the instructions and the Model card, and the tabs follow (agents#1224).
  const decides = watcher && observation.engine === "decisions";
  // What keeps the decision setup from being written, asked of the write boundary's own schema. Only
  // where it is drawn: a draft left behind the language model is not this agent's to save.
  // Declared here, ahead of the tool-selection state below, because the setup's problems ask it.
  const [catalog, setCatalog] = useState<ToolCatalog | null>(null);
  // The tenant's own tools a rule may run, and which of them the agent has AS SAVED (what the
  // engine checks), from the grants the last sync read.
  const syncedGrants = syncedGrantsRef.current;
  const customTools = useMemo(
    () => (catalog ? customToolsOf(catalog, syncedGrants) : null),
    [catalog, syncedGrants],
  );
  const decisionsSetupIssues = useMemo(
    () =>
      decides && observation.decisions
        ? decisionsFormIssues(
            observation.decisions,
            decisionsBaseline(observation),
            customTools?.all ?? null,
            observation.storedDecisions,
          )
        : new Map(),
    [decides, observation, customTools],
  );
  const timingUnchosen = decides && timingMissing(observation);
  // A Save on either tab of the setup is never a silent click and never off for it: pressed with
  // something missing, it writes nothing, turns the "to save" lines into errors and goes to the first
  // problem on the tab (saveAttempt.ts). `other` is whether it would write anything besides the setup.
  function decisionsBlocked(
    on: "general" | "decisions",
    other: boolean,
  ): boolean {
    if (!setupSaveBlocked(decisionsSetupIssues.size, dirty.decisions, other)) {
      return false;
    }
    setDecisionsAttempted(true);
    setRevealOn((prev) => ({ tab: on, n: (prev?.n ?? 0) + 1 }));
    return true;
  }
  useEffect(() => {
    if (revealOn) {
      revealFirstProblem(
        document.querySelector(`[data-problems-root="${revealOn.tab}"]`),
      );
    }
  }, [revealOn]);
  // A URL naming a tab this editor does not draw lands on General, CARRYING the origin:
  // dropping the query string would make `backToConversation` null and take away the way back on
  // the one navigation the operator did not ask for. Every tab link here preserves it. Asked of the
  // engine as edited: the tabs change with the card, saved or not.
  const engine: MonitoringEngine = observation.engine;
  const switchEngine = (next: MonitoringEngine) =>
    setObservation((prev) => withEngine(prev, next));
  // NOTE: Not before the agent is read: until then the mode and the engine are the form's defaults,
  // and a link straight to Questions and rules would be sent to General before it could exist.
  useEffect(() => {
    if (loading) return;
    const hidden = voiceAgent
      ? !VOICE_AGENT_TABS.has(tab)
      : watcher
        ? !watcherTabKeys(engine).has(tab)
        : tab === "decisions" || tab === "call";
    if (hidden) {
      navigate(
        `/agents/${id}/general${
          backToConversation ? `?from=${backToConversation}` : ""
        }`,
        { replace: true },
      );
    }
  }, [
    loading,
    voiceAgent,
    watcher,
    engine,
    tab,
    id,
    navigate,
    backToConversation,
  ]);
  const [modelFallback, setModelFallback] = useState<ModelFallbackState>(() =>
    modelFallbackToForm({}),
  );
  const [takeover, setTakeover] = useState<TakeoverState>({
    onHumanReply: true,
  });
  const [conversationNotes, setConversationNotes] =
    useState<ConversationNotesState>({ toolsUsed: "off", errors: "off" });
  const [readReceipt, setReadReceipt] = useState<ReadReceiptConfig>(() =>
    readReadReceiptConfig({}),
  );
  const [otherInboxes, setOtherInboxes] = useState<OtherInboxesState>(() =>
    readOtherInboxesState({}),
  );
  // Hosts the send_image tool may fetch from. Mirrors agent.settings.sendImage
  // (modules/images/settings), edited as one host per line on the tool's card.
  const [sendImage, setSendImage] = useState<SendImageState>({
    allowedHosts: "",
  });
  // set_conversation_priority's note and the priorities it may set (toolGuidance and
  // agent.settings.setConversationPriority), edited on the tool's card.
  const [conversationPriority, setConversationPriority] =
    useState<ConversationPriorityState>({ instructions: "", allowed: [] });
  // The labels resolve_conversation writes before it closes. Mirrors
  // agent.settings.resolveConversation (modules/agents/resolve-labels).
  const [resolveConversation, setResolveConversation] =
    useState<ResolveConversationState>({ assignLabels: [] });
  // Where open_case_in_inbox opens the case. Mirrors agent.settings.crossInboxCase
  // (modules/cross-inbox-case/settings).
  const [crossInboxCase, setCrossInboxCase] = useState<CrossInboxCaseState>({
    targetInboxId: "",
    targetInstanceId: "",
    originLabel: "",
    caseLabels: [],
    caseAttributeKey: "",
    mergeContacts: false,
    resolveOrigin: false,
    subjectTemplate: "",
    openingTemplate: "",
    noteTemplate: "",
    carryMode: "off",
    carryFileTypes: ["image", "file"],
    carryMaxFiles: 10,
  });
  // Which Chatwoot custom attributes are injected into the prompt as current values, per
  // scope. Mirrors agent.settings.attributeContext (modules/chatwoot/attributes).
  const [attributeContext, setAttributeContext] = useState<{
    conversation: string[];
    contact: string[];
    task: string[];
  }>({ conversation: [], contact: [], task: [] });
  // The standard contact fields in the prompt and the ones update_contact may change. Mirrors
  // agent.settings.contactFields (modules/chatwoot/contact-fields).
  const [contactFields, setContactFields] = useState<ContactFieldsConfig>({
    context: [],
    writable: [],
  });
  // WhatsApp → website-chat redirect. Its own editor section (own Save + dirty tracking), though the
  // config lives in agent.settings.channelRedirect. Mirrors modules/channel-redirect/service.
  const [channelRedirect, setChannelRedirect] =
    useState<ChannelRedirectFormState>(() =>
      toChannelRedirectForm(CHANNEL_REDIRECT_DEFAULTS),
    );
  // Guardrails (input/output moderation). Own editor section (own Save + dirty tracking); the form
  // state is the config shape (agent.settings.guardrails).
  // The last whole version of each turn review rule (GuardrailsTab), beside the draft it belongs to.
  const guardrailsWholeRules = useRef<LastWholeTurnRules>([]);
  // The version of each rule the server holds, to go back to when a save it refused is hidden.
  const guardrailsStoredRules = useRef<LastWholeTurnRules>([]);
  // The chat model's last http(s) endpoint (GuardrailsTab), beside the draft it belongs to.
  const guardrailsGoodBaseUrl = useRef<string | null>(null);
  // The chat model's endpoint as the server holds it (GuardrailsTab).
  const guardrailsStoredBaseUrl = useRef<string | null>(null);
  // The server's refusals of rule patterns, by row of the draft (GuardrailsTab).
  const guardrailsRuleRefusals = useRef<TurnRuleRefusals>(noTurnRuleRefusals());
  const [guardrails, setGuardrails] = useState<GuardrailsConfig>(() =>
    structuredClone(GUARDRAILS_DEFAULTS),
  );
  // The form as the server holds it, with every stored rule as its own last whole version.
  const loadGuardrails = useCallback((settings: unknown) => {
    const form = readGuardrailsFormState(settings);
    guardrailsWholeRules.current = storedWholeTurnRules(form.turnReview.rules);
    guardrailsStoredRules.current = guardrailsWholeRules.current;
    guardrailsGoodBaseUrl.current = form.baseURL;
    guardrailsStoredBaseUrl.current = form.baseURL;
    guardrailsRuleRefusals.current = noTurnRuleRefusals();
    setGuardrails(form);
  }, []);
  // WhatsApp 24h service window (proactive sends). Mirrors modules/service-window.
  const [serviceWindow, setServiceWindow] = useState<ServiceWindowForm>(() =>
    structuredClone(SERVICE_WINDOW_FORM_DEFAULTS),
  );
  // Handoff targeting: who receives a handed-off conversation (route | pinned | agent_choice).
  const [handoff, setHandoff] = useState<HandoffUiState>({
    mode: "route",
    target: "",
    targetInstanceId: null,
    instructions: "",
    destinations: [],
    destinationsInstanceId: null,
  });
  // Operator funnel guidance for kanban_move_card (Tools-tab config, like handoff). Synced only by
  // syncToolConfig (NOT applyAgent), so a Behavior save never wipes an unsaved edit here.
  const [kanbanInstructions, setKanbanInstructions] = useState("");
  const [kanbanRequireBasis, setKanbanRequireBasis] = useState(false);
  // Operator usage guidance for set_custom_attribute + set_labels (Tools-tab config, like kanban).
  // Persisted in agent.settings.toolGuidance; synced only by syncToolConfig.
  const [customAttributeInstructions, setCustomAttributeInstructions] =
    useState("");
  const [labelInstructions, setLabelInstructions] = useState("");
  const [protectedLabels, setProtectedLabels] = useState("");
  const [allowedLabels, setAllowedLabels] = useState("");
  const [outsideAllowedLabels, setOutsideAllowedLabels] = useState<
    "refuse" | "accept"
  >("refuse");
  const [labelRemoval, setLabelRemoval] = useState<"any" | "allowed">("any");
  const [writableAttributes, setWritableAttributes] =
    useState<WritableAttributesState>(EMPTY_WRITABLE_ATTRIBUTES);
  // Per-tool preconditions (Tools tab, same lifecycle as the guidance above). Held as a LIST
  // while editing and stored as a map keyed by tool name: see ToolPreconditionsEditor.
  const [toolPreconditions, setToolPreconditions] = useState<
    ToolPreconditionRow[]
  >([]);
  // The customer_choice judge's own model, saved with the rules it serves (Tools tab).
  const [choiceCheck, setChoiceCheck] = useState<ChoiceCheckState>(() =>
    choiceCheckToForm({}),
  );
  // Operator usage guidance for update_kanban_task (Tools-tab config). Persisted in
  // agent.settings.toolGuidance.update_kanban_task; synced only by syncToolConfig.
  const [updateKanbanTaskInstructions, setUpdateKanbanTaskInstructions] =
    useState("");
  // Model config (flattened). Cost tracking comes from Langfuse, so there is no per-agent
  // pricing here.
  const [model, setModel] = useState({
    provider: "",
    model: "",
    credentialRef: "",
    baseURL: "",
    temperature: "",
    reasoningEffort: "",
    promptCache: "",
    promptCacheTtl: "",
    promptCacheConversationTtl: "",
  });
  // The endpoint each selected credential carries, which OUTRANKS the typed field wherever one is
  // shown. Resolved from the vault, not from the pickers: the page judges these on every tab, and
  // one tab's picker is unmounted while another is on screen. Only ever mirrored, never merged into
  // the form — each field displays `credBaseUrl ?? form.baseURL` and is disabled while a credential
  // provides it, so the operator's own value is never overwritten and never needs giving back.
  const vaultBaseUrl = useVaultBaseUrls();
  const modelCredBaseUrl = vaultBaseUrl(model.credentialRef);
  const sttCredBaseUrl = vaultBaseUrl(stt.credentialRef);
  const visionCredBaseUrl = vaultBaseUrl(vision.credentialRef);
  const memoryCredBaseUrl = vaultBaseUrl(memory.credentialRef);
  const modelFallbackCredBaseUrl = vaultBaseUrl(modelFallback.credentialRef);
  const ttsNormalizeCredBaseUrl = vaultBaseUrl(tts.normalizeCredentialRef);

  // Tool selection
  const [grants, setGrants] = useState<GrantState[]>([]);
  // Discovered MCP tools + per-connection collapse state, kept here (not in ToolGrantsEditor) so the
  // discovery survives switching agent tabs — the operator doesn't have to re-Discover.
  const [mcpTools, setMcpTools] = useState<Record<string, DiscoveredMcpTool[]>>(
    {},
  );
  const [mcpInstructions, setMcpInstructions] = useState<
    Record<string, string | null>
  >({});
  const [mcpCollapsed, setMcpCollapsed] = useState<Record<string, boolean>>({});
  const [integrationCollapsed, setIntegrationCollapsed] = useState<
    Record<string, boolean>
  >({});

  // Pools
  const [hours, setHours] = useState<Hours[]>([]);
  // The Availability the prompt preview resolves {{esta_aberto}} & co. against: the schedule this
  // agent is bound to, as the Behavior tab currently has it (unsaved changes included, so the preview
  // answers for the schedule the operator is looking at). Not configured → null, which the runtime and
  // the gate both read as always on.
  const conditionAttributes = useMemo(
    () => ({
      contact: attributeContext.contact,
      conversation: attributeContext.conversation,
    }),
    [attributeContext.contact, attributeContext.conversation],
  );
  const promptAvailability = useMemo(() => {
    const h = hours.find((x) => String(x.id) === businessHoursId);
    // NOTE: Built field by field rather than passed through: the sibling picker guards windows/exceptions
    // with `?? []` for rows that come back without them, and a preview is not the place to find out.
    return {
      schedule: h
        ? {
            windows: (h.windows ?? []) as Schedule["windows"],
            exceptions: (h.exceptions ?? []) as Schedule["exceptions"],
            timezone: h.timezone,
          }
        : null,
    };
  }, [hours, businessHoursId]);

  const confirm = useModalController<ConfirmPayload>();
  const cloneModal = useModalController();
  // Fill a pending credential without leaving the editor (opened from a config-health warning).
  const fillCredModal = useModalController<VaultEntry>();
  const exportModal = useModalController();
  const [cloneName, setCloneName] = useState("");
  // WHERE A REFUSAL ABOUT THIS EDITOR GOES: two lists, what the OPEN TAB draws and everything
  // the editor can mark. Most values live in bags behind one of eight tabs, so a refusal can name a
  // control that exists and is not on screen; the mark is written for that tab, and the banner says
  // it is there (a toast would scroll away with the only copy of the reason). Declared AFTER the
  // state it reads: the lists depend on the open tab and the follow-up steps drawn. The switches
  // are this page's state; the module owns which switch each control sits behind. See docs/ui.md.
  // By the index the save writes, which is the one the server names (the screen shows the default
  // first).
  const snoozedWrittenSteps = snoozedFollowUpToStored(
    snoozedFollowUp,
  ).cadences.map((c) => c.steps.length);
  const refusalView: EditorControlsShown = {
    tab,
    awayEnabled,
    sttEnabled: stt.enabled,
    ttsOn: tts.mode !== "never",
    ttsNormalize: tts.normalize,
    ttsFallbackChosen: tts.mode !== "never" && !!tts.fallbackProvider,
    ttsSpokenNoticeShown: tts.mode !== "never" && tts.spokenNotice,
    ttsTextChoiceShown: tts.mode !== "never" && tts.textChoice,
    visionEnabled: vision.enabled,
    // NOTE: A watcher's section draws no deny copy; its endpoint's fields, the credential among them,
    // are drawn wherever the endpoint switch is on.
    contactAuthEnabled: contactAuth.enabled && agentMode !== "monitoring",
    contactAuthEndpointShown:
      contactAuth.enabled && contactAuth.endpointEnabled,
    memoryCompactionEnabled: memory.compactionEnabled,
    modelFallbackChosen: !!modelFallback.provider,
    decisionsEngineShown:
      agentMode === "monitoring" &&
      observation.engine === "decisions" &&
      observation.decisions !== null,
    guardrailsEnabled: guardrails.enabled,
    guardrailsChatModelShown: guardrailsChatModelShown(guardrails, {
      parent: vaultBaseUrl(guardrails.credentialRef ?? ""),
      own: vaultBaseUrl(guardrails.factualGrounding.credentialRef ?? ""),
    }),
    guardrailsClassifierShown:
      guardrails.enabled && guardrails.classifier === "decisions",
    guardrailsGroundingModelShown:
      guardrails.enabled && guardrails.factualGrounding.enabled,
    followUpModelShown:
      agentMode !== "monitoring" &&
      (followUp.enabled || snoozedFollowUp.enabled),
    followUpEnabled: followUp.enabled,
    followUpSteps: followUp.steps.length,
    turnRules: guardrails.turnReview.rules.length,
    turnRulesShown: guardrails.enabled && guardrails.turnReview.enabled,
    snoozedFollowUpEnabled:
      snoozedFollowUp.enabled && agentMode !== "monitoring",
    snoozedFollowUpSteps: snoozedWrittenSteps,
  };
  const refusalFields = editorRefusalFields(refusalView);
  const snoozedStoredIndices = snoozedFollowUpStoredIndices(snoozedFollowUp);

  // ONE HELD REFUSAL PER FORM THAT WRITES (`capture` is also the clear, so a shared holder
  // lets a second refused save erase the first), as six fixed calls since hooks cannot run in a
  // loop. Every holder gets the SAME drawn/owned lists: a Behavior save sends the whole settings bag
  // and can be refused about a value the Guardrails tab draws. See docs/ui.md, "The agent editor
  // holds one refusal per form".
  const generalRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  const behaviorRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  const knowledgeRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  const toolsRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  const guardrailsRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  // `saveChannelRedirect` writes the whole settings bag too, so a refusal naming a value this
  // editor draws gets a mark and a way to jump to it like any other form's.
  const channelRedirectRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  // The decision setup's own save writes the whole settings bag too (merged onto the synced one).
  const decisionsRefusal = useFieldRefusal(
    refusalFields.drawn,
    refusalFields.owned,
  );
  const refusals: Record<RefusalSection, FieldRefusal> = {
    general: generalRefusal,
    behavior: behaviorRefusal,
    knowledge: knowledgeRefusal,
    tools: toolsRefusal,
    guardrails: guardrailsRefusal,
    channelRedirect: channelRedirectRefusal,
    decisions: decisionsRefusal,
  };
  const REFUSAL_SECTIONS = Object.keys(refusals) as RefusalSection[];

  // The reading every marked control does, across every holder. First
  // match wins: a control draws ONE value, so two holders answering for it would be two refusals
  // about the same box, and the older one is the one the operator has already been shown.
  //
  // Each holder still expires its own mark by value, so a stale one is silent here rather than
  // shadowing a live one behind it.
  const refusal = {
    at: (field: string, value: unknown): string | null =>
      firstRefusalAt(
        REFUSAL_SECTIONS.map((section) => refusals[section].at),
        field,
        value,
      ),
  };
  // The holder as it is NOW, for the success and failure paths of a request that started earlier.
  //
  // Same reason the hook keeps its own refs: a save handler closes over the render that launched it,
  // and this page's saves are long enough for another tab's save to fail while one is still in
  // flight. Answering from the closure would let an older success clear a refusal that arrived after
  // it — `refusal.at` is memoized on the hold, so even the comparison would be the old one.
  const refusalRef = useRef(refusals);
  refusalRef.current = refusals;
  // What every placeable input holds right now, keyed by the SERVER'S name for it (the name a
  // refusal arrives carrying), readable from inside a save that started earlier: saves are long and
  // the operator keeps typing. EACH ENTRY NORMALIZES THE WAY ITS WRITER DOES: the other side of the
  // comparison is read off the request, so a value kept raw here reads as an edit made while the
  // request was out. Where the writer is a function, call it. See docs/ui.md.
  const currentRef = useRef<Record<string, unknown>>({});
  currentRef.current = {
    name: name.trim(),
    systemPrompt,
    "modelConfig.credentialRef": model.credentialRef,
    "settings.stt.credentialRef": stt.credentialRef,
    "settings.tts.credentialRef": tts.credentialRef,
    "settings.tts.normalizeCredentialRef": tts.normalizeCredentialRef,
    "settings.tts.fallbackCredentialRef": tts.fallbackCredentialRef,
    "settings.vision.credentialRef": vision.credentialRef,
    "settings.contactAuth.credentialRef": contactAuth.credentialRef,
    "settings.memory.compaction.credentialRef": memory.credentialRef,
    "settings.knowledge.suggestionReview.credentialRef": review.credentialRef,
    "settings.choiceCheck.credentialRef": choiceCheck.credentialRef,
    "settings.followUpModel.credentialRef": followUpModel.credentialRef,
    "settings.modelFallback.credentialRef": modelFallback.credentialRef,
    // NOTE: Through the writer: an untouched block goes out as stored, not as the form holds it.
    "settings.monitoring.decisions.credentialRef": decisionsBlockToStore(
      observation,
      agentMode === "monitoring",
      customTools?.all ?? null,
    )?.credentialRef,
    "settings.guardrails.credentialRef": guardrails.credentialRef,
    "settings.guardrails.decisions.credentialRef":
      guardrails.decisions.credentialRef,
    "settings.guardrails.external.credentialRef":
      guardrails.external.credentialRef,
    "settings.guardrails.factualGrounding.credentialRef":
      guardrails.factualGrounding.credentialRef,
    "availability.awayMessage": awayMessage.trim(),
    "contactAuth.denyMessage": contactAuth.denyMessage.trim(),
    // NOTE: `buildSettings` stores null for an empty prompt or one still at the default, so an untouched
    // vision block sends null and a raw copy here would never match it.
    "vision.extractionPrompt":
      vision.extractionPrompt.trim() &&
      vision.extractionPrompt.trim() !== DEFAULT_EXTRACTION_PROMPT
        ? vision.extractionPrompt.trim()
        : null,
    // NOTE: As `ttsSettingsFrom` stores them: trimmed, null when empty.
    "tts.spokenNoticeText": tts.spokenNoticeText.trim() || null,
    "tts.textChoiceNote": tts.textChoiceNote.trim() || null,
    "guardrails.customPolicy": guardrails.customPolicy,
    "guardrails.factualGrounding.scopeGuidance":
      guardrails.factualGrounding.scopeGuidance,
    "guardrails.input.templateMessage": guardrails.input.templateMessage,
    "guardrails.output.templateMessage": guardrails.output.templateMessage,
    "guardrails.input.handoffMessage": guardrails.input.handoffMessage,
    "guardrails.output.handoffMessage": guardrails.output.handoffMessage,
    "guardrails.output.generationPrompt": guardrails.output.generationPrompt,
    "guardrails.external.url": guardrails.external.url,
    // NOTE: Through the serializer for the handoff note, and mirroring saveTools for the rest: it trims
    // every one of them, and a raw copy here reads surrounding whitespace as an edit made while the
    // request was out.
    "handoff.instructions": serializeHandoff(handoff).instructions,
    "kanban.instructions": kanbanInstructions.trim() || null,
    "toolGuidance.set_custom_attribute": customAttributeInstructions.trim(),
    "toolGuidance.set_labels": labelInstructions.trim(),
    "toolGuidance.update_kanban_task": updateKanbanTaskInstructions.trim(),
    "toolGuidance.set_conversation_priority":
      conversationPriority.instructions.trim(),
    // NOTE: Through the writer itself: `followUpToStored` trims each note, and a second spelling of that
    // here is the drift this whole block is against.
    ...Object.fromEntries(
      followUpToStored(followUp).steps.map((step, i) => [
        followUpStepField(i),
        step.instructions,
      ]),
    ),
    ...Object.fromEntries(
      guardrails.turnReview.rules.map((rule, i) => [
        turnRulePatternField(i),
        rule.pattern,
      ]),
    ),
    // NOTE: Through the writer as well, for the same reason.
    ...Object.fromEntries(
      snoozedFollowUpToStored(snoozedFollowUp).cadences.flatMap((c, ci) =>
        c.steps.map((step, i) => [
          snoozedFollowUpStepField(ci, i),
          step.instructions,
        ]),
      ),
    ),
  };
  // What THIS write carried, by the server's names, read from the patch it is about to send
  // and not from what the tab draws: `buildSettings()` serializes blocks whose controls are off and
  // `saveGuardrails` resends its block whatever the switch says, so a list from visibility would
  // under-report the write. See sentFromPatch.
  function sentFor(patch: Record<string, unknown>): Record<string, unknown> {
    return sentFromPatch(patch, refusalFields.owned);
  }

  // Every save answers a refusal here. Whatever `capture` hands back is kept, never filtered by
  // whether the name has a place in the editor: a known name can still fail to be placed, and
  // dropping the sentence then is silence. `sent` is passed in, snapshotted before the request,
  // because `currentRef` is LIVE and reading it in the catch would compare the boxes with
  // themselves. See docs/ui.md, "The agent editor holds one refusal per form".
  function answerRefusal(
    e: unknown,
    fallback: string,
    section: RefusalSection,
    sent: Record<string, unknown>,
  ): void {
    // The holder of the form that WROTE, so a refusal about another section's save is not
    // overwritten by this one. Indexed directly rather than through a local: `RefusalSection` is a
    // union, so there is no missing entry to guard against, and the direct spelling is what lets the
    // fence prove every declared holder is reachable.
    const left = refusals[section].capture(
      e,
      fallback,
      sent,
      currentRef.current,
    );
    setRefusedSave((prev) => ({
      ...prev,
      [section]: left ? { named: readRefusal(e)?.field ?? null } : null,
    }));
    setRefusalSeq((n) => n + 1);
  }

  // A SECTION IS SETTLED by a save that went through or a discard that put its values back, in
  // one function. Scoped by the tab that DRAWS the value, never by whether the write carried it, and
  // across EVERY holder: a refusal from a Behavior save about a Guardrails value, fixed and saved on
  // Guardrails, sits in the Behavior holder. A refusal placed nowhere is about a SAVE, so its own
  // section answers it. See docs/ui.md, "The agent editor holds one refusal per form".
  function settleRefusalFor(section: RefusalSection): void {
    for (const owner of REFUSAL_SECTIONS) {
      const now = refusalRef.current[owner];
      const held = now.field;
      const target = held
        ? editorTargetFor(held, {
            guardrailsEnabled: guardrails.enabled,
            ladders: {
              followUpEnabled: followUp.enabled,
              snoozedFollowUpEnabled: snoozedFollowUp.enabled,
            },
          })
        : null;
      if (
        settlesRefusal({
          drawnBy: held ? (target?.tab ?? null) : null,
          owner,
          settled: section,
        })
      ) {
        now.clear();
      }
    }
    setRefusedSave((prev) => {
      if (!prev?.[section]) return prev;
      const next = { ...prev };
      delete next[section];
      return next;
    });
  }

  // WHAT THE BANNER SAYS: every standing refusal, one row per holder, whether or not its
  // control is on screen. Whether a control is readable cannot be answered from outside the
  // component that draws it, and guessing wrong leaves a failed save with nothing on screen; the
  // cost is a duplicate beside a visible mark. Built in section order, so rows do not reshuffle as
  // one settles and another arrives. See docs/ui.md, "The agent editor holds one refusal per form".
  const refusalRows = REFUSAL_SECTIONS.flatMap((section) => {
    const holder = refusals[section];
    const held = holder.field;
    // The mark expires by VALUE, so a placed sentence has to be asked for through `at`; one the
    // holder could place nowhere has no value to expire against and is read straight off the holder.
    // Either way there is one copy, and it is the holder's.
    const placed = held ? holder.at(held, currentRef.current[held]) : null;
    const message = held ? placed : holder.message;
    if (!message) return [];
    const named = refusedSave[section]?.named ?? null;
    // A jump only when there is somewhere to send them: a mark on the open tab is already as close
    // as the operator can get, and a sentence with no mark has no control to point at. From the mark
    // when there is one and from the name the server used when there is not, because a refusal this
    // editor cannot MARK can still be about a value it draws (a tool precondition is edited as a
    // list, so there is no single box to put the sentence in).
    const target = held
      ? placed
        ? editorTargetFor(held, {
            guardrailsEnabled: guardrails.enabled,
            ladders: {
              followUpEnabled: followUp.enabled,
              snoozedFollowUpEnabled: snoozedFollowUp.enabled,
            },
          })
        : null
      : named
        ? editorTargetFor(named, {
            guardrailsEnabled: guardrails.enabled,
            ladders: {
              followUpEnabled: followUp.enabled,
              snoozedFollowUpEnabled: snoozedFollowUp.enabled,
            },
          })
        : null;
    return [
      {
        section,
        message,
        // NOTE: Said only where it can be PROVED, never from a map lacking an entry (absence proves
        // nothing about the console). `hasNoConsoleControl` answers from the closed set it can
        // derive, the ten native-tool notes the editor draws no field for.
        noControl: !held && named != null && hasNoConsoleControl(named),
        target: target && target.tab !== tab ? target : null,
      },
    ];
  });

  const bannerRef = useRef<HTMLDivElement | null>(null);
  // Counted, not compared by text. Two transport failures in a row produce the SAME fallback
  // sentence, and a second failure the operator has scrolled away from would have scrolled nothing
  // and changed nothing for assistive technology — the save would look like it did not happen.
  // Every answered request bumps this, so each one is announced once whatever it says.
  const [refusalSeq, setRefusalSeq] = useState(0);
  const announcedRef = useRef(0);
  const hasRefusalRow = refusalRows.length > 0;
  useEffect(() => {
    if (!hasRefusalRow || announcedRef.current === refusalSeq) return;
    announcedRef.current = refusalSeq;
    bannerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [hasRefusalRow, refusalSeq]);

  // The clone dialog is its own form: one input, and the route refuses a name already taken by name.
  // Separate from the editor's holder, because the two are on screen together.
  const cloneRefusal = useFieldRefusal(cloneModal.isOpen ? CLONE_FIELDS : []);
  const cloneRef = useRef("");
  cloneRef.current = cloneName;
  // The suggested name prefilled on open; the modal only warns about discarding
  // when the user actually edited it.
  const cloneNameDefaultRef = useRef("");
  // A render after a server sync. The unsaved-changes baselines are read from the synced agent and
  // grants, which live in refs, so a sync that changes nothing else in state still redraws the dots.
  const [, setSyncTick] = useState(0);
  const bumpSync = useCallback(() => setSyncTick((n) => n + 1), []);

  // The agent's version token (updatedAt) the editor last loaded/saved. Sent as the save precondition
  // (optimistic concurrency) and compared against realtime agent-config events to flag external edits.
  // A ref (not state) so saves read the freshest value without a re-render dependency.
  const loadedUpdatedAtRef = useRef<string | null>(null);
  // Counts this editor's own in-flight saves. While > 0, the realtime agent-config echo of OUR OWN
  // write is ignored, so it can't flicker the "changed elsewhere" banner in the window between the
  // server advancing the token (and broadcasting) and our markSynced recording it. A genuine
  // concurrent write during a save is still caught by the updatedAt precondition (409 → handleConflict).
  const savingRef = useRef(0);
  // A "Discard all" confirmed while a write was out, waiting for its answer: settles its dialog,
  // which stays open and busy until then.
  const discardPendingRef = useRef<(() => void) | null>(null);
  // Whether the editor is still on screen: an answer that lands after the operator left opens no tab,
  // which would bring them back into the editor they left.
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );
  // "Changed elsewhere" banner: set by a realtime agent-config event for a newer version, or by a 409
  // save rejection. `conflictRetry` (when set) re-runs the rejected save, overwriting on purpose.
  const [staleNotice, setStaleNotice] = useState(false);
  const [conflictRetry, setConflictRetry] = useState<(() => void) | null>(null);

  // transferWithSummary + handoff + kanban guidance are config of native tools, owned by the Tools tab.
  // They are synced from the server here (load / discard-all / Tools save / Tools revert) and
  // deliberately NOT reset by applyAgent — otherwise a General/Behavior save (which calls applyAgent)
  // would wipe a pending, unsaved Tools edit.
  // `keepGuidance`: a Tools save on questions and rules, which wrote the guidance as stored, leaves the
  // form's guidance as edited (./toolGuidance).
  const syncToolConfig = useCallback((a: Agent, keepGuidance = false) => {
    const b = readBehaviorState(a);
    if (!keepGuidance) setTransferWithSummary(b.transferWithSummary);
    setHandoff((prev) =>
      keepGuidance
        ? { ...b.handoff, instructions: prev.instructions }
        : b.handoff,
    );
    if (!keepGuidance) {
      setKanbanInstructions(b.kanbanInstructions);
      setKanbanRequireBasis(b.kanbanRequireBasis);
      setCustomAttributeInstructions(b.customAttributeInstructions);
      setLabelInstructions(b.labelInstructions);
      setUpdateKanbanTaskInstructions(b.updateKanbanTaskInstructions);
    }
    setProtectedLabels(b.protectedLabels);
    setAllowedLabels(b.allowedLabels);
    setOutsideAllowedLabels(b.outsideAllowedLabels);
    setLabelRemoval(b.labelRemoval);
    setWritableAttributes(b.writableAttributes);
    setToolPreconditions(b.toolPreconditions);
    setChoiceCheck(b.choiceCheck);
    if (!keepGuidance) {
      setCrossInboxCase(b.crossInboxCase);
      setSendImage(b.sendImage);
      setResolveConversation(b.resolveConversation);
      setConversationPriority(b.conversationPriority);
    }
  }, []);

  // Full reset of the general + behavior form state from a synced agent. Used on load and discard-all
  // (NOT on a single-section save — that would clobber other tabs' unsaved edits).
  const applyAgent = useCallback(
    (a: Agent) => {
      syncedAgentRef.current = a;
      setName(a.name);
      setSystemPrompt(a.systemPrompt);
      setEnabled(a.enabled);
      setAgentMode(normalizeAgentMode(a.mode));
      setModel(readModelState(a));
      const b = readBehaviorState(a);
      setBusinessHoursId(b.businessHoursId);
      setAwayEnabled(b.awayEnabled);
      setAwayMessage(b.awayMessage);
      setOutOfHours(b.outOfHours);
      setFollowUpHoursId(b.followUpHoursId);
      setDebounce(b.debounce);
      setStt(b.stt);
      setContactAuth(b.contactAuth);
      setTts(b.tts);
      setCalls(b.calls);
      setSplit(b.split);
      setSignature(b.signature);
      setServiceWindow(b.serviceWindow);
      setFollowUp(b.followUp);
      setSnoozedFollowUp(b.snoozedFollowUp);
      setFollowUpModel(b.followUpModel);
      setVision(b.vision);
      setLimits(b.limits);
      setObservability(b.observability);
      setMemory(b.memory);
      setObservation(b.observation);
      setModelFallback(b.modelFallback);
      setTakeover(b.takeover);
      setConversationNotes(b.conversationNotes);
      setReadReceipt(b.readReceipt);
      setOtherInboxes(b.otherInboxes);
      setAttributeContext(b.attributeContext);
      setContactFields(b.contactFields);
      setChannelRedirect(readChannelRedirectState(a));
      loadGuardrails(a.settings);
    },
    [loadGuardrails],
  );

  // Reset ONLY the general section (identity + model) from a synced agent — the post-save sync for the
  // General tab, leaving every other tab's pending edits untouched.
  //
  // `chat` false is a save that did not write the instructions and the chat model (a watcher on
  // questions and rules): they stay as the form holds them, so an edit made before the engine
  // switch is still pending when the operator switches back.
  const applyGeneral = useCallback((a: Agent, chat = true) => {
    syncedAgentRef.current = a;
    setName(a.name);
    setEnabled(a.enabled);
    setAgentMode(normalizeAgentMode(a.mode));
    if (chat) {
      setSystemPrompt(a.systemPrompt);
      setModel(readModelState(a));
    }
  }, []);

  // Reset ONLY the behavior section from a synced agent — the post-save sync for the Behavior tab.
  // `chat` false is a save that did not write memory and the fallback (a watcher on questions and
  // rules does not draw them): they stay as the form holds them, pending for a switch back.
  const applyBehavior = useCallback((a: Agent, chat = true) => {
    syncedAgentRef.current = a;
    const b = readBehaviorState(a);
    setBusinessHoursId(b.businessHoursId);
    setAwayEnabled(b.awayEnabled);
    setAwayMessage(b.awayMessage);
    setOutOfHours(b.outOfHours);
    setFollowUpHoursId(b.followUpHoursId);
    setDebounce(b.debounce);
    setStt(b.stt);
    setContactAuth(b.contactAuth);
    setTts(b.tts);
    setCalls(b.calls);
    setSplit(b.split);
    setSignature(b.signature);
    setServiceWindow(b.serviceWindow);
    setFollowUp(b.followUp);
    setSnoozedFollowUp(b.snoozedFollowUp);
    setFollowUpModel(b.followUpModel);
    setVision(b.vision);
    setLimits(b.limits);
    setObservability(b.observability);
    if (chat) setMemory(b.memory);
    // NOTE: The timing only: the decision setup is its own section (General and Questions and
    // rules), and a Behavior save writes it back as stored, so its pending edits stay.
    setObservation((prev) => withDecisionsOf(b.observation, prev));
    if (chat) setModelFallback(b.modelFallback);
    setTakeover(b.takeover);
    setConversationNotes(b.conversationNotes);
    setReadReceipt(b.readReceipt);
    setOtherInboxes(b.otherInboxes);
    setAttributeContext(b.attributeContext);
    setContactFields(b.contactFields);
  }, []);

  // Reset ONLY the decision setup (engine, classifier, questions, rules, rehearsal or live) from a
  // synced agent: the post-save sync for its own save, leaving the Behavior timing as edited.
  const applyDecisions = useCallback((a: Agent) => {
    syncedAgentRef.current = a;
    setObservation((prev) =>
      withSavedDecisions(prev, observationToForm(a.settings)),
    );
  }, []);

  // Reset ONLY the channelRedirect section from a synced agent — the post-save sync for the Redirect tab.
  const applyChannelRedirect = useCallback((a: Agent) => {
    syncedAgentRef.current = a;
    setChannelRedirect(readChannelRedirectState(a));
  }, []);

  // Reset ONLY the guardrails section from a synced agent — the post-save sync for the Guardrails tab.
  const applyGuardrails = useCallback(
    (a: Agent) => {
      syncedAgentRef.current = a;
      loadGuardrails(a.settings);
    },
    [loadGuardrails],
  );

  const loadHours = useCallback(async () => {
    const { data } = await api.api.v1["business-hours"].get();
    if (data) setHours([...data.businessHours]);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const [agentRes, tsRes, hoursRes] = await Promise.all([
        api.api.v1.agents({ id }).get(),
        api.api.v1.agents({ id })["tool-selections"].get(),
        api.api.v1["business-hours"].get(),
      ]);
      // NOTE: Only for the shared debug warning: the third switch that widens what is recorded is
      // the tenant's `langfuse.sendContent`, and it lives on another page. Deliberately OUTSIDE the
      // load above and not awaited with it: the warning is allowed to say less, never to hold the
      // editor open or send it to the error state, and inside that `Promise.all` a slow or refused
      // optional read would do both.
      void api.api.v1["tenant-settings"]
        .get()
        .then((r) =>
          setLangfuseSendContent(r.data?.langfuse.sendContent ?? null),
        )
        .catch(() => setLangfuseSendContent(null));
      if (agentRes.error || !agentRes.data || tsRes.error || !tsRes.data) {
        setError(true);
        return;
      }
      applyAgent(agentRes.data.agent);
      syncToolConfig(agentRes.data.agent);
      setReview(suggestionReviewToForm(agentRes.data.agent.settings));
      syncedGrantsRef.current = tsRes.data.grants;
      setGrants(mapGrants(tsRes.data.grants));
      setCatalog(tsRes.data.catalog);
      loadedUpdatedAtRef.current = String(agentRes.data.agent.updatedAt);
      bumpSync();
      setStaleNotice(false);
      setConflictRetry(null);
      // NOTE: The other half of the sync tick. A reload is an explicit "tell me the current state", and
      // without it the server-read parts of the page would answer with whatever they read the first
      // time, which is the state the operator just asked to replace.
      setServerSyncTick((n) => n + 1);
      if (hoursRes.data) setHours([...hoursRes.data.businessHours]);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [id, applyAgent, syncToolConfig, bumpSync]);

  // NOTE: Realtime heads-up: another tab / operator / the API / the MCP server changed this agent. Flag the
  // banner only when the incoming version is newer than what we loaded (so our own save echoing back,
  // which advances loadedUpdatedAtRef first, never self-triggers).
  useTenantEvents({
    onAgentConfig: (e) => {
      if (e.agentId !== id) return;
      // NOTE: Suppress the echo of our own in-flight save (see savingRef). The precondition is the real guard.
      if (savingRef.current > 0) return;
      const loaded = loadedUpdatedAtRef.current;
      if (
        loaded &&
        new Date(e.updatedAt).getTime() > new Date(loaded).getTime()
      ) {
        setStaleNotice(true);
      }
    },
  });

  useEffect(() => {
    void load();
  }, [load]);

  // When the operator returns from a Resources tab (opened via the "New" links in the tool/knowledge
  // editors), refetch ONLY the catalog so a freshly-created tool/server/integration/base appears,
  // without touching in-progress grant edits (grants stay local).
  // Bumped whenever the catalog is re-read: a tool definition edited in its modal changes what the
  // call floor measures without any agent save, so the floor is retaken with it.
  const [catalogTick, setCatalogTick] = useState(0);
  const refreshCatalog = useCallback(async () => {
    try {
      const { data } = await api.api.v1.agents({ id })["tool-selections"].get();
      if (data) {
        setCatalog(data.catalog);
        setCatalogTick((n) => n + 1);
      }
    } catch {
      // NOTE: best-effort
    }
  }, [id]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshCatalog();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshCatalog]);

  // Knowledge-base documents manager, reused for the config-health "index" deep-link: the warning opens
  // the base's documents modal straight from the editor. onChanged refetches the catalog so the warning
  // clears once everything is indexed.
  const knowledgeManager = useKnowledgeManager({
    onChanged: refreshCatalog,
    allowDocumentEdits: true,
  });

  // Step-up gate for deleting the agent (re-type the name + password), mirroring the Chatwoot teardown.
  const strongDelete = useModalController<StrongConfirmPayload>();
  // In-editor edit modals for the import-warning "Revisar" deep-links: a reused tool/MCP/integration
  // opens its OWN editor right here (view the merged result) instead of bouncing to the resources page.
  // They fetch the full record by id; onSaved refetches the catalog so any tweak reflects immediately.
  const toolEditModal = useModalController<{ id?: string }>();
  const codeToolEditModal = useModalController<{ id?: string }>();
  const mcpEditModal = useModalController<{ id?: string }>();
  const integrationEditModal = useModalController<{ id?: string }>();
  // A reused-schedule "Review" opens the schedule's OWN editor in place (a business-hours warning has
  // no resource id in the catalog, so we fetch the list and match by name before opening).
  const businessHoursReviewModal = useModalController<{ id: string }>();
  const [businessHoursReviewItem, setBusinessHoursReviewItem] =
    useState<Hours | null>(null);

  // NOTE: Normalize an unknown `:tab` segment to the canonical /general URL.
  useEffect(() => {
    if (id && tabParam && !TAB_KEYS.includes(tabParam as TabKey)) {
      navigate(`/agents/${id}/general`, { replace: true });
    }
  }, [id, tabParam, navigate]);

  // NOTE: Surface the agent's name (not its opaque id) in the header breadcrumb.
  useBreadcrumbLabel(id ? `/agents/${id}` : null, name || null);

  // With a provider chosen, ALWAYS serialize the full shape: collapsing to {} when the model name
  // is empty would wipe credential/baseURL/temperature on save. An empty model is a valid config
  // for openai-compatible ("the server's default"); other providers are blocked by
  // guardModelBeforeSave below (the backend schema rejects them too).
  function buildModelConfig(): Record<string, unknown> {
    if (!model.provider) return {};
    const cfg: Record<string, unknown> = {
      provider: model.provider,
      model: model.model.trim(),
    };
    if (model.credentialRef) cfg.credentialRef = model.credentialRef;
    if (model.baseURL.trim()) cfg.baseURL = model.baseURL.trim();
    if (model.temperature !== "") cfg.temperature = Number(model.temperature);
    // NOTE: Only openai has the endpoint that carries reasoning together with tools, and the backend
    // schema rejects the field on every other provider — so a leftover value from a provider swap
    // must not be serialized.
    if (model.reasoningEffort && model.provider === "openai")
      cfg.reasoningEffort = model.reasoningEffort;
    // Same rule for the prompt-cache fields (./promptCacheFormState).
    Object.assign(cfg, promptCacheToStored(model));
    return cfg;
  }

  // Preflight for any save that writes modelConfig: a missing model name is only acceptable for
  // openai-compatible. Everyone else gets a clear toast instead of a 400 (or, worse, a wipe).
  function guardModelBeforeSave(): boolean {
    if (
      model.provider &&
      !modelOptionalFor(model.provider) &&
      !model.model.trim()
    ) {
      showToast(
        t(
          "editor.modelRequired",
          "Pick a model for this provider before saving.",
        ),
        "error",
      );
      return false;
    }
    return true;
  }

  // The settings a Behavior save writes: what the server holds now (never a copy kept beside it),
  // with the blocks the operator EDITED on top (./behaviorSave). The blocks this save does not write
  // (another tab's, or the ones this engine does not draw) and the ones nobody touched go back
  // exactly as stored, absent included (agents#1304).
  // NOTE: channelRedirect is intentionally NOT among the blocks. It is its own editor section with
  // its own Save (saveChannelRedirect merges it onto the synced settings), so reading the live
  // channelRedirect form in a Behavior save would clobber that tab's unsaved edits.
  function buildSettings(): Record<string, unknown> {
    const stored = (syncedAgentRef.current?.settings ?? {}) as Record<
      string,
      unknown
    >;
    return { ...stored, ...behaviorEdits() };
  }
  // Only the Behavior blocks the operator edited, for a save that puts them over the stored bag.
  function behaviorEdits(): Record<string, unknown> {
    const synced = syncedAgentRef.current;
    const stored = (synced?.settings ?? {}) as Record<string, unknown>;
    const fromForm = behaviorBlocksOf(formNow, stored);
    if (!synced) return fromForm;
    const now = serverNowDate();
    return editedBlocks(
      fromForm,
      behaviorStateOf(formNow, now),
      behaviorStateOf(formOfSynced(synced, syncedGrantsRef.current), now),
      stored,
    );
  }

  // Each declared block's FORM state (./behaviorSave): what decides whether the block was edited,
  // compared before its lossy serialization, and what the dirty snapshot reads. The debug window is
  // read at `now`, so a window that closed between two reads is not an edit.
  function behaviorStateOf(f: SnapForm, now: Date): BehaviorState {
    return {
      availability: {
        awayEnabled: f.awayEnabled,
        awayMessage: f.awayMessage,
        outOfHours: f.outOfHours,
      },
      debounce: f.debounce,
      stt: f.stt,
      contactAuth: f.contactAuth,
      tts: f.tts,
      calls: f.calls,
      split: f.split,
      signature: f.signature,
      serviceWindow: f.serviceWindow,
      followUp: f.followUp,
      snoozedFollowUp: f.snoozedFollowUp,
      followUpModel: f.followUpModel,
      vision: f.vision,
      limits: f.limits,
      observability: {
        logToolValues: f.observability.logToolValues,
        fullDetailUntil: isFullDetailWindowOpen(
          f.observability.fullDetailUntil,
          now,
        )
          ? f.observability.fullDetailUntil?.toISOString()
          : null,
        fullDetailRetentionDays: f.observability.fullDetailRetentionDays,
      },
      memory: f.memory,
      modelFallback: f.modelFallback,
      // Behavior's half of the block: the decision setup goes back as synced either way.
      monitoring: timingOf(f.observation),
      attributeContext: f.attributeContext,
      contactFields: f.contactFields,
      takeover: f.takeover,
      conversationNotes: f.conversationNotes,
      readReceipt: f.readReceipt,
      otherInboxes: f.otherInboxes,
    };
  }

  // The blocks a Behavior save owns, serialized from a form state (the server clamps the values; see
  // modules/debounce/settings). Read off the form and off the server's copy, so the two are compared
  // block by block by the same rule.
  function behaviorBlocksOf(
    f: SnapForm,
    stored: Record<string, unknown>,
  ): Partial<Record<BehaviorBlock, unknown>> {
    const {
      awayEnabled,
      awayMessage,
      outOfHours,
      debounce,
      stt,
      contactAuth,
      tts,
      calls,
      split,
      signature,
      serviceWindow,
      followUp,
      snoozedFollowUp,
      followUpModel,
      vision,
      limits,
      observability,
      memory,
      modelFallback,
      observation,
      attributeContext,
      contactFields,
      takeover,
      conversationNotes,
      readReceipt,
      otherInboxes,
    } = f;
    return {
      availability: {
        enabled: awayEnabled,
        awayMessage: awayMessage.trim(),
        outOfHoursAction: outOfHours.action,
        ...(outOfHours.unconfirmed ? { outOfHoursUnconfirmed: true } : {}),
      },
      debounce: {
        enabled: debounce.enabled,
        windowSeconds: Number(debounce.windowSeconds) || 15,
        maxMessagesPerBurst: Number(debounce.maxMessagesPerBurst) || 20,
        maxWindowSeconds: Number(debounce.maxWindowSeconds) || 60,
      },
      stt: {
        enabled: stt.enabled,
        provider: stt.provider,
        model: stt.model.trim(),
        language: stt.language.trim() || "pt",
        credentialRef: stt.credentialRef || null,
        // NOTE: When the credential has a baseUrl, the runtime uses it; don't overwrite with the
        // displayed (credential's) value — keep the user's own config or null.
        baseURL: stt.baseURL.trim() || null,
      },
      contactAuth: {
        enabled: contactAuth.enabled,
        rule: contactAuthRuleToSave(contactAuth, contactAuth.enabled),
        // NOTE: The endpoint switch. Beside conditions it is the two-stage flag; with none the reader
        // ignores it (no rule means the endpoint decides). Drawn for every mode, so written as shown.
        askEndpointAfterRule: contactAuth.endpointEnabled,
        url: contactAuth.url.trim() || null,
        credentialRef: contactAuth.credentialRef || null,
        timeoutMs: Number(contactAuth.timeoutMs) || 5000,
        // NOTE: 0 is meaningful (notify on every refused message), so `|| 60` would erase it;
        // only an emptied field falls back to the default.
        noticeCooldownSeconds:
          contactAuth.noticeCooldownSeconds.trim() === ""
            ? 60
            : Math.max(0, Number(contactAuth.noticeCooldownSeconds) || 0),
        // NOTE: Stored even under GET (the runtime reader ignores it there), so flipping the
        // method back and forth does not lose the choice.
        includeMessageText: contactAuth.includeMessageText,
        denyMessage: contactAuth.denyMessage.trim() || null,
        mode: contactAuth.mode === "once" ? "once" : "perMessage",
        // NOTE: `|| 86_400` would turn a typed ZERO into a day, the opposite of "as short as possible"
        // for the field that decides how long an authorization counts. A zero cannot get here from the
        // field (it holds Save below the 60-second floor), so only an emptied field takes
        // the default; passing the rest through keeps any other value from becoming a day either.
        grantTtlSeconds:
          contactAuth.grantTtlSeconds.trim() === ""
            ? 86_400
            : Number(contactAuth.grantTtlSeconds) || 0,
        handoffEnabled: contactAuth.handoffEnabled,
        handoffTeamId: Number(contactAuth.handoffTeamId) || null,
        // NOTE: The account the team was picked from, saved with it. Never on its own: without a team it
        // pins nothing, and a leftover from a cleared choice would outlive what it described.
        handoffTeamInstanceId: contactAuth.handoffTeamId
          ? Number(contactAuth.handoffTeamInstanceId) || null
          : null,
        operatorNoteEnabled: contactAuth.operatorNoteEnabled,
      },
      tts: ttsSettingsFrom(tts),
      calls: callsSettingsFrom(calls),
      split: {
        enabled: split.enabled,
        maxChars: Number(split.maxChars) || 600,
        typingWpm: Number(split.typingWpm) || 250,
        maxDelayMs: Number(split.maxDelayMs) || 8000,
      },
      signature: signatureToStored(signature),
      // NOTE: through the pair, for the same reason as `followUp`: this save REPLACES the block, and
      // the per-kind and per-offset templates have to ride along or a save would drop them.
      serviceWindow: serviceWindowToStored(serviceWindow),
      followUp: followUpToStored(followUp),
      // NOTE: through the pair, for the same reason as `followUp`: this save REPLACES the block.
      snoozedFollowUp: snoozedFollowUpToStored(snoozedFollowUp),
      followUpModel: followUpModelToStored(followUpModel),
      // NOTE: through the pair, for the same reason as `limits` below: this save REPLACES the block,
      // and the output limits have no control to keep them (./visionFormState).
      vision: visionToStored(vision),
      // NOTE: through the pair, for the same reason as `observability` below: this save REPLACES
      // the block, and `retrySilence` has no control to keep it (./limitsFormState).
      limits: limitsToStored(limits),
      // NOTE: through the pair, for the same reason `memory` below is — this save REPLACES the
      // block, so a field written out by hand here is deleted from the bag the moment someone
      // forgets it. ./observabilityFormState is the round-trip guard.
      observability: observabilityToStored(observability),
      // NOTE: through the pairs; the round-trip tests over ./memoryFormState and
      // ./modelFallbackFormState are the guard. A watcher on questions and rules draws neither
      // block, so both go back as stored (the spread of the synced bag): its save does not write
      // what nobody can see (docs/ui.md).
      ...(decides
        ? {}
        : {
            memory: memoryToStored(memory),
            modelFallback: modelFallbackToStored(modelFallback),
          }),
      // NOTE: The Observation block replaces `monitoring` the same way; the round-trip test over
      // ./observationFormState is its guard.
      // The decision setup is not this save's: it goes back as stored, and its own save writes it.
      ...monitoringPatch(
        withDecisionsOf(observation, observationToForm(stored)),
        agentMode === "monitoring",
        customTools?.all ?? null,
      ),
      attributeContext: {
        conversation: attributeContext.conversation,
        contact: attributeContext.contact,
        task: attributeContext.task,
      },
      contactFields: {
        context: contactFields.context,
        writable: contactFields.writable,
      },
      takeover: { onHumanReply: takeover.onHumanReply },
      conversationNotes: {
        toolsUsed: conversationNotes.toolsUsed,
        errors: conversationNotes.errors,
      },
      readReceipt: { mode: readReceipt.mode },
      ...otherInboxesPatch(otherInboxes, agentMode === "monitoring"),
    };
  }

  // Serialize the editable surface per tab so we can both (a) drive the
  // unsaved-changes guard (any section dirty) and (b) flag the exact tab(s)
  // that changed with a dot. Tools and Knowledge both edit the shared `grants`,
  // so a grants change flags both. Compared to the last server-synced baseline.
  // Grants are one array but split across two tabs by source: RAG → Knowledge,
  // everything else → Tools. Snapshot each subset so toggling one tab's grant
  // doesn't light up the other (each editor preserves the other's subset).
  const syncedForChat = syncedAgentRef.current;
  // The instructions and the chat model as General's save would write them: under questions and
  // rules it writes neither, so a pending edit to them is not this save's change.
  const chatSnap =
    decides && syncedForChat
      ? {
          systemPrompt: syncedForChat.systemPrompt,
          model: readModelState(syncedForChat),
        }
      : { systemPrompt, model };
  // Memory and the fallback as Behavior's save would write them, by the same rule.
  const hiddenSnap =
    decides && syncedForChat
      ? {
          memory: memoryToForm(syncedForChat.settings),
          modelFallback: modelFallbackToForm(syncedForChat.settings),
        }
      : { memory, modelFallback };
  // The text the Tools tab writes for a model, as its save would write it (./toolGuidance).
  const formGuidance: ToolGuidance = {
    handoffInstructions: handoff.instructions,
    kanbanInstructions,
    kanbanRequireBasis,
    customAttributeInstructions,
    labelInstructions,
    updateKanbanTaskInstructions,
    transferWithSummary,
    resolveConversation,
    crossInboxCase,
    sendImage,
    conversationPriority,
  };
  const storedGuidance: ToolGuidance | null =
    decides && syncedForChat
      ? guidanceOf(readBehaviorState(syncedForChat))
      : null;
  const savedGuidance = guidanceToSave(formGuidance, storedGuidance);
  // The grants a Tools save writes, the hidden ones as stored (./hiddenGrants).
  const savedGrants = grantsToSave(
    grants,
    decides ? mapGrants(syncedGrantsRef.current) : null,
    DECISION_ACTION_TOOLS,
    catalog?.native.map((n) => n.name) ?? [],
  );
  // The edits no save of this engine writes: they are still the operator's, so leaving the editor
  // asks about them even with every Save done.
  const hiddenDraftsPending =
    (decides &&
      JSON.stringify({ systemPrompt, model, memory, modelFallback }) !==
        JSON.stringify({ ...chatSnap, ...hiddenSnap })) ||
    guidanceDraftHidden(formGuidance, storedGuidance) ||
    canonicalGrants(grants) !== canonicalGrants(savedGrants) ||
    // The suggestion reviewer is Knowledge's, which this engine does not draw.
    (decides &&
      JSON.stringify(review) !==
        JSON.stringify(suggestionReviewToForm(syncedForChat?.settings)));
  // The form state every section snapshot reads, so the same snapshot can be taken of the form and of
  // the server's copy (`formOfSynced`). Keep it in step with what `applyAgent`, `syncToolConfig`,
  // the review and the grants load from an agent: a field read here and not there would read dirty.
  type SnapForm = {
    name: string;
    systemPrompt: string;
    enabled: boolean;
    agentMode: typeof agentMode;
    model: typeof model;
    businessHoursId: typeof businessHoursId;
    awayEnabled: boolean;
    awayMessage: string;
    outOfHours: OutOfHoursChoice;
    followUpHoursId: typeof followUpHoursId;
    debounce: typeof debounce;
    stt: typeof stt;
    contactAuth: typeof contactAuth;
    tts: typeof tts;
    calls: typeof calls;
    split: typeof split;
    signature: typeof signature;
    serviceWindow: typeof serviceWindow;
    followUp: typeof followUp;
    snoozedFollowUp: typeof snoozedFollowUp;
    followUpModel: typeof followUpModel;
    vision: typeof vision;
    limits: typeof limits;
    attributeContext: typeof attributeContext;
    contactFields: typeof contactFields;
    takeover: typeof takeover;
    conversationNotes: typeof conversationNotes;
    readReceipt: typeof readReceipt;
    otherInboxes: typeof otherInboxes;
    observability: typeof observability;
    memory: MemoryState;
    modelFallback: ModelFallbackState;
    observation: ObservationState;
    channelRedirect: typeof channelRedirect;
    guardrails: GuardrailsConfig;
    guidance: ToolGuidance;
    handoff: HandoffUiState;
    protectedLabels: string;
    allowedLabels: string;
    outsideAllowedLabels: typeof outsideAllowedLabels;
    labelRemoval: typeof labelRemoval;
    writableAttributes: WritableAttributesState;
    toolPreconditions: typeof toolPreconditions;
    choiceCheck: ChoiceCheckState;
    grants: GrantState[];
    review: SuggestionReviewState;
  };
  const formNow: SnapForm = {
    name,
    systemPrompt,
    enabled,
    agentMode,
    model,
    businessHoursId,
    awayEnabled,
    awayMessage,
    outOfHours,
    followUpHoursId,
    debounce,
    stt,
    contactAuth,
    tts,
    calls,
    split,
    signature,
    serviceWindow,
    followUp,
    snoozedFollowUp,
    followUpModel,
    vision,
    limits,
    attributeContext,
    contactFields,
    takeover,
    conversationNotes,
    readReceipt,
    otherInboxes,
    observability,
    memory,
    modelFallback,
    observation,
    channelRedirect,
    guardrails,
    guidance: formGuidance,
    handoff,
    protectedLabels,
    allowedLabels,
    outsideAllowedLabels,
    labelRemoval,
    writableAttributes,
    toolPreconditions,
    choiceCheck,
    grants,
    review,
  };
  // What the Tools save serializes, read off the form or off the server's copy.
  type ToolsForm = Pick<
    SnapForm,
    | "handoff"
    | "toolPreconditions"
    | "choiceCheck"
    | "protectedLabels"
    | "allowedLabels"
    | "outsideAllowedLabels"
    | "labelRemoval"
    | "writableAttributes"
  > & { guidance: typeof savedGuidance };
  // The form a fresh load of `a` would draw, through the same readers.
  const formOfSynced = (
    a: Agent,
    syncedGrants: ToolSelectionView["grants"],
  ): SnapForm => {
    const b = readBehaviorState(a);
    return {
      name: a.name,
      systemPrompt: a.systemPrompt,
      enabled: a.enabled,
      agentMode: normalizeAgentMode(a.mode),
      model: readModelState(a),
      businessHoursId: b.businessHoursId,
      awayEnabled: b.awayEnabled,
      awayMessage: b.awayMessage,
      outOfHours: b.outOfHours,
      followUpHoursId: b.followUpHoursId,
      debounce: b.debounce,
      stt: b.stt,
      contactAuth: b.contactAuth,
      tts: b.tts,
      calls: b.calls,
      split: b.split,
      signature: b.signature,
      serviceWindow: b.serviceWindow,
      followUp: b.followUp,
      snoozedFollowUp: b.snoozedFollowUp,
      followUpModel: b.followUpModel,
      vision: b.vision,
      limits: b.limits,
      attributeContext: b.attributeContext,
      contactFields: b.contactFields,
      takeover: b.takeover,
      conversationNotes: b.conversationNotes,
      readReceipt: b.readReceipt,
      otherInboxes: b.otherInboxes,
      observability: b.observability,
      memory: b.memory,
      modelFallback: b.modelFallback,
      observation: b.observation,
      channelRedirect: readChannelRedirectState(a),
      guardrails: readGuardrailsFormState(a.settings),
      guidance: guidanceOf(b),
      handoff: b.handoff,
      protectedLabels: b.protectedLabels,
      allowedLabels: b.allowedLabels,
      outsideAllowedLabels: b.outsideAllowedLabels,
      labelRemoval: b.labelRemoval,
      writableAttributes: b.writableAttributes,
      toolPreconditions: b.toolPreconditions,
      choiceCheck: b.choiceCheck,
      grants: mapGrants(syncedGrants),
      review: suggestionReviewToForm(a.settings),
    };
  };
  // Each section serialized as its save would write it, under the CURRENT engine: the engine decides
  // what a save writes, so the form and the server's copy are always read by the same rule.
  // One instant for every snapshot of a render. The debug window is read off the clock, and the form
  // and the server's copy may have been read at different moments (a load, a discard, an unrelated
  // save): each side states the window as open or closed at THIS instant, so a window that closed
  // in between reads the same on both.
  const snapshotNow = serverNowDate();
  const snapshotOf = (f: SnapForm) => {
    const chat =
      decides && syncedForChat
        ? {
            systemPrompt: syncedForChat.systemPrompt,
            model: readModelState(syncedForChat),
          }
        : { systemPrompt: f.systemPrompt, model: f.model };
    const hidden =
      decides && syncedForChat
        ? {
            memory: memoryToForm(syncedForChat.settings),
            modelFallback: modelFallbackToForm(syncedForChat.settings),
          }
        : { memory: f.memory, modelFallback: f.modelFallback };
    const guidance = guidanceToSave(f.guidance, storedGuidance);
    const written = grantsToSave(
      f.grants,
      decides ? mapGrants(syncedGrantsRef.current) : null,
      DECISION_ACTION_TOOLS,
      catalog?.native.map((n) => n.name) ?? [],
    );
    return {
      // NOTE: General covers identity + model (the tabs merged). Track the raw model
      // form state, not buildModelConfig() — the latter collapses to {} until
      // provider+model are both set and drops empty/normalized fields, so editing
      // temperature/baseURL/credential wouldn't register as dirty.
      general: JSON.stringify({
        name: f.name,
        systemPrompt: chat.systemPrompt,
        enabled: f.enabled,
        agentMode: f.agentMode,
        model: chat.model,
        voice: callsByTab(f.calls).general,
      }),
      // NOTE: Track the behavior FORM state directly (not buildSettings(), which spreads the whole
      // settings bag including tool-owned handoff/kanban) so a Tools save never falsely lights up
      // Behavior's dot. The blocks a watcher on questions and rules does not draw read as stored.
      behavior: behaviorSnapshot(
        {
          ...behaviorStateOf({ ...f, ...hidden }, snapshotNow),
          calls: callsByTab(f.calls).call,
        },
        {
          businessHoursId: f.businessHoursId,
          followUpHoursId: f.followUpHoursId,
        },
      ),
      // NOTE: The decision setup, drawn on two tabs: the head (engine and classifier) on General, the
      // body (questions and rules) on Questions and rules. One section, since either save writes all
      // of it; the two halves light their own tab's dot.
      decisions: `${decisionsHeadOf(f.observation, customTools?.all ?? null)}\u0000${decisionsBodyOf(f.observation, customTools?.all ?? null)}`,
      // NOTE: The WhatsApp→website-chat redirect (own Save button). widgetInboxId is excluded
      // (server-owned, persisted on provision), so provisioning the widget never lights up this tab's
      // unsaved-changes dot.
      channelRedirect: channelRedirectSnapshot(f.channelRedirect),
      // NOTE: Guardrails (own Save button) — the full config JSON.
      guardrails: JSON.stringify(f.guardrails),
      // NOTE: transferWithSummary + handoff are config of the handoff_to_human tool (Tools tab), saved
      // with the grant set, so they flag the Tools tab's unsaved-changes dot — not Behavior's.
      tools: JSON.stringify({
        grants: canonicalGrants(written.filter((g) => g.source !== "RAG")),
        transferWithSummary: guidance.transferWithSummary,
        handoff: { ...f.handoff, instructions: guidance.handoffInstructions },
        kanbanInstructions: guidance.kanbanInstructions,
        kanbanRequireBasis: guidance.kanbanRequireBasis,
        customAttributeInstructions: guidance.customAttributeInstructions,
        labelInstructions: guidance.labelInstructions,
        protectedLabels: f.protectedLabels,
        allowedLabels: f.allowedLabels,
        outsideAllowedLabels: f.outsideAllowedLabels,
        labelRemoval: f.labelRemoval,
        writableAttributes: serializeWritableAttributes(f.writableAttributes),
        updateKanbanTaskInstructions: guidance.updateKanbanTaskInstructions,
        toolPreconditions: f.toolPreconditions,
        choiceCheck: f.choiceCheck,
        crossInboxCase: guidance.crossInboxCase,
        sendImage: guidance.sendImage,
        resolveConversation: guidance.resolveConversation,
        conversationPriority: {
          instructions: guidance.conversationPriority.instructions,
          allowed: serializeAllowedPriorities(
            guidance.conversationPriority.allowed,
          ),
        },
      }),
      // NOTE: The grant set and the reviewer model, the two halves the Knowledge save writes.
      knowledge: JSON.stringify({
        grants: canonicalGrants(f.grants.filter((g) => g.source === "RAG")),
        review: f.review,
      }),
    };
  };
  const sectionSnap = snapshotOf(formNow);
  // What each section is compared with: the SERVER's copy, read through the same snapshot every
  // render, never a snapshot of the form captured after a save. A save in flight while the operator
  // edits, or switches the engine, changes the form and not the server, so whatever the request did
  // not write stays unsaved; and a save that wrote nothing of a section leaves its dot alone, since
  // the server's copy of it did not move.
  // The server's copy is read once per sync and kept: a reader that derives from the clock (the debug
  // window closing) would otherwise move the baseline between renders with nothing saved.
  const syncedFormRef = useRef<{
    agent: Agent;
    grants: ToolSelectionView["grants"];
    form: SnapForm;
  } | null>(null);
  if (
    syncedForChat &&
    (syncedFormRef.current?.agent !== syncedForChat ||
      syncedFormRef.current.grants !== syncedGrantsRef.current)
  ) {
    syncedFormRef.current = {
      agent: syncedForChat,
      grants: syncedGrantsRef.current,
      form: formOfSynced(syncedForChat, syncedGrantsRef.current),
    };
  }
  // What the SERVER is doing, as opposed to what the form is about to ask it to do. The "recording
  // more than the default" warning reads this one, never the form: a switch flipped off stops
  // recording when the save lands, not when the operator touches it, and a warning that goes quiet
  // on the touch tells them recording stopped while it is still running. It follows every sync,
  // including a save whose answer was kept off an edited form.
  const savedObservability =
    syncedFormRef.current?.form.observability ?? NO_OBSERVABILITY;
  const baseline =
    syncedForChat && syncedFormRef.current
      ? snapshotOf(syncedFormRef.current.form)
      : null;
  const [baseHead = "", baseBody = ""] = (baseline?.decisions ?? "").split(
    "\u0000",
  );
  // Only a watcher draws the setup; an agent flipped to answering keeps the stored pair.
  const decisionsHeadDirty =
    watcher &&
    !!baseline &&
    decisionsHeadOf(observation, customTools?.all ?? null) !== baseHead;
  const decisionsBodyDirty =
    watcher &&
    !!baseline &&
    decisionsBodyOf(observation, customTools?.all ?? null) !== baseBody;
  // The setup edited while the agent is not a watcher: no save writes it, and it is still the operator's.
  const hiddenDecisionsPending =
    !watcher &&
    !!baseline &&
    (decisionsHeadOf(observation, customTools?.all ?? null) !== baseHead ||
      decisionsBodyOf(observation, customTools?.all ?? null) !== baseBody);
  // The form's sections as they stand now, read by a save when its answer lands: it puts the answer
  // into the form only for a section the operator has not touched since the request went out, so an
  // edit made meanwhile is neither overwritten nor read as saved.
  const formSnapRef = useRef(sectionSnap);
  formSnapRef.current = sectionSnap;
  const untouchedSince = (sent: Partial<typeof sectionSnap>): boolean =>
    Object.entries(sent).every(
      ([k, v]) => formSnapRef.current[k as keyof typeof sectionSnap] === v,
    );
  const dirty = {
    general: !!baseline && sectionSnap.general !== baseline.general,
    decisions: decisionsHeadDirty || decisionsBodyDirty,
    behavior: !!baseline && sectionSnap.behavior !== baseline.behavior,
    channelRedirect:
      !!baseline && sectionSnap.channelRedirect !== baseline.channelRedirect,
    guardrails: !!baseline && sectionSnap.guardrails !== baseline.guardrails,
    tools: !!baseline && sectionSnap.tools !== baseline.tools,
    knowledge: !!baseline && sectionSnap.knowledge !== baseline.knowledge,
  };
  // Whether the Tools tab holds grant changes not saved yet: a rule's "Allow" then sends the operator
  // there instead of writing one grant beside a selection nobody confirmed.
  const toolGrantsPending =
    canonicalGrants(savedGrants.filter((g) => g.source !== "RAG")) !==
    canonicalGrants(
      mapGrants(syncedGrantsRef.current).filter((g) => g.source !== "RAG"),
    );
  const anyDirty =
    hiddenDraftsPending ||
    hiddenDecisionsPending ||
    dirty.general ||
    dirty.decisions ||
    dirty.behavior ||
    dirty.channelRedirect ||
    dirty.guardrails ||
    dirty.tools ||
    dirty.knowledge;
  // What holds each section's Save on its own tab, as that tab's bar last reported it (agents#1520).
  const blockedRef = useRef<Partial<Record<TabKey, boolean>>>({});
  // The part of that hold a number out of range makes, with the mode and engine it was judged under:
  // it depends on that tab's draft and on which of its sections are shown, so it still stands for a tab
  // not on screen while those two have not changed, where a rule judged against another tab's draft may not.
  const rangeHeldByTabRef = useRef<
    Partial<Record<TabKey, { held: boolean; under: string }>>
  >({});
  const visibilityKeyRef = useRef("");
  const reportBlockedFor = useMemo(
    () =>
      Object.fromEntries(
        TAB_KEYS.map((key) => [
          key,
          (blocked: boolean, rangeHeld: boolean) => {
            blockedRef.current[key] = blocked;
            rangeHeldByTabRef.current[key] = {
              held: rangeHeld,
              under: visibilityKeyRef.current,
            };
          },
        ]),
      ) as Record<TabKey, (blocked: boolean, rangeHeld: boolean) => void>,
    [],
  );
  const anySaving = saving;
  const sectionDirty = (key: TabKey) =>
    key in dirty ? dirty[key as keyof typeof dirty] : false;
  // The bar every tab draws: the agent's, not the tab's.
  const editorBar: EditorBar = {
    dirty: anyDirty,
    saving: anySaving,
    onSave: () => void saveFromBar(),
    onDiscard: askDiscardAll,
    sectionDirty:
      sectionDirty(tab) || (tab === "general" && decisionsHeadDirty),
    reportBlocked: reportBlockedFor[tab],
  };

  // What the vault holds, for the two credential states the panel below can only see from the list:
  // referenced but not filled yet (created via the MCP credential_create tool, say), and referenced
  // but not there at all (deleted, or a name written over REST/MCP that no resolver matches). Both
  // refresh on any vault change (e.g. the operator fills the secret), so a warning clears without a
  // manual reload.
  const {
    known: knownRefs,
    pending: pendingRefs,
    facts: refFacts,
    pendingEntries,
    unreadableEntries,
  } = useVaultRefs();

  // The tenant's embedding credential ref — a prerequisite for indexing knowledge bases. Loaded once so
  // config health can, when a base needs indexing, point at the real blocker (embedding unconfigured, or
  // its credential still pending) instead of a per-base "index me" that would just fail.
  const [embeddingCredentialRef, setEmbeddingCredentialRef] = useState("");
  // The tenant's Langfuse credential while tracing is on: read every turn, so an entry the current
  // key cannot decrypt is reported here too.
  const [langfuseCredentialRef, setLangfuseCredentialRef] = useState("");
  useEffect(() => {
    let alive = true;
    api.api.v1["tenant-settings"].get().then(({ data }) => {
      if (alive && data) {
        setEmbeddingCredentialRef(data.embedding.credentialRef ?? "");
        setLangfuseCredentialRef(
          data.langfuse.enabled ? (data.langfuse.credentialRef ?? "") : "",
        );
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  // What the guardrail screen actually DID lately, for the panel below; configuration cannot
  // answer it (a retired model id, a rejected parameter, a chronic timeout are valid until the call,
  // and the pass is fail-open). A snapshot retaken on `serverSyncTick`: every successful load
  // (including the stale banner's Reload) and save, and nothing before the first load. It does not
  // follow live traffic, since polling costs a request a minute on every open editor. A failed
  // request clears it and null reads as "nothing to say": under-reporting for a moment is the safe
  // direction, as a stale count invites acting on a number nobody can vouch for.
  const [serverSyncTick, setServerSyncTick] = useState(0);
  const [guardrailHealth, setGuardrailHealth] =
    useState<GuardrailHealthResp | null>(null);
  const guardrailsOn = guardrails.enabled;
  useEffect(() => {
    if (!id || !guardrailsOn || serverSyncTick === 0) {
      setGuardrailHealth(null);
      return;
    }
    let alive = true;
    api.api.v1
      .agents({ id })
      .guardrails.health.get()
      .then(({ data }) => {
        if (!alive) return;
        setGuardrailHealth(data ?? null);
      })
      .catch(() => {
        if (alive) setGuardrailHealth(null);
      });
    return () => {
      alive = false;
    };
  }, [id, guardrailsOn, serverSyncTick]);

  // Google's refusals of this agent's calendar credentials, read from the calls Google answered:
  // same snapshot rule as the guardrail reading above.
  const [googleHealth, setGoogleHealth] = useState<GoogleHealthResp | null>(
    null,
  );
  useEffect(() => {
    if (!id || serverSyncTick === 0) {
      setGoogleHealth(null);
      return;
    }
    let alive = true;
    api.api.v1
      .agents({ id })
      ["google-health"].get()
      .then(({ data }) => {
        if (alive) setGoogleHealth(data ?? null);
      })
      .catch(() => {
        if (alive) setGoogleHealth(null);
      });
    return () => {
      alive = false;
    };
  }, [id, serverSyncTick]);

  // Chatwoot's OWN out-of-hours reply, on the inboxes this agent is bound to. Same snapshot rule as
  // the reading above, and live on the server rather than read off the inbox mirror: the mirror is
  // only as fresh as the last time somebody pressed Sync, so a mirrored copy would keep warning
  // about a reply that was switched off weeks ago and there would be nowhere on this page to clear
  // it. An unreachable Chatwoot comes back as an empty list, which is silence.
  //
  // NOT gated on this agent's own away message being on, because the collision does not need it: an
  // agent with nothing to say out of hours still answers through the closure Chatwoot just announced.
  const [outOfOfficeInboxes, setOutOfOfficeInboxes] = useState<
    { id: string; name: string }[]
  >([]);
  useEffect(() => {
    if (!id || serverSyncTick === 0) {
      setOutOfOfficeInboxes([]);
      return;
    }
    let alive = true;
    api.api.v1
      .agents({ id })
      .inboxes["out-of-office"].get()
      .then(({ data }) => {
        if (alive) setOutOfOfficeInboxes(data?.inboxes ?? []);
      })
      .catch(() => {
        if (alive) setOutOfOfficeInboxes([]);
      });
    return () => {
      alive = false;
    };
  }, [id, serverSyncTick]);

  // What every call sends before the history (instructions, runtime additions, each tool), for the
  // line under the instructions and the numbers on the Tools and Knowledge tabs. Measured on the grant
  // set as it stands on screen, so a tool or a knowledge switch shows its cost before the save; retaken
  // on every sync and catalog re-read too, since a saved tool definition changes what it measures.
  const [callFloor, setCallFloor] = useState<CallFloor | null>(null);
  const draftGrantsKey = canonicalGrants(savedGrants);
  const draftGrantsRef = useRef(savedGrants);
  draftGrantsRef.current = savedGrants;
  // The settings and the mode too: a tool's schema reads the settings (handoff instructions, writable
  // contact fields), and an observer, or one deciding by rules, is measured as one. The observation
  // block is the form's whole, engine included, where a Behavior save keeps the stored decision setup.
  // Observability shapes no tool and arms a clock of its own, so it goes as saved: a switch there is
  // not an edit of the floor, and must not cost a request.
  const draftSettings: Record<string, unknown> = {
    ...buildToolsSettings(buildSettings()).toolsSettings,
    ...monitoringPatch(
      observation,
      agentMode === "monitoring",
      customTools?.all ?? null,
    ),
  };
  delete draftSettings.observability;
  const draftSettingsKey = JSON.stringify(draftSettings);
  const draftSettingsRef = useRef(draftSettings);
  draftSettingsRef.current = draftSettings;
  const measuredSyncRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: draftGrantsKey and draftSettingsKey stand for the draft (read through the refs, compared by content); catalogTick is a refetch trigger — a tool definition saved in its modal changes what the floor measures.
  useEffect(() => {
    // A voice agent makes no model call of its own (its engine reads the instructions and the tools),
    // so it has no floor to show: nothing is measured, and every number stays absent.
    if (!id || serverSyncTick === 0 || voiceAgent) {
      setCallFloor(null);
      return;
    }
    let alive = true;
    const measure = () =>
      api.api.v1
        .agents({ id })
        ["call-floor"].post({
          grants: draftGrantsRef.current,
          settings: draftSettingsRef.current,
          mode: agentMode,
        })
        .then(({ data }) => {
          if (alive)
            setCallFloor((data?.floor as CallFloor | undefined) ?? null);
        })
        .catch(() => {
          if (alive) setCallFloor(null);
        });
    // A load or a sync is measured at once, as the page's other reads are; an edit waits, so a burst
    // of clicks is one request and the number lands once the operator stops toggling.
    const syncKey = `${id}:${serverSyncTick}:${catalogTick}`;
    if (measuredSyncRef.current !== syncKey) {
      measuredSyncRef.current = syncKey;
      measure();
      return () => {
        alive = false;
      };
    }
    const timer = setTimeout(measure, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [
    id,
    serverSyncTick,
    catalogTick,
    draftGrantsKey,
    draftSettingsKey,
    agentMode,
  ]);

  // Live config-health: a feature on without its credential, or naming one whose secret is not
  // filled in (pending); each issue deep-links to its tab or the vault fill modal. Messages by issue.key:
  // t('editor.configIssue.model', 'The model has no API key set, so the agent cannot reply.')
  // t('editor.configIssue.modelNotRunnable', 'Choose a provider, a model and an API key for the agent to reply.')
  // t('editor.configIssue.modelNoEndpoint', 'This model needs a base URL and has none, so it cannot be reached and the agent cannot reply.')
  // t('editor.configIssue.modelBadEndpoint', 'The model\'s base URL is not an http(s) address, so every request goes nowhere and the agent cannot reply.')
  // t('editor.configIssue.stt', 'Voice transcription is on but has no API key set.')
  // t('editor.configIssue.tts', 'Audio replies are on but have no API key set.')
  // t('editor.configIssue.ttsNormalize', 'The speech rewrite is on but its model configuration cannot run, so replies will be spoken without it. Check its provider, model, key and endpoint.')
  // t('editor.configIssuePending.ttsNormalize', 'The speech-rewrite credential is referenced but not filled in yet.')
  // t('editor.configIssue.ttsFallback', 'A fallback voice is set on another provider with no API key of its own, so it cannot take a reply the main voice drops.')
  // t('editor.configIssuePending.ttsFallback', 'The fallback-voice credential is referenced but not filled in yet, so the fallback voice cannot take a reply.')
  // t('editor.configIssue.memoryModel', 'A separate model is set for attendance summaries but its configuration cannot run, so attendances that end will not be summarized and the contact keeps no memory of them. Check its provider, model, key and endpoint.')
  // t('editor.configIssue.modelFallback', 'A fallback provider is set but its configuration cannot run, so a turn the primary provider drops is still lost. Check its provider, model, key and endpoint.')
  // t('editor.configIssuePending.memoryModel', 'The summary-model credential is referenced but not filled in yet, so attendances that end are not summarized.')
  // t('editor.configIssuePending.modelFallback', 'The fallback-provider credential is referenced but not filled in yet, so the fallback cannot take a turn.')
  // t('editor.configIssue.vision', 'Image/document reading is on but has no API key set.')
  // t('editor.configIssue.decisions', 'This agent decides with questions and rules, but its classifier has no API key set, so it decides nothing.')
  // t('editor.configIssueDecisionsRuleNotGranted', 'This agent is not allowed to use {{tools}}, so the rules that run it do not run. Allow it on the Tools tab, or point those rules at another tool.')
  // t('editor.configIssue.guardrails', 'Guardrails are on but have no API key set, so no check can run: messages go out unscreened, unless “When a check cannot run” is set to hold them.')
  // t('editor.configIssue.guardrailsNoEndpoint', 'The guardrails chat model is OpenAI-compatible and has no base URL, so the checks that run on it cannot reach it and do not run.')
  // t('editor.configIssue.guardrailsBadEndpoint', 'The guardrails chat model\'s base URL is not an http(s) address, so the checks that run on it cannot reach it and do not run.')
  // t('editor.configIssue.turnReview', 'Turn review is on but the guardrails chat model it runs on has no API key set, so the reviewer checks no step (your rules still run): calls run and replies go out without its review, unless “When a check cannot run” is set to hold them.')
  // t('editor.configIssuePending.turnReview', 'The guardrails chat model\'s credential, which turn review runs on, is referenced but not filled in yet, so the reviewer checks no step (your rules still run).')
  // t('editor.configIssueUnresolved.turnReview', 'The guardrails chat model\'s credential, which turn review runs on, no longer exists, so the reviewer checks no step (your rules still run).')
  // t('editor.configIssueWrongKind.turnReview', 'The guardrails chat model\'s credential, which turn review runs on, is a type that cannot be used as an API key, so the reviewer checks no step (your rules still run). Pick a credential that holds a single key.')
  // t('editor.configIssue.groundingKey', 'Factual grounding is on and runs on the guardrails chat model, which has no API key set, so no reply is checked against the sources: replies go out unchecked, or go to the team instead when “When a check cannot run” is set to hold them.')
  // t('editor.configIssuePending.groundingKey', 'The guardrails chat model\'s credential, which factual grounding runs on, is referenced but not filled in yet, so no reply is checked against the sources.')
  // t('editor.configIssueUnresolved.groundingKey', 'The guardrails chat model\'s credential, which factual grounding runs on, no longer exists, so no reply is checked against the sources.')
  // t('editor.configIssueWrongKind.groundingKey', 'The guardrails chat model\'s credential, which factual grounding runs on, is a type that cannot be used as an API key, so no reply is checked against the sources. Pick a credential that holds a single key.')
  // t('editor.configIssuePending.guardrails', 'The guardrails credential is referenced but not filled in yet, so no check can run: messages go out unscreened, unless “When a check cannot run” is set to hold them.')
  // t('editor.configIssueUnresolved.guardrails', 'The guardrails credential no longer exists, so no check can run: messages go out unscreened, unless “When a check cannot run” is set to hold them.')
  // t('editor.configIssueGuardrailsFailing', "Guardrails are on, but {{failures}} of the Checks could not run in the last {{hours}} hours (the most recent {{when}}). A check that could not run judged nothing: the message went on unchecked, or was held if “When a check cannot run” is set to hold. Check “Guardrails model”, “Base URL” and “API key”.")
  // t('editor.configIssueGuardrailsFailingCause', "Guardrails are on, but {{failures}} of the Checks could not run in the last {{hours}} hours (the most recent {{when}}). A check that could not run judged nothing: the message went on unchecked, or was held if “When a check cannot run” is set to hold. The last one said: {{error}}")
  // t('editor.configIssuePending.model', 'The model credential is referenced but not filled in yet.')
  // t('editor.configIssuePending.stt', 'The transcription credential is referenced but not filled in yet.')
  // t('editor.configIssuePending.tts', 'The audio-reply credential is referenced but not filled in yet.')
  // t('editor.configIssuePending.vision', 'The image-reading credential is referenced but not filled in yet.')
  // t('editor.configIssuePending.decisions', 'The classifier\'s API key is referenced but not filled in yet, so this agent decides nothing.')
  // t('editor.configIssuePending.contactAuth', 'The contact-authorization credential is referenced but not filled in yet, so the check fails and the agent stays silent.')
  // t('editor.configIssueUnresolved.contactAuth', 'The contact-authorization credential no longer exists, so the check fails and the agent stays silent.')
  // t('editor.configIssue.contactAuthUnlockHandoff', 'The access-code unlock and the handoff cancel each other out: the first refusal opens the conversation and assigns it, and a conversation that is open is no longer the AI\'s, so the code the customer sends next never reaches the check. Turn the handoff off to let contacts unlock themselves, or stop sending the message text if a human should take every refused conversation.')
  // t('editor.configIssue.contactAuthSilentRefusal', 'A refused contact is left with nothing: no message is sent and the conversation is not opened for anyone, so their message goes unanswered and only a private note records it. Write the refusal message, or turn on the handoff to humans.')
  // t('editor.configIssue.contactAuthNoUrl', 'The authorization check is on but has no endpoint to ask. Without one it fails on every message and the agent stops answering anyone. Fill in the endpoint URL, let a rule decide alone, or turn the check off.')
  // t('editor.configIssue.embedding', 'A knowledge base needs indexing, but the tenant embedding is not configured.')
  // t('editor.configIssuePending.embedding', 'A knowledge base needs indexing, but the embedding credential is not filled in yet.')
  // t('editor.configIssue.redirect', 'Redirect is on but a WhatsApp or website-chat inbox is not set, so it will not run.')
  // t('editor.configIssueUnresolved.model', 'The model credential no longer exists, so the agent cannot reply. Pick another one.')
  // t('editor.configIssueUnresolved.stt', 'The transcription credential no longer exists, so voice messages are not transcribed.')
  // t('editor.configIssueUnresolved.tts', 'The audio-reply credential no longer exists, so replies are sent as text.')
  // t('editor.configIssueUnresolved.ttsNormalize', 'The speech-rewrite credential no longer exists, so replies are spoken without the rewrite.')
  // t('editor.configIssueUnresolved.ttsFallback', 'The fallback-voice credential no longer exists, so the fallback voice cannot take a reply.')
  // t('editor.configIssueUnresolved.memoryModel', 'The summary-model credential no longer exists, so attendances that end are not summarized.')
  // t('editor.configIssueUnresolved.modelFallback', 'The fallback-provider credential no longer exists, so the fallback cannot take a turn.')
  // t('editor.configIssue.suggestionReviewModel', 'A separate model is set for the suggestion reviewer but its configuration cannot run, so the agent\'s knowledge suggestions reach the approval queue unreviewed. Check its provider, model, key and endpoint.')
  // t('editor.configIssuePending.suggestionReviewModel', 'The suggestion-reviewer credential is referenced but not filled in yet, so knowledge suggestions reach the queue unreviewed.')
  // t('editor.configIssueUnresolved.suggestionReviewModel', 'The suggestion-reviewer credential no longer exists, so knowledge suggestions reach the queue unreviewed.')
  // t('editor.configIssueWrongKind.suggestionReviewModel', 'The suggestion-reviewer credential is a type that cannot be used as an API key, so knowledge suggestions reach the queue unreviewed. Pick a credential that holds a single key.')
  // t('editor.configIssue.choiceCheckModel', 'A separate model is set for the choice check but its configuration cannot run, so every tool that requires the customer\'s choice is refused. Check its provider, model, key and endpoint.')
  // t('editor.configIssuePending.choiceCheckModel', 'The choice-check credential is referenced but not filled in yet, so every tool that requires the customer\'s choice is refused.')
  // t('editor.configIssueUnresolved.choiceCheckModel', 'The choice-check credential no longer exists, so every tool that requires the customer\'s choice is refused.')
  // t('editor.configIssueWrongKind.choiceCheckModel', 'The choice-check credential is a type that cannot be used as an API key, so every tool that requires the customer\'s choice is refused. Pick a credential that holds a single key.')
  // t('editor.configIssue.followUpModel', 'A separate model is set for the follow-ups but its configuration cannot run, so no follow-up is sent. Check its provider, model, key and endpoint.')
  // t('editor.configIssuePending.followUpModel', 'The follow-up model credential is referenced but not filled in yet, so no follow-up is sent.')
  // t('editor.configIssueUnresolved.followUpModel', 'The follow-up model credential no longer exists, so no follow-up is sent.')
  // t('editor.configIssueWrongKind.followUpModel', 'The follow-up model credential is a type that cannot be used as an API key, so no follow-up is sent. Pick a credential that holds a single key.')
  // t('editor.configIssueUnresolved.vision', 'The image-reading credential no longer exists, so images and documents are not read.')
  // t('editor.configIssueUnresolved.decisions', 'The classifier\'s API key no longer exists, so this agent decides nothing.')
  // t('editor.configIssueUnresolved.embedding', 'A knowledge base needs indexing, but the embedding credential no longer exists.')
  // NOTE: The entry is filled and the current encryption key cannot read it (a key rotation that
  // skipped it): the same consequence as a missing one, and the fix is to enter its secret again.
  // t('editor.configIssueUndecryptable.choiceCheckModel', 'The choice-check credential cannot be read with the current encryption key, so every tool that requires the customer\'s choice is refused. Enter its secret again.')
  // t('editor.configIssueUndecryptable.contactAuth', 'The contact-authorization credential cannot be read with the current encryption key, so the check fails and the agent stays silent. Enter its secret again.')
  // t('editor.configIssueUndecryptable.decisions', 'The classifier\'s API key cannot be read with the current encryption key, so this agent decides nothing. Enter its secret again.')
  // t('editor.configIssueUndecryptable.embedding', 'A knowledge base needs indexing, but the embedding credential cannot be read with the current encryption key. Enter its secret again.')
  // t('editor.configIssueUndecryptable.followUpModel', 'The follow-up model credential cannot be read with the current encryption key, so no follow-up is sent. Enter its secret again.')
  // t('editor.configIssueUndecryptable.groundingKey', 'The guardrails chat model\'s credential, which factual grounding runs on, cannot be read with the current encryption key, so no reply is checked against the sources. Enter its secret again.')
  // t('editor.configIssueUndecryptable.guardrails', 'The guardrails credential cannot be read with the current encryption key, so no check can run: messages go out unscreened, unless “When a check cannot run” is set to hold them. Enter its secret again.')
  // t('editor.configIssueUndecryptable.memoryModel', 'The summary-model credential cannot be read with the current encryption key, so attendances that end are not summarized. Enter its secret again.')
  // t('editor.configIssueUndecryptable.model', 'The model credential cannot be read with the current encryption key, so the agent cannot reply. Enter its secret again.')
  // t('editor.configIssueUndecryptable.modelFallback', 'The fallback-provider credential cannot be read with the current encryption key, so the fallback cannot take a turn. Enter its secret again.')
  // t('editor.configIssueUndecryptable.stt', 'The transcription credential cannot be read with the current encryption key, so voice messages are not transcribed. Enter its secret again.')
  // t('editor.configIssueUndecryptable.suggestionReviewModel', 'The suggestion-reviewer credential cannot be read with the current encryption key, so knowledge suggestions reach the queue unreviewed. Enter its secret again.')
  // t('editor.configIssueUndecryptable.tts', 'The audio-reply credential cannot be read with the current encryption key, so replies are sent as text. Enter its secret again.')
  // t('editor.configIssueUndecryptable.ttsFallback', 'The fallback-voice credential cannot be read with the current encryption key, so the fallback voice cannot take a reply. Enter its secret again.')
  // t('editor.configIssueUndecryptable.ttsNormalize', 'The speech-rewrite credential cannot be read with the current encryption key, so replies are spoken without the rewrite. Enter its secret again.')
  // t('editor.configIssueUndecryptable.turnReview', 'The guardrails chat model\'s credential, which turn review runs on, cannot be read with the current encryption key, so the reviewer checks no step (your rules still run). Enter its secret again.')
  // t('editor.configIssueUndecryptable.vision', 'The image-reading credential cannot be read with the current encryption key, so images and documents are not read. Enter its secret again.')
  // t('editor.configIssueUndecryptable.langfuse', 'The Langfuse credential cannot be read with the current encryption key, so turns are not traced. Enter its secret again.')
  // t('editor.configIssueUndecryptable.mcpCredential', 'The credential of the MCP connection “{{name}}” cannot be read with the current encryption key, so its tools answer that the connection is unavailable. Enter its secret again.')
  // t('editor.configIssueWatcherModelUndecryptable', 'The model credential cannot be read with the current encryption key, so this agent cannot analyze the conversations it observes. Enter its secret again.')
  // NOTE: The fourth verdict: the entry is filled but its TYPE cannot serve the field. Each sentence names
  // its feature's consequence and ends in the fix, "this key belongs somewhere else".
  // t('editor.configIssueWrongKind.model', 'The model credential is a type that cannot be used as an API key, so the agent cannot reply. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.stt', 'The transcription credential is a type that cannot be used as an API key, so voice messages are not transcribed. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.tts', 'The audio-reply credential is a type that cannot be used as an API key, so replies are sent as text. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.ttsNormalize', 'The speech-rewrite credential is a type that cannot be used as an API key, so replies are spoken without the rewrite. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.ttsFallback', 'The fallback-voice credential is a type that cannot be used as an API key, so the fallback voice cannot take a reply. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.memoryModel', 'The summary-model credential is a type that cannot be used as an API key, so attendances that end are not summarized. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.modelFallback', 'The fallback-provider credential is a type that cannot be used as an API key, so the fallback cannot take a turn. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.vision', 'The image-reading credential is a type that cannot be used as an API key, so images and documents are not read. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.decisions', 'The classifier\'s credential is a type that cannot be used as an API key, so this agent decides nothing. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.guardrails', 'The guardrails credential is a type that cannot be used as an API key, so no check can run: messages go out unscreened, unless “When a check cannot run” is set to hold them. Pick a credential that holds a single key.')
  // t('editor.configIssueWrongKind.embedding', 'A knowledge base needs indexing, but the embedding credential is a type that cannot be used as an API key. Pick a credential that holds a single key.')
  // NOTE: The contact-authorization gate also accepts a connected account, so its sentence refuses the
  // opposite case: a credential this product only reads internally and never sends out.
  // t('editor.configIssueWrongKind.contactAuth', 'The contact-authorization credential is a type this product never sends to another service, so the check fails and the agent stays silent. Pick a credential that can authenticate a request.')
  // Knowledge bases this agent uses (its RAG grant) that still have documents awaiting indexing —
  // surfaced as a config warning so a freshly-imported agent flags "index me" right in the editor.
  const ragGrant = grants.find((g) => g.source === "RAG");
  const selectedKbIds = new Set(ragGrant?.knowledgeBaseIds ?? []);
  const knowledgeBasesNeedingIndex = (catalog?.knowledgeBases ?? [])
    .filter((k) => selectedKbIds.has(k.id) && k.unindexedCount > 0)
    .map((k) => ({ id: k.id, name: k.name }));
  // The agent's model as STORED, what runs now: the config warnings describe it. What a tab's hold
  // judges against is `modelAfterSave` below.
  const savedModel = syncedAgentRef.current
    ? readModelState(syncedAgentRef.current)
    : model;
  const savedModelBaseUrl =
    vaultBaseUrl(savedModel.credentialRef) ?? savedModel.baseURL;
  // The model the editor's Save writes (agents#1520): the bar saves every section together, General
  // first, so the other tabs judge their overrides against General's draft. On questions and rules
  // no save writes the chat model, and the stored one is the one that stays. A running save that does
  // not write General, or has written it, judges against the stored model, not an edit made since.
  // "stored" while a running save does not (or no longer) write General.
  const barModelRef = useRef<"draft" | "stored" | null>(null);
  const draftModelSaves = !decides && barModelRef.current !== "stored";
  const modelAfterSave = draftModelSaves ? model : savedModel;
  const modelAfterSaveBaseUrl = !draftModelSaves
    ? savedModelBaseUrl
    : (modelCredBaseUrl ?? model.baseURL);
  // What a tab's hold reads from outside it (the engine and mode as edited, the model this save
  // writes), as it stood when the tab was last drawn. A hold judged under other values is judged again
  // before the save trusts it (agents#1520).
  // The vault's answers count too, by how many have arrived (a new lookup function each time), not by
  // what they say about the fields being edited: a credential's endpoint resolved after its tab was
  // left can hold that tab, and only the arrival, not every edit, should send a save back to check.
  const vaultAnswersRef = useRef({ lookup: vaultBaseUrl, n: 0 });
  if (vaultAnswersRef.current.lookup !== vaultBaseUrl)
    vaultAnswersRef.current = {
      lookup: vaultBaseUrl,
      n: vaultAnswersRef.current.n + 1,
    };
  const crossTabKey = JSON.stringify([
    engine,
    agentMode,
    modelAfterSave,
    modelAfterSaveBaseUrl,
    vaultAnswersRef.current.n,
  ]);
  const drawnWithRef = useRef<Partial<Record<TabKey, string>>>({});
  drawnWithRef.current[tab] = crossTabKey;
  visibilityKeyRef.current = JSON.stringify([engine, agentMode]);
  // The tab on screen is judged under the current mode on every render; its bar reports only when its
  // verdict changes, so the mode its last report carries is brought up to date here, after the bar's.
  useEffect(() => {
    const report = rangeHeldByTabRef.current[tab];
    if (report) report.under = visibilityKeyRef.current;
  });
  // The summariser override is judged on the STORED bag (see `settings` on the input), so the
  // credential whose endpoint outranks it has to be the stored one too. Reading the form's instead
  // would judge a saved configuration against a credential the row does not name.
  const savedMemoryCredBaseUrl = vaultBaseUrl(
    readMemoryConfig(syncedAgentRef.current?.settings).compaction
      .credentialRef ?? "",
  );
  // Same rule, same reason: the fallback is judged on the STORED bag, so its endpoint has to come
  // from the credential the row names rather than from the one the form is holding.
  const savedModelFallbackCredBaseUrl = vaultBaseUrl(
    readModelFallbackConfig(syncedAgentRef.current?.settings).credentialRef ??
      "",
  );
  // The tools a Decisions rule may run, AS SAVED (what the engine checks): the rule cards and the
  // warning about a rule the agent cannot run read the same set.
  const rulesGranted = catalog
    ? new Set([
        ...nativeToolsGranted(
          syncedGrantsRef.current,
          catalog.native.map((n) => n.name),
        ),
        ...(customTools?.granted ?? []),
      ])
    : null;
  // The MCP connections the saved grants dial, with their credential refs, as the turn reads them
  // (loadToolSelections): enabled, with at least one tool selected.
  const grantedMcpConnections = syncedGrants.flatMap((g) => {
    if (g.source !== "MCP" || g.enabledTools.length === 0) return [];
    const conn = catalog?.mcpConnections.find(
      (m) => m.id === g.mcpServerConnectionId,
    );
    return conn?.enabled && conn.credentialRef
      ? [{ name: conn.name, credentialRef: conn.credentialRef }]
      : [];
  });
  const allConfigIssues = computeConfigIssues({
    // NOTE: Saved, with the engine as the editor shows it: what depends on the engine (the chat
    // model's warnings, the classifier's key) follows the card, like the "to save" line.
    settings: withDraftEngine(
      syncedAgentRef.current?.settings,
      observation,
      watcher,
    ),
    // NOTE: Saved, like the settings above. Absent only before the first load lands, and nothing that
    // reads it can be non-empty that early.
    agentEnabled: syncedAgentRef.current?.enabled ?? true,
    modelProvider: model.provider,
    modelCredentialRef: model.credentialRef,
    // NOTE: The endpoint as the runtime would resolve it: the credential's own base URL outranks the
    // typed field. Read off the form rather than the row, like the pair above it — this half of
    // General is what the tab is about to save.
    modelBaseURL: modelCredBaseUrl ?? model.baseURL,
    // NOTE: The bag this tab would SAVE, so the runnability check judges what is about to be stored
    // rather than a reconstruction of it. Built by the same function the save uses, which is what
    // keeps the two from drifting.
    modelConfig: buildModelConfig(),
    sttEnabled: stt.enabled,
    sttCredentialRef: stt.credentialRef,
    ttsMode: tts.mode,
    ttsCredentialRef: tts.credentialRef,
    savedModelProvider: savedModel.provider,
    savedModelBaseURL: savedModelBaseUrl,
    savedModelCredentialRef: savedModel.credentialRef,
    savedMemoryCredentialBaseURL: savedMemoryCredBaseUrl,
    savedSuggestionReviewCredentialBaseURL: vaultBaseUrl(
      suggestionReviewToForm(syncedAgentRef.current?.settings).credentialRef,
    ),
    savedModelFallbackCredentialBaseURL: savedModelFallbackCredBaseUrl,
    savedChoiceCheckCredentialBaseURL: vaultBaseUrl(
      choiceCheckToForm(syncedAgentRef.current?.settings).credentialRef,
    ),
    savedFollowUpModelCredentialBaseURL: vaultBaseUrl(
      followUpModelToForm(syncedAgentRef.current?.settings).credentialRef,
    ),
    ttsNormalize: tts.normalize,
    ttsNormalizeProvider: tts.normalizeProvider,
    ttsNormalizeModel: tts.normalizeModel,
    ttsNormalizeCredentialRef: tts.normalizeCredentialRef,
    ttsNormalizeBaseURL: ttsNormalizeCredBaseUrl ?? tts.normalizeBaseURL,
    ttsProvider: tts.provider,
    ttsFallbackProvider: tts.fallbackProvider,
    ttsFallbackCredentialRef: tts.fallbackCredentialRef,
    visionEnabled: vision.enabled,
    visionCredentialRef: vision.credentialRef,
    contactAuthEnabled: contactAuth.enabled,
    agentMonitoring: agentMode === "monitoring",
    contactAuthUrl: contactAuth.url,
    contactAuthRuleOnly:
      contactAuth.ruleConditions.length > 0 && !contactAuth.endpointEnabled,
    contactAuthCredentialRef: contactAuth.credentialRef,
    contactAuthIncludeMessageText: contactAuth.includeMessageText,
    contactAuthHandoffEnabled: contactAuth.handoffEnabled,
    contactAuthDenyMessage: contactAuth.denyMessage,
    ...guardrailsHealthInput(guardrails, {
      parent: vaultBaseUrl(guardrails.credentialRef ?? ""),
      own: vaultBaseUrl(guardrails.factualGrounding.credentialRef ?? ""),
    }),
    guardrailsFailures: guardrailHealth?.failures,
    guardrailsLastFailureAt: guardrailHealth?.lastAt,
    pendingRefs,
    knownRefs,
    refFacts,
    knowledgeBasesNeedingIndex,
    embeddingCredentialRef,
    langfuseCredentialRef,
    mcpConnections: grantedMcpConnections,
    googleCredentialIssues: googleHealth?.issues,
    redirectEnabled: channelRedirect.enabled,
    redirectEntryInboxId: channelRedirect.entryInboxId,
    redirectWidgetInboxId: channelRedirect.widgetInboxId,
    outOfOfficeInboxes,
    // NOTE: The SAVED schedule, next to the saved settings above and for the same reason: the panel
    // describes the row, and a schedule picked but not saved gates nothing yet.
    savedSchedule: scheduleOf(hours, syncedAgentRef.current?.businessHoursId),
    decisionsGrantedTools: rulesGranted,
  });
  // Worst first (`worstFirst`): what stops the agent reads above what only weakens it.
  const configIssues = worstFirst(
    voiceAgent
      ? allConfigIssues.filter((issue) => VOICE_AGENT_ISSUES.has(issue.key))
      : watcher
        ? allConfigIssues.filter((issue) => watcherCanActOn(issue, engine))
        : allConfigIssues,
  );

  // The button says what it opens: the model card or a key picker where the warning is about one, and
  // the generic "Fix" only for the rest.
  function issueActionLabel(issue: (typeof configIssues)[number]): string {
    if (issue.key === "knowledge") return t("editor.indexKnowledge", "Index");
    if (issue.pending) return t("editor.fillCredential", "Fill");
    if (issue.undecryptable)
      return t("editor.reenterCredential", "Enter again");
    if (MODEL_SETUP_ISSUES.has(issue.key))
      return t("editor.goToModelSetup", "Set up the model");
    if (KEY_ISSUES.has(issue.key))
      return t("editor.goToKeyPicker", "Choose a key");
    return t("editor.goToIssue", "Fix");
  }

  // Deep-link to a config issue. For a PENDING credential the fix lives in the vault, so jump to the
  // vault list with the fill modal pre-opened (?fill=<id>). Otherwise switch to the issue's tab
  // (URL-driven) carrying a focus marker; the effect below scrolls to the section + highlights it.
  function goToIssue(issue: (typeof configIssues)[number]) {
    // NOTE: A knowledge issue is not a credential fix: open the base's documents modal so the operator can
    // index the imported documents.
    if (
      issue.key === "knowledge" &&
      issue.knowledgeBaseId &&
      issue.knowledgeBaseName
    ) {
      knowledgeManager.openDocs({
        id: issue.knowledgeBaseId,
        name: issue.knowledgeBaseName,
      });
      return;
    }
    if (issue.pending && issue.vaultId) {
      // Fill the pending credential in-place (modal on the editor) rather than jumping to the vault
      // page. Fall back to the vault deeplink only if the entry isn't in the loaded list.
      const entry = pendingEntries.find((e) => e.id === issue.vaultId);
      if (entry) {
        fillCredModal.open(entry);
      } else {
        navigate(`/resources/vault?fill=${issue.vaultId}`);
      }
      return;
    }
    if (issue.undecryptable && issue.vaultId) {
      // The entry to fix, not the field: its secret is taken again in place, in the same form a
      // pending one is filled in.
      const entry = unreadableEntries.find((e) => e.id === issue.vaultId);
      if (entry) {
        fillCredModal.open(entry);
      } else {
        navigate(`/resources/vault?fill=${issue.vaultId}`);
      }
      return;
    }
    if (issue.key === "embedding") {
      // NOTE: Embedding not configured (the pending case is handled by the vault-fill branch above): the fix
      // lives in the tenant's Advanced settings.
      navigate("/resources/advanced");
      return;
    }
    goToEditorTarget({
      tab: issue.tab as EditorTab,
      sectionId: issue.sectionId,
    });
  }

  // Switch to a tab carrying the focus marker the effect below reads to scroll to the section and
  // highlight it. One function, because a config-health warning and a refusal are the same act from
  // here: both hold a place in this editor and have to take the operator to it. Like a tab click it
  // is no history entry (agents#1647), so the marker is page state, not router state.
  function goToEditorTarget(target: {
    tab: EditorTab;
    sectionId?: string;
  }): void {
    openTab(target.tab as TabKey);
    if (target.sectionId) {
      focusSeq.current += 1;
      setFocusRequest({
        section: target.sectionId,
        key: `target:${focusSeq.current}`,
      });
    }
  }

  // The sentence for one warning, from the shared renderer (modules/agents/config-health-message.ts)
  // so the console and the API answer with the same words: "referenced but not filled in",
  // "referenced but gone" and "no credential set" differ because the operator's next move differs.
  // What stays here is what only this reader has (the live `t`, the operator's language for the
  // relative timestamp, the guardrail-health snapshot), out of the JSX so the lint suppression sits
  // on the t() call.
  function issueMessage(issue: (typeof configIssues)[number]): string {
    return configIssueMessage(issue, {
      translate: (key, defaultValue, params) =>
        // biome-ignore lint/plugin/no-dynamic-i18n-key: issue keys registered via magic comments above computeConfigIssues
        t(key as never, { defaultValue, ...(params ?? {}) }),
      guardrailWindowHours: guardrailHealth?.windowHours ?? 24,
      guardrailLastError: guardrailHealth?.lastError ?? "",
      formatWhen: (iso) => formatRelativeTime(iso, i18n.language),
      formatDate: (iso) => new Date(iso).toLocaleDateString(i18n.language),
      watcher,
    });
  }

  // The write boundary refuses a settings bag whose operator prose is over its cap. A save that
  // fires several calls (tools = grants PUT then agent PATCH) would otherwise persist the first and
  // fail the second, leaving the grants saved, the toast saying it failed, and the local state stale.
  // Same walker and same comparison the server runs — against the last-synced bag, so a value stored
  // before the caps is not what stops a save that never touched it.
  function settingsTextError(bag: unknown, stored: unknown): string | null {
    const over = collectOversizedTextChanges(bag, stored)[0];
    if (!over) return null;
    return t(
      "editor.settingsTextTooLong",
      "The text in {{field}} is too long: {{len}} characters (limit {{max}}).",
      { field: over.path, len: over.length, max: over.max },
    );
  }

  // The same shape as settingsTextError and for the same reason, on the one list this tab sends that
  // has a ceiling: the grants PUT goes first, so a PATCH refused for an over-ceiling guard would
  // leave `set_labels` ENABLED with the protection the operator typed not stored. Counted the way
  // the reader counts it, and compared against the stored list so a stored over-ceiling value does
  // not block a save that never touched it.
  function protectedLabelsError(
    next: string[],
    stored: unknown,
  ): string | null {
    if (new Set(next).size <= PROTECTED_LABELS_MAX) return null;
    const before = (stored as Record<string, Record<string, unknown>> | null)
      ?.setLabels?.protected;
    if (
      Array.isArray(before) &&
      JSON.stringify(before) === JSON.stringify(next)
    )
      return null;
    return t(
      "editor.protectedLabelsTooMany",
      "Labels off limits takes at most {{max}} labels.",
      { max: PROTECTED_LABELS_MAX },
    );
  }

  // A close label the guard also fences off: the PATCH refuses it, and it goes out after the grants.
  function resolveLabelsClashError(clash: string[]): string | null {
    if (clash.length === 0) return null;
    return t(
      "editor.resolveLabelsProtected",
      "Labels on close cannot hold a label off limits to set_labels: {{labels}}.",
      { labels: clash.join(", ") },
    );
  }

  // The allowed list, refused before the save by the same rule as the guard above.
  function allowedLabelsError(next: string[], stored: unknown): string | null {
    if (new Set(next).size <= ALLOWED_LABELS_MAX) return null;
    const before = (stored as Record<string, Record<string, unknown>> | null)
      ?.setLabels?.allowed;
    if (
      Array.isArray(before) &&
      JSON.stringify(before) === JSON.stringify(next)
    )
      return null;
    return t(
      "editor.allowedLabelsTooMany",
      "Labels it may add takes at most {{max}} labels.",
      { max: ALLOWED_LABELS_MAX },
    );
  }

  // The attributes set_custom_attribute may write, refused before the save by the same rule as the
  // label lists above: the PATCH would refuse it after the grants PUT had already enabled the tool.
  function writableAttributesError(
    toolsSettings: Record<string, unknown>,
    stored: unknown,
  ): string | null {
    const next = (toolsSettings.setCustomAttribute as Record<string, unknown>)
      ?.allowed;
    if (!Array.isArray(next) || next.length <= WRITABLE_ATTRIBUTES_MAX)
      return null;
    const before = (stored as Record<string, Record<string, unknown>> | null)
      ?.setCustomAttribute?.allowed;
    if (
      Array.isArray(before) &&
      JSON.stringify(before) === JSON.stringify(next)
    )
      return null;
    return t(
      "editor.writableAttributes.tooMany",
      "Attributes it may write takes at most {{max}} attributes across the three scopes.",
      { max: WRITABLE_ATTRIBUTES_MAX },
    );
  }

  // Resolve a reused schedule by name (a business-hours warning carries no catalog id) and open its own
  // editor in place; fall back to the resources page if the list can't be matched.
  async function openBusinessHoursReview(name: string) {
    const { data } = await api.api.v1["business-hours"].get();
    const item = data?.businessHours.find((h) => h.name === name);
    if (item) {
      setBusinessHoursReviewItem(item);
      businessHoursReviewModal.open({ id: item.id });
    } else {
      navigate("/resources/business-hours");
    }
  }

  // Deep-link a structured import warning to where it is reviewed, then dismiss it: reviewing IS the
  // acknowledgement, and clearing the last one collapses the whole banner. A reused tool/MCP/integration/
  // schedule opens its OWN editor modal right here; KB opens the in-editor documents modal; a missing
  // agent credential scrolls to the exact field (model/stt/tts/vision) that references it. Only a
  // credential referenced ONLY by a component (no agent field) falls back to the vault page.
  function goToImportWarning(w: ImportWarning) {
    const target = w.target;
    if (target) {
      switch (target.kind) {
        case "vault":
          navigate("/resources/vault");
          break;
        case "agentField":
          // NOTE: Deep-link to the exact field that references the missing credential (model/stt/tts/vision),
          // scrolling + highlighting it — same mechanism config-health uses.
          goToEditorTarget(target);
          break;
        case "businessHours":
          void openBusinessHoursReview(target.name);
          break;
        case "tool": {
          const tool = catalog?.toolDefinitions.find(
            (x) => x.name === target.name,
          );
          if (tool) toolEditModal.open({ id: tool.id });
          else navigate("/resources/tools");
          break;
        }
        case "codeTool": {
          const ct = catalog?.codeTools.find((x) => x.name === target.name);
          if (ct) codeToolEditModal.open({ id: ct.id });
          else navigate("/resources/tools");
          break;
        }
        case "mcp": {
          const conn = catalog?.mcpConnections.find(
            (x) => x.name === target.name,
          );
          if (conn) mcpEditModal.open({ id: conn.id });
          else navigate("/resources/mcp");
          break;
        }
        case "integration": {
          const inst = catalog?.integrationInstances.find(
            (x) =>
              x.catalogType === target.catalogType && x.name === target.name,
          );
          if (inst) integrationEditModal.open({ id: inst.id });
          else navigate("/resources/integrations");
          break;
        }
        case "knowledge": {
          const kb = catalog?.knowledgeBases.find(
            (k) => k.name === target.name,
          );
          if (kb) knowledgeManager.openDocs({ id: kb.id, name: kb.name });
          else navigate("/resources/knowledge");
          break;
        }
        // NOTE: The panel rather than a modal, unlike tools and MCP above: a document template's editor
        // opens from its own row and needs the loaded template, which this page does not carry.
        // Without this arm the Review action would only dismiss the warning and go nowhere.
        case "document":
          navigate("/resources/documents");
          break;
        case "dataTable": {
          const table = catalog?.dataTables.find(
            (x) => x.toolName === dataTableQueryToolName(target.name),
          );
          navigate(
            table ? `/resources/tables/${table.id}` : "/resources/tables",
          );
          break;
        }
      }
    }
    // NOTE: This one carries the address the operator types into the form the review opens, and
    // nothing else on the page has it.
    if (w.code === "knowledgeSourceNotConnected") return;
    const key = `${w.code}:${JSON.stringify(w.params ?? {})}`;
    setImportWarnings((prev) =>
      prev.filter((x) => `${x.code}:${JSON.stringify(x.params ?? {})}` !== key),
    );
  }

  const focusedKey = useRef<string | null>(null);
  const focusSeq = useRef(0);
  // `?focus=` is the same marker for a link from outside the console (a private note, an alert),
  // which cannot carry router state.
  const focusSection =
    focusRequest?.section ??
    (location.state as { focusSection?: string } | null)?.focusSection ??
    searchParams.get("focus") ??
    undefined;
  const focusKey = focusRequest?.key ?? location.key;
  useEffect(() => {
    // NOTE: Once per navigation: a later reload of the agent (a save) must not scroll back.
    if (!focusSection || loading || focusedKey.current === focusKey) return;
    // Wait a frame so the freshly-switched tab's section is mounted before scrolling/highlighting.
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(focusSection);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      // NOTE: Soft accent ring that fades in then out once (.section-highlight in index.css). Remove +
      // force a reflow first so re-navigating to the same section restarts the animation.
      el.classList.remove("section-highlight");
      el.getBoundingClientRect();
      el.classList.add("section-highlight");
      el.addEventListener(
        "animationend",
        () => el.classList.remove("section-highlight"),
        { once: true },
      );
      // An anchor that names its control (a tool's card) also takes the focus, as the reveal does.
      if (el.hasAttribute("data-focus-control")) {
        focusableIn(el)?.focus({ preventScroll: true });
      }
      focusedKey.current = focusKey;
    });
    return () => cancelAnimationFrame(raf);
  }, [focusSection, focusKey, loading]);

  // Playground readiness: the playground tests the LIVE draft (prompt/model/settings sent as a
  // non-persisted override), so the hard requirements are read from the CURRENT model form, not the
  // saved snapshot.
  const playgroundMissing = playgroundModelMissing(model);
  const toolsDirty = dirty.tools || dirty.knowledge;

  // Per-capability playground readiness (from the LIVE behavior form, like playgroundMissing is from
  // the model form). STT/vision RESPECT the feature's `enabled` toggle: the live draft carries it, so
  // the operator still tests before saving by flipping the toggle on (no separate "ignore" path). The
  // other hard requirement is the credential — the provider always defaults to a valid one. The audio
  // REPLY is a manual playground toggle (forceAudio), so it only needs TTS configured (a voice too for
  // providers that require one, like ElevenLabs; mirrors modules/tts), not tts.enabled.
  const playgroundCapabilities = {
    audioInput: stt.enabled && !!stt.credentialRef,
    audioReply:
      !!tts.credentialRef &&
      (tts.provider !== "elevenlabs" || !!tts.voice.trim()),
    fileInput: vision.enabled && !!vision.credentialRef,
    guardrails: playgroundGuardrailsUsable(guardrails, {
      guardrails: vaultBaseUrl(guardrails.credentialRef ?? ""),
      grounding: vaultBaseUrl(guardrails.factualGrounding.credentialRef ?? ""),
    }),
  };

  // Live draft sent with each playground turn: the unsaved prompt/model/settings (never grants —
  // those need saving). Read fresh at send time inside the hook, so it always reflects the form.
  const getDraft = () => ({
    systemPrompt,
    businessHoursId,
    modelConfig: buildModelConfig(),
    settings: buildSettings(),
  });
  const playgroundChat = usePlaygroundChat(id, playgroundMissing.length > 0, {
    getDraft,
  });
  // The floating playground panel's open state lives here; its trigger is the editor save bar
  // (TabActionBar) on the config tabs, and the panel itself renders below (PlaygroundFab).
  const [playgroundOpen, setPlaygroundOpen] = useState(false);
  // A voice agent's playground is a call, which takes the whole tab rather than the floating panel.
  const openPlayground = () =>
    voiceAgent ? openTab("playground") : setPlaygroundOpen(true);
  // NOTE: ...AND THE PANEL CLOSES WITH ITS TRIGGER: flipping a production agent to monitoring
  // removes the entry point, and an ALREADY-OPEN playground would stay mounted and usable, a reply
  // surface for an agent whose answering UI is meant to be gone.
  useEffect(() => {
    if (agentMode === "monitoring") setPlaygroundOpen(false);
  }, [agentMode]);
  // NOTE: Guards LEAVING the editor (sidebar, breadcrumbs, the Back link, browser
  // Back, refresh/close) when there are unsaved changes. Switching tabs keeps
  // the component mounted (state survives), so it is intentionally not guarded.
  useNavGuard(anyDirty);
  // The URL takes the picked tab in place once nothing is unsaved, after the Back trap has popped its
  // sentinel, and only while this editor is still mounted. The latest pick is read at run time.
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const anyDirtyRef = useRef(anyDirty);
  anyDirtyRef.current = anyDirty;
  useEffect(() => {
    if (anyDirty || picked === null) return;
    afterTrapRelease(() => {
      const to = pickedRef.current;
      if (!mountedRef.current || anyDirtyRef.current || to === null) return;
      // Already where the URL is, or going there: a write would be a no-op entry.
      if (to === urlTabRef.current) return;
      urlTabRef.current = to;
      ownUrlWrite.current = true;
      navigate(
        `/agents/${id}/${to}${
          backToConversation ? `?from=${backToConversation}` : ""
        }`,
        { replace: true },
      );
    });
  }, [anyDirty, picked, id, backToConversation, navigate]);

  // Per-tab discard: restore a single section from the last synced agent. No
  // syncSeq bump — only the reverted section returns to baseline, the other
  // tabs keep their own pending state.
  const revertGeneral = () => {
    settleRefusalFor("general");
    const a = syncedAgentRef.current;
    if (!a) return;
    setName(a.name);
    setSystemPrompt(a.systemPrompt);
    setEnabled(a.enabled);
    setAgentMode(normalizeAgentMode(a.mode));
    setModel(readModelState(a));
    // NOTE: The engine and the classifier are drawn here, and they are half of one setup: the
    // discard puts the whole setup back, as the Questions and rules tab's does.
    revertDecisions();
  };
  const revertDecisions = () => {
    settleRefusalFor("decisions");
    setDecisionsRefused(null);
    setDecisionsAttempted(false);
    const a = syncedAgentRef.current;
    if (!a) return;
    setObservation((prev) =>
      withDecisionsOf(prev, observationToForm(a.settings)),
    );
  };
  const revertBehavior = () => {
    settleRefusalFor("behavior");
    const a = syncedAgentRef.current;
    if (!a) return;
    const b = readBehaviorState(a);
    setBusinessHoursId(b.businessHoursId);
    setAwayEnabled(b.awayEnabled);
    setAwayMessage(b.awayMessage);
    setOutOfHours(b.outOfHours);
    setFollowUpHoursId(b.followUpHoursId);
    setDebounce(b.debounce);
    setStt(b.stt);
    setContactAuth(b.contactAuth);
    setTts(b.tts);
    setCalls(b.calls);
    setSplit(b.split);
    setSignature(b.signature);
    setServiceWindow(b.serviceWindow);
    setFollowUp(b.followUp);
    setSnoozedFollowUp(b.snoozedFollowUp);
    setFollowUpModel(b.followUpModel);
    setVision(b.vision);
    setLimits(b.limits);
    setObservability(b.observability);
    setMemory(b.memory);
    setObservation((prev) => withDecisionsOf(b.observation, prev));
    setModelFallback(b.modelFallback);
    setTakeover(b.takeover);
    setConversationNotes(b.conversationNotes);
    setReadReceipt(b.readReceipt);
    setOtherInboxes(b.otherInboxes);
    setAttributeContext(b.attributeContext);
    setContactFields(b.contactFields);
  };
  const revertChannelRedirect = () => {
    settleRefusalFor("channelRedirect");
    const a = syncedAgentRef.current;
    if (!a) return;
    setChannelRedirect(readChannelRedirectState(a));
  };
  const revertGuardrails = () => {
    settleRefusalFor("guardrails");
    const a = syncedAgentRef.current;
    if (!a) return;
    loadGuardrails(a.settings);
  };
  // Tools and Knowledge share one grant array but own disjoint slices (Tools =
  // non-RAG, Knowledge = RAG), so each discard restores only its slice and
  // keeps the other tab's pending edits.
  const revertTools = () => {
    settleRefusalFor("tools");
    const synced = mapGrants(syncedGrantsRef.current);
    setGrants((cur) => [
      ...cur.filter((g) => g.source === "RAG"),
      ...synced.filter((g) => g.source !== "RAG"),
    ]);
    // NOTE: Handoff config lives on the Tools tab, so its discard restores here too.
    if (syncedAgentRef.current) syncToolConfig(syncedAgentRef.current);
  };
  const revertKnowledge = () => {
    settleRefusalFor("knowledge");
    const synced = mapGrants(syncedGrantsRef.current);
    setGrants((cur) => [
      ...synced.filter((g) => g.source === "RAG"),
      ...cur.filter((g) => g.source !== "RAG"),
    ]);
    setReview(suggestionReviewToForm(syncedAgentRef.current?.settings));
  };

  // Discard everything back to the last synced state in one shot (confirmed,
  // since it can wipe edits across several tabs).
  function askDiscardAll() {
    confirm.open({
      title: t("editor.discardAllTitle", "Discard all changes?"),
      message: t(
        "editor.discardAllMessage",
        "All unsaved changes across every tab will be lost.",
      ),
      danger: true,
      confirmLabel: t("editor.discardAll", "Discard all"),
      onConfirm: () => {
        // NOTE: A write still out would land on the discarded form and read as an edit made meanwhile,
        // so the discard waits for its answer, the dialog busy so nothing is edited in between; what the
        // bar had left to write then reads as clean.
        if (savingRef.current > 0) {
          return new Promise<void>((settle) => {
            discardPendingRef.current = settle;
          });
        }
        discardAll();
      },
    });
  }

  // Puts every tab back from the server's copy as it stands now.
  function discardAll() {
    // NOTE: Every section at once, so every refusal goes with them: six holders now, and a discard
    // that cleared only one would put values back while a mark about them stayed up.
    for (const owner of REFUSAL_SECTIONS) refusalRef.current[owner]?.clear();
    setRefusedSave({});
    const a = syncedAgentRef.current;
    if (a) {
      applyAgent(a);
      syncToolConfig(a);
      setReview(suggestionReviewToForm(a.settings));
    }
    setGrants(mapGrants(syncedGrantsRef.current));
    bumpSync();
  }

  // Optimistic-concurrency precondition the save sends (the version we loaded), unless `force` (the
  // operator chose "overwrite anyway" from the conflict banner).
  const expectedFor = (force: boolean) =>
    force ? undefined : (loadedUpdatedAtRef.current ?? undefined);

  // The other half of "overwrite anyway". Every save here sends a WHOLE settings bag built from
  // the last-synced one, so a block another writer added after the load is missing from it, and the
  // server refuses a bag that would drop it. That refusal is right for an ordinary save and wrong for
  // this one: the operator saw the conflict and chose their copy, and without saying so the forced
  // retry would answer 400 on every attempt. Spread into every PATCH of this page; a patch that
  // carries no settings is untouched by it.
  const replaceFor = (force: boolean) =>
    force ? { settingsMode: "replace" as const } : {};

  // A 409 means another writer advanced the agent since we loaded. Surface the banner + stash a retry
  // that re-runs the SAME save forcing the overwrite. Returns true when handled (caller stops). A 409
  // that names a field is about that value, and forcing the save would be refused again.
  function handleConflict(
    err: { status?: number } | null | undefined,
    retry: () => void,
  ): boolean {
    if (err && err.status === 409 && !readRefusal(err)?.field) {
      setConflictRetry(() => retry);
      setStaleNotice(true);
      showToast(
        t(
          "editor.conflictToast",
          "This agent was changed elsewhere. Reload, or save again to overwrite.",
        ),
        "error",
      );
      return true;
    }
    return false;
  }

  function markSynced(updatedAt: string | null) {
    if (updatedAt) loadedUpdatedAtRef.current = updatedAt;
    setStaleNotice(false);
    setConflictRetry(null);
    // NOTE: Every successful save funnels through here, which makes it one of the two places that can tell
    // the server-read parts of this page to look again (the other is `load`). A save is the
    // operator's "I fixed it", and the guardrail health snapshot is the first reader of the tick.
    setServerSyncTick((n) => n + 1);
  }

  // The grant set is one list two tabs edit: Knowledge owns the RAG grants, Tools the rest. A save
  // sends the half of each tab it writes from the form and the other as stored, and each tab takes
  // back only its own half, so an edit made while the request was out is neither written nor lost.
  const ragHalf = (g: GrantState) => g.source === "RAG";
  function adoptHalf(written: GrantState[], knowledge: boolean) {
    const own = (g: GrantState) => ragHalf(g) === knowledge;
    setGrants((prev) => [
      ...prev.filter((g) => !own(g)),
      ...written.filter(own),
    ]);
  }

  // The settings a Tools save writes: the handoff, kanban and per-tool blocks from the form, over
  // `base`. The save puts them over the last-synced bag; the call-floor estimate over the whole draft.
  function buildToolsSettings(base: Record<string, unknown>) {
    const syncedSettings = (syncedAgentRef.current?.settings ?? {}) as Record<
      string,
      unknown
    >;
    // On questions and rules the guidance is not drawn and goes back AS STORED, byte for byte: the
    // serializers below tidy what an operator typed (trim, drop empties), and tidying a value the form
    // still holds untidied would leave the editor reading a hidden draft nobody made.
    const asStored = (key: string, written: unknown): unknown =>
      decides && key in syncedSettings ? syncedSettings[key] : written;
    const storedHandoff = (syncedSettings.handoff ?? {}) as Record<
      string,
      unknown
    >;
    const handoffJson = {
      ...serializeHandoff({
        ...handoff,
        instructions: savedGuidance.handoffInstructions,
      }),
      ...(decides && "instructions" in storedHandoff
        ? { instructions: storedHandoff.instructions as string | null }
        : {}),
    };
    const kanbanJson = asStored("kanban", kanbanBlockOf(savedGuidance));
    const crossInboxCaseJson = asStored(
      "crossInboxCase",
      serializeCrossInboxCase(savedGuidance.crossInboxCase),
    );
    const sendImageJson = asStored(
      "sendImage",
      serializeSendImage(savedGuidance.sendImage),
    );
    const resolveConversationJson = asStored(
      "resolveConversation",
      serializeResolveConversation(savedGuidance.resolveConversation),
    );
    // Merge the per-tool guidance map: preserve any entries for other tools, set/clear ours.
    const existingGuidance = (syncedSettings.toolGuidance ?? {}) as Record<
      string,
      unknown
    >;
    const toolGuidanceJson: Record<string, unknown> = { ...existingGuidance };
    if (!decides) {
      const attrNote = savedGuidance.customAttributeInstructions.trim();
      const labelNote = savedGuidance.labelInstructions.trim();
      const updateKanbanNote =
        savedGuidance.updateKanbanTaskInstructions.trim();
      const priorityNote =
        savedGuidance.conversationPriority.instructions.trim();
      if (attrNote) toolGuidanceJson.set_custom_attribute = attrNote;
      else delete toolGuidanceJson.set_custom_attribute;
      if (labelNote) toolGuidanceJson.set_labels = labelNote;
      else delete toolGuidanceJson.set_labels;
      if (updateKanbanNote)
        toolGuidanceJson.update_kanban_task = updateKanbanNote;
      else delete toolGuidanceJson.update_kanban_task;
      if (priorityNote)
        toolGuidanceJson.set_conversation_priority = priorityNote;
      else delete toolGuidanceJson.set_conversation_priority;
    }
    const toolPreconditionsJson = serializeToolPreconditions(
      toolPreconditions,
      syncedSettings.toolPreconditions,
    );
    // The guard is stored under the tool's own block rather than beside the retired `labels` key,
    // which the write boundary now refuses: what this list does is fence a tool, not describe a
    // taxonomy. An empty list is written as an empty array rather than dropped, so clearing the
    // field is a change the PATCH carries instead of a no-op the merge swallows.
    const protectedList = protectedLabels
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    const allowedList = allowedLabels
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    const existingSetLabels = (syncedSettings.setLabels ?? {}) as Record<
      string,
      unknown
    >;
    const toolsSettings = {
      ...base,
      handoff: handoffJson,
      kanban: kanbanJson,
      toolGuidance: toolGuidanceJson,
      toolPreconditions: toolPreconditionsJson,
      choiceCheck: choiceCheckToStored(choiceCheck),
      setLabels: {
        ...existingSetLabels,
        protected: protectedList,
        allowed: allowedList,
        outsideAllowed: outsideAllowedLabels,
        removal: labelRemoval,
      },
      setCustomAttribute: {
        ...((syncedSettings.setCustomAttribute ?? {}) as Record<
          string,
          unknown
        >),
        allowed: serializeWritableAttributes(writableAttributes),
      },
      crossInboxCase: crossInboxCaseJson,
      sendImage: sendImageJson,
      resolveConversation: resolveConversationJson,
      setConversationPriority: {
        ...((syncedSettings.setConversationPriority ?? {}) as Record<
          string,
          unknown
        >),
        allowed: serializeAllowedPriorities(
          savedGuidance.conversationPriority.allowed,
        ),
      },
    };
    return { toolsSettings, protectedList, allowedList };
  }

  // Each block's FORM state, keyed like the blocks: what decides whether a block was edited, compared
  // before its serialization, which trims and drops empties and so would hide an edit that only does that.
  function toolsStateOf(src: ToolsForm): Record<string, unknown> {
    const g = src.guidance;
    return {
      handoff: [src.handoff, g.handoffInstructions],
      kanban: [g.kanbanInstructions, g.kanbanRequireBasis],
      toolGuidance: [
        g.customAttributeInstructions,
        g.labelInstructions,
        g.updateKanbanTaskInstructions,
        g.conversationPriority.instructions,
      ],
      toolPreconditions: src.toolPreconditions,
      choiceCheck: src.choiceCheck,
      setLabels: [
        src.protectedLabels,
        src.allowedLabels,
        src.outsideAllowedLabels,
        src.labelRemoval,
      ],
      setCustomAttribute: src.writableAttributes,
      crossInboxCase: g.crossInboxCase,
      sendImage: g.sendImage,
      resolveConversation: g.resolveConversation,
      setConversationPriority: serializeAllowedPriorities(
        g.conversationPriority.allowed,
      ),
    };
  }

  // The settings blocks the Tools tab owns, serialized from one form state.
  function toolsBlocksOf(
    src: ToolsForm,
    syncedSettings: Record<string, unknown>,
  ) {
    // On questions and rules the guidance is not drawn and goes back AS STORED, byte for byte: the
    // serializers below tidy what an operator typed (trim, drop empties), and tidying a value the form
    // still holds untidied would leave the editor reading a hidden draft nobody made.
    const asStored = (key: string, written: unknown): unknown =>
      decides && key in syncedSettings ? syncedSettings[key] : written;
    const storedHandoff = (syncedSettings.handoff ?? {}) as Record<
      string,
      unknown
    >;
    const handoffJson = {
      ...serializeHandoff({
        ...src.handoff,
        instructions: src.guidance.handoffInstructions,
      }),
      ...(decides && "instructions" in storedHandoff
        ? { instructions: storedHandoff.instructions as string | null }
        : {}),
    };
    const kanbanJson = asStored("kanban", kanbanBlockOf(src.guidance));
    const crossInboxCaseJson = asStored(
      "crossInboxCase",
      serializeCrossInboxCase(src.guidance.crossInboxCase),
    );
    const sendImageJson = asStored(
      "sendImage",
      serializeSendImage(src.guidance.sendImage),
    );
    const resolveConversationJson = asStored(
      "resolveConversation",
      serializeResolveConversation(src.guidance.resolveConversation),
    );
    // Merge the per-tool guidance map: preserve any entries for other tools, set/clear ours.
    const existingGuidance = (syncedSettings.toolGuidance ?? {}) as Record<
      string,
      unknown
    >;
    const toolGuidanceJson: Record<string, unknown> = { ...existingGuidance };
    if (!decides) {
      const attrNote = src.guidance.customAttributeInstructions.trim();
      const labelNote = src.guidance.labelInstructions.trim();
      const updateKanbanNote = src.guidance.updateKanbanTaskInstructions.trim();
      const priorityNote =
        src.guidance.conversationPriority.instructions.trim();
      if (attrNote) toolGuidanceJson.set_custom_attribute = attrNote;
      else delete toolGuidanceJson.set_custom_attribute;
      if (labelNote) toolGuidanceJson.set_labels = labelNote;
      else delete toolGuidanceJson.set_labels;
      if (updateKanbanNote)
        toolGuidanceJson.update_kanban_task = updateKanbanNote;
      else delete toolGuidanceJson.update_kanban_task;
      if (priorityNote)
        toolGuidanceJson.set_conversation_priority = priorityNote;
      else delete toolGuidanceJson.set_conversation_priority;
    }
    const toolPreconditionsJson = serializeToolPreconditions(
      src.toolPreconditions,
      syncedSettings.toolPreconditions,
    );
    // The guard is stored under the tool's own block rather than beside the retired `labels` key,
    // which the write boundary now refuses: what this list does is fence a tool, not describe a
    // taxonomy. An empty list is written as an empty array rather than dropped, so clearing the
    // field is a change the PATCH carries instead of a no-op the merge swallows.
    const protectedList = src.protectedLabels
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    const allowedList = src.allowedLabels
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    const existingSetLabels = (syncedSettings.setLabels ?? {}) as Record<
      string,
      unknown
    >;
    const blocks: Record<string, unknown> = {
      handoff: handoffJson,
      kanban: kanbanJson,
      toolGuidance: toolGuidanceJson,
      toolPreconditions: toolPreconditionsJson,
      choiceCheck: choiceCheckToStored(src.choiceCheck),
      setLabels: {
        ...existingSetLabels,
        protected: protectedList,
        allowed: allowedList,
        outsideAllowed: src.outsideAllowedLabels,
        removal: src.labelRemoval,
      },
      setCustomAttribute: {
        ...((syncedSettings.setCustomAttribute ?? {}) as Record<
          string,
          unknown
        >),
        allowed: serializeWritableAttributes(src.writableAttributes),
      },
      crossInboxCase: crossInboxCaseJson,
      sendImage: sendImageJson,
      resolveConversation: resolveConversationJson,
      setConversationPriority: {
        ...((syncedSettings.setConversationPriority ?? {}) as Record<
          string,
          unknown
        >),
        allowed: serializeAllowedPriorities(
          src.guidance.conversationPriority.allowed,
        ),
      },
    };
    return { blocks, protectedList, allowedList };
  }

  // Tools-tab save: the grant set PLUS the tool blocks of the settings, merged onto the LAST-SYNCED bag
  // so pending Behavior edits are never clobbered. Two writes (grants PUT, then agent PATCH, whose
  // precondition chains to the PUT's token); everything the PATCH sends is built BEFORE the PUT, so the
  // whole bag is checked against the write boundary first. Only the blocks whose form state differs
  // from the server's copy (`formOfSynced`) go out, compared before serialization as Behavior does: a
  // block the operator did not touch stays exactly as stored, absent included (docs/ui.md).
  function toolsSave() {
    const synced = syncedAgentRef.current;
    const syncedSettings = (synced?.settings ?? {}) as Record<string, unknown>;
    const now = toolsBlocksOf(
      {
        handoff,
        guidance: savedGuidance,
        toolPreconditions,
        choiceCheck,
        protectedLabels,
        allowedLabels,
        outsideAllowedLabels,
        labelRemoval,
        writableAttributes,
      },
      syncedSettings,
    );
    const { protectedList, allowedList } = now;
    if (!synced) {
      return {
        toolsSettings: { ...syncedSettings, ...now.blocks },
        edited: now.blocks as Record<string, unknown>,
        protectedList,
        allowedList,
      };
    }
    const was = toolsStateOf(formOfSynced(synced, syncedGrantsRef.current));
    const is = toolsStateOf({
      handoff,
      guidance: formGuidance,
      toolPreconditions,
      choiceCheck,
      protectedLabels,
      allowedLabels,
      outsideAllowedLabels,
      labelRemoval,
      writableAttributes,
    });
    const edited = Object.fromEntries(
      Object.entries(now.blocks).filter(
        ([key]) => JSON.stringify(is[key]) !== JSON.stringify(was[key]),
      ),
    );
    return {
      toolsSettings: { ...syncedSettings, ...edited },
      edited,
      protectedList,
      allowedList,
    };
  }
  // The Tools save's own checks, which no field on its tab holds the button for: the bar runs them
  // before anything is written, and the save again against the bag it is about to send.
  function toolsLocalError(
    built: ReturnType<typeof toolsSave>,
    storedSettings: unknown,
  ): string | null {
    const { toolsSettings, protectedList, allowedList } = built;
    return (
      settingsTextError(toolsSettings, storedSettings) ??
      protectedLabelsError(protectedList, storedSettings) ??
      allowedLabelsError(allowedList, storedSettings) ??
      writableAttributesError(toolsSettings, storedSettings) ??
      resolveLabelsClashError(protectedResolveLabels(toolsSettings)) ??
      // NOTE: the case attribute key is checked here, before the grants PUT.
      // Refused by the PATCH, which goes out after that PUT, so a bad key would otherwise leave new
      // grants written beside the old settings.
      // Not on questions and rules, where the case inbox is not drawn and goes back as stored.
      (!decides && invalidCaseAttributeKey(savedGuidance.crossInboxCase)
        ? t(
            "editor.crossInboxCase.attributeKeyInvalid",
            "Use lowercase letters, digits and _, starting with a letter.",
          )
        : null)
    );
  }

  const voiceCheckSeq = useRef(0);
  // What the provider says about the SAVED voice agent: the save there runs on every call too, and this
  // is where a key without the permission to run agents shows before the first call does.
  const checkVoice = useCallback(async () => {
    // Only the latest check speaks: an older one answering last would describe settings since replaced.
    const mine = ++voiceCheckSeq.current;
    setVoiceStatus({ state: "checking" });
    try {
      const { data, error: err } = await api.api.v1
        .agents({ id })
        .calls.check.post();
      if (mine !== voiceCheckSeq.current) return;
      if (err || !data) throw err ?? new Error("no data");
      setVoiceStatus(
        data.ok
          ? { state: "ready", agentId: data.providerAgentId ?? null }
          : {
              state: "problem",
              problem: String(data.problem),
              detail: data.detail ?? null,
            },
      );
    } catch {
      if (mine !== voiceCheckSeq.current) return;
      setVoiceStatus({
        state: "problem",
        problem: "unreachable",
        detail: null,
      });
    }
  }, [id]);

  useEffect(() => {
    if (!loading && voiceAgent) void checkVoice();
  }, [loading, voiceAgent, checkVoice]);

  // A voice agent's General and Call tabs save together: identity, instructions and the call
  // settings in one write, then the provider is asked how the agent stands.
  const voiceCard = (
    <VoiceCard
      calls={calls}
      setCalls={setCalls}
      status={voiceStatus}
      dirty={dirty.general || dirty.behavior}
      voicePicker={({ provider, credentialRef, value, onChange }) => (
        <TtsOptionPicker
          kind="voices"
          provider={provider}
          credentialRef={credentialRef}
          value={value}
          onChange={onChange}
          placeholder={DEFAULT_CALL_VOICE}
          ariaLabel={t("editor.voiceVoice", "Voice")}
        />
      )}
    />
  );

  // Where a voice save that stopped sends the operator: the tab of a number out of range (the speed
  // is on General's Voice card, every other number on the Call tab), else the tab with the pending
  // change, General first.
  function voiceStopTab(): TabKey {
    const wrong = callsFormErrors(calls);
    if (wrong.length > 0)
      return wrong.every((f) => f === "speed") ? "general" : "call";
    return dirty.general ? "general" : "call";
  }

  // "Allow" on a rule whose tool the agent was not granted: the saved grant set with that one native
  // tool added, written at once. It only adds, so nothing the operator decided is lost; with grant
  // changes pending on the Tools tab the rule sends the operator there instead (see DecisionsFields).
  async function grantNativeTool(tool: string, force = false) {
    const pressed = canonicalGrants(grants.filter((g) => g.source !== "RAG"));
    savingRef.current += 1;
    setSaving(true);
    try {
      const expected = expectedFor(force);
      const { data, error: err } = await api.api.v1
        .agents({ id })
        ["tool-selections"].put({
          grants: withNativeToolGranted(
            mapGrants(syncedGrantsRef.current),
            tool,
          ),
          ...(expected ? { expectedUpdatedAt: expected } : {}),
        });
      if (handleConflict(err, () => void grantNativeTool(tool, true))) return;
      if (err || !data) throw err ?? new Error("no data");
      syncedGrantsRef.current = data.grants;
      // On questions and rules the form may hold grant drafts it does not draw, so the tool is added
      // to the form as it stands rather than the form taking the written set.
      setGrants((cur) =>
        grantsAfterAllow(
          cur,
          decides ||
            canonicalGrants(cur.filter((g) => g.source !== "RAG")) !== pressed,
          mapGrants(data.grants),
          tool,
        ),
      );
      setCatalog(data.catalog);
      markSynced(data.agentUpdatedAt ? String(data.agentUpdatedAt) : null);
      bumpSync();
      showToast(t("editor.grantsSaved", "Tools updated."), "success");
    } catch (e) {
      showToast(
        apiErrorMessage(e) ||
          t("editor.grantsError", "Could not update tools."),
        "error",
      );
    } finally {
      savingRef.current -= 1;
      setSaving(false);
    }
  }

  async function doClone() {
    try {
      const { data, error: err } = await api.api.v1
        .agents({ id })
        .clone.post({ name: cloneName.trim() || undefined });
      if (err || !data) throw err ?? new Error("no data");
      cloneRefusal.clear();
      cloneModal.close();
      showToast(t("editor.cloned", "Agent cloned (disabled)."), "success");
      navigate(`/agents/${data.agent.id}`);
    } catch (e) {
      // The clone carries the source agent's settings verbatim, so a source written before the text
      // caps is refused by name — the generic message would leave the operator with a button that
      // fails and no field to shorten. A refusal about the NEW NAME lands on the one input this
      // dialog draws; one about the copied settings has no control here and stays a toast.
      const toast = cloneRefusal.capture(
        e,
        t("editor.cloneError", "Could not clone."),
        { name: cloneName.trim() || undefined },
        { name: cloneRef.current.trim() || undefined },
      );
      if (toast) showToast(toast, "error");
    }
  }

  // Export the agent's full config as a secret-free JSON download (references by name). The filename
  // is NFD-slugified ("joãozinho" → "joaozinho") and prefixed with the product name.
  async function doExport(
    includeComponents: boolean,
    includeDocuments: boolean,
    includeTableRows: boolean,
  ) {
    try {
      const query: {
        components?: string;
        documents?: string;
        tableRows?: string;
      } = {};
      if (includeComponents) query.components = "true";
      // NOTE: Documents ride under components; never request docs without them.
      if (includeComponents && includeDocuments) query.documents = "true";
      if (includeComponents && includeTableRows) query.tableRows = "true";
      const { data, error: err } = await api.api.v1
        .agents({ id })
        .export.get(Object.keys(query).length > 0 ? { query } : undefined);
      if (err || !data) throw err ?? new Error("no data");
      const blob = new Blob([JSON.stringify(data.export, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `agents-agent-${slugify(data.export.agent.name) || "agent"}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (caught) {
      showToast(
        apiErrorMessage(caught) || t("editor.exportError", "Could not export."),
        "error",
      );
    }
  }

  // A tab's name as the tab strip shows it, for the messages that send the operator to one.
  const tabName = (key: TabKey) =>
    tabs.find((tb) => tb.key === key)?.label ?? key;
  // A hold names the tab to fix and goes there, where the field says why.
  function heldIn(key: TabKey, reason: string): false {
    showToast(
      t("editor.saveHeldIn", "Fix the {{tab}} tab before saving: {{reason}}", {
        tab: tabName(key),
        reason,
      }),
      "error",
    );
    openTab(key);
    return false;
  }
  // Edits to what questions and rules do not draw (or to the decision setup on an answering
  // agent) are written by no save of this engine and mode; a save of everything says so instead of
  // reporting a save that left them out.
  function sayHiddenDrafts(): boolean {
    if (hiddenDraftsPending) {
      showToast(
        t(
          "editor.hiddenDraftsPending",
          "There are unsaved changes that questions and rules do not use (the instructions, the model, memory, the fallback provider, Knowledge, or tools it does not show). Switch back to the language model on General to save them, or discard them.",
        ),
        "error",
      );
      return true;
    }
    if (hiddenDecisionsPending) {
      showToast(
        t(
          "editor.hiddenDecisionsPending",
          "There are unsaved changes to the questions and rules, which only a monitoring agent uses. Switch the mode back to Monitoring on General to save them, or discard them.",
        ),
        "error",
      );
      return true;
    }
    return false;
  }
  // What holds a Behavior write on the page itself: the Behavior tab's Save is disabled on these, and
  // a save from elsewhere refuses the same state before writing.
  function behaviorPageHold(): false | null {
    if (contactAuthGateEmpty(contactAuth))
      return heldIn(
        "behavior",
        t(
          "editor.contactAuthEmpty",
          "Add at least one condition or turn on the external endpoint, or turn the gate off.",
        ),
      );
    if (snoozedFollowUpBlocksSave(snoozedFollowUp, agentMode))
      return heldIn(
        "behavior",
        t(
          "editor.snoozedFollowUpInvalidToast",
          "Fix the snoozed follow-up's cadences before saving.",
        ),
      );
    return null;
  }
  // The decision setup's own check, as General's Save asks it: what is missing is marked on General.
  function decisionsSetupHold(): boolean {
    if (
      !setupSaveBlocked(
        decisionsSetupIssues.size,
        dirty.decisions,
        dirty.general,
      )
    )
      return false;
    decisionsBlocked("general", dirty.general);
    openTab("general");
    showToast(
      t(
        "editor.decisionsSetupIncomplete",
        "The questions and rules are not complete yet. See what is missing on the General tab.",
      ),
      "error",
    );
    return true;
  }

  // Notes only left under questions and rules holds every save: written, it would read as every burst.
  function timingHold(): boolean {
    if (!timingUnchosen) return false;
    setDecisionsAttempted(true);
    setRevealOn((prev) => ({ tab: "behavior", n: (prev?.n ?? 0) + 1 }));
    openTab("behavior");
    showToast(
      t(
        "editor.observationTimingMissing",
        "Choose when this agent looks at the conversation to save it with questions and rules.",
      ),
      "error",
    );
    return true;
  }

  // "Save and export": every dirty section, in order, so the optimistic-concurrency token chains
  // through each write and the export reads the version just saved. It refuses up front what the file
  // would leave out, and stops at the first section held or refused (agents#1520).
  // Whether a drawn number is out of range, for "Save and export", which runs outside the bar: the
  // field already says so, and without this the save would send the value back as stored.
  const rangeHeldRef = useRef(false);
  const onRangeHeld = useCallback((held: boolean) => {
    rangeHeldRef.current = held;
  }, []);

  // THE BAR'S SAVE (agents#1520), on every tab: a plan of the sections edited when Save is pressed,
  // run in two phases because other tabs judge their fields against the agent's SAVED model. First
  // General (with the decision setup), then, on later renders, the rest, one write per render, each
  // judged again right before it. A hold reported by a tab not on screen, or reported under another
  // `crossTabKey`, sends the save to that tab to report again. The whole contract is in docs/ui.md.
  type BarSave = {
    sections: Set<(typeof SAVE_SECTIONS)[number]>;
    // Each tab judged again during this save, with the `crossTabKey` it was judged under.
    rechecked: Map<TabKey, string>;
    // The tab the operator was on when the save first took them elsewhere.
    returnTo: TabKey | null;
    // The last tab the save opened to judge it again.
    wentTo: TabKey | null;
    // Answers the caller once the save ends: true when it ran to its end, false when it stopped.
    settle: (written: boolean) => void;
  };
  const barSaveRef = useRef<BarSave | null>(null);
  // Where the save goes on: after the tab it opened is drawn, or after General's write has landed.
  const continueRef = useRef<{ onTab: TabKey | null } | null>(null);
  // Every render, guarded by the refs: a discard confirmed while a write was out runs once it lands.
  useEffect(() => {
    const settleDiscard = discardPendingRef.current;
    if (settleDiscard && !anySaving) {
      discardPendingRef.current = null;
      discardAll();
      settleDiscard();
      return;
    }
    const next = continueRef.current;
    if (!next || anySaving) return;
    if (next.onTab !== null && next.onTab !== tab) return;
    continueRef.current = null;
    void continueBarSave();
  });

  // "Save and export" runs this same plan, so it holds to the same checks and order; it also
  // refuses up front a draft the save would leave pending, since the file would leave it out.
  function saveFromBar(forExport = false): Promise<boolean> {
    // NOTE: One save at a time, the bar's and the export's alike: a second would send the token the
    // first has not brought back yet, and read its own write as a change made elsewhere.
    if (barSaveRef.current || savingRef.current > 0)
      return Promise.resolve(false);
    if (forExport && exportLeavesDraftsBehind()) return Promise.resolve(false);
    return new Promise((settle) => {
      barSaveRef.current = {
        sections: new Set(
          SAVE_SECTIONS.filter(
            (key) => dirty[key] || (key === "general" && decisionsHeadDirty),
          ),
        ),
        rechecked: new Map(),
        wentTo: null,
        returnTo: null,
        settle,
      };
      barModelRef.current = barSaveRef.current.sections.has("general")
        ? "draft"
        : "stored";
      void continueBarSave();
    });
  }

  // A draft no save writes as the agent is set up now: the bar leaves it pending and says so, while an
  // export refuses, since the file would be exported without it.
  function exportLeavesDraftsBehind(): boolean {
    if (sayHiddenDrafts()) return true;
    const hidden = SAVE_SECTIONS.filter(
      (key) =>
        key !== "decisions" &&
        !(voiceAgent && key === "behavior") &&
        !visibleTabs.some((item) => item.key === key) &&
        dirty[key],
    );
    if (hidden.length === 0) return false;
    showToast(
      t(
        "editor.hiddenTabsBlockExport",
        "Changes on {{tabs}} would not be in the file: this agent does not use those tabs as it is set up now. Switch it back to save them, or discard them, then export.",
        { tabs: hidden.map(tabName).join(", ") },
      ),
      "error",
    );
    return true;
  }

  // THE SAVE: every section the bar's plan writes, in ONE request (PATCH /agents/:id, carrying the
  // whole grant set when Tools or Knowledge is among them), so the server applies all of it or none
  // of it. Each section's part is built as its own tab would write it, over the last-synced bag, and
  // each tab takes the answer back only when it was not edited while the request was out.
  async function saveWhole(
    units: readonly WriteUnit[],
    force = false,
  ): Promise<boolean> {
    const has = (unit: WriteUnit) => units.includes(unit);
    const synced = syncedAgentRef.current;
    const stored = (synced?.settings ?? {}) as Record<string, unknown>;
    // The setup goes out with General whichever tab draws it; the identity only when General changed.
    const identity = has("general") && dirty.general;
    const setup =
      has("general") && !voiceAgent && (dirty.decisions || decisionsHeadDirty);
    const reviewChanged =
      has("knowledge") &&
      JSON.stringify(review) !== JSON.stringify(suggestionReviewToForm(stored));
    const fields: Record<string, unknown> = {};
    let settings: Record<string, unknown> | null = null;
    const blocks = (edited: Record<string, unknown>) => {
      settings = { ...(settings ?? stored), ...edited };
    };
    if (has("general") && voiceAgent) {
      Object.assign(fields, {
        name: name.trim(),
        systemPrompt,
        enabled,
        mode: agentMode,
      });
      blocks(behaviorEdits());
    } else if (identity) {
      Object.assign(
        fields,
        decides
          ? { name: name.trim(), enabled, mode: agentMode }
          : {
              name: name.trim(),
              systemPrompt,
              enabled,
              mode: agentMode,
              modelConfig: buildModelConfig(),
            },
      );
    }
    if (has("behavior")) {
      fields.businessHoursId = businessHoursId || null;
      fields.followUpHoursId = followUpHoursId || null;
      blocks(behaviorEdits());
    }
    let setupBlock: unknown;
    if (setup) {
      // After Behavior's blocks: both write the `monitoring` block, Behavior its timing and the
      // setup its questions and rules, so the setup goes over the timing this same write carries.
      // When to look comes from the form: Behavior's block was read under the stored engine, which
      // may not take the choice the new one does (notes only).
      const timed = observationToForm(settings ?? stored);
      const merged = monitoringPatch(
        withDecisionsOf(
          has("behavior")
            ? { ...timed, analysis: observation.analysis }
            : timed,
          observation,
        ),
        true,
        customTools?.all ?? null,
      );
      setupBlock = merged.monitoring?.decisions;
      blocks(merged);
    }
    if (has("channelRedirect"))
      blocks({
        channelRedirect: fromChannelRedirectForm(
          channelRedirect,
          stored.channelRedirect,
        ),
      });
    if (has("guardrails")) blocks({ guardrails });
    const tools = has("tools") ? toolsSave() : null;
    if (tools) {
      fields.transferWithSummary = savedGuidance.transferWithSummary;
      blocks(tools.edited);
    }
    if (reviewChanged)
      blocks({
        knowledge: {
          ...((stored.knowledge ?? {}) as Record<string, unknown>),
          ...suggestionReviewToStored(review),
        },
      });
    const storedGrants = mapGrants(syncedGrantsRef.current);
    const writesGrants = has("tools") || has("knowledge");
    const body: Record<string, unknown> = {
      ...fields,
      ...(settings ? { settings } : {}),
      ...(writesGrants
        ? {
            grants: [
              ...(has("tools") ? savedGrants : storedGrants).filter(
                (g) => !ragHalf(g),
              ),
              ...(has("knowledge") ? grants : storedGrants).filter(ragHalf),
            ],
          }
        : {}),
    };
    // Snapshotted BEFORE the request, never after: the staleness check compares what went out with
    // what the boxes hold when the answer lands, and `currentRef` is live.
    const sent = sentFor(body);
    const snap = { ...sectionSnap };
    const untouched = (...keys: (keyof typeof sectionSnap)[]) =>
      untouchedSince(Object.fromEntries(keys.map((k) => [k, snap[k]])));
    savingRef.current += 1;
    setSaving(true);
    try {
      // On a forced overwrite the last-synced bag is stale by definition (the 409 says someone else
      // wrote), so the Tools checks are asked again of the bag as it stands now. A failed re-read
      // falls back to the synced bag rather than blocking the save on it.
      if (tools && force) {
        const now =
          (await api.api.v1.agents({ id }).get()).data?.agent.settings ??
          stored;
        const toolsText = toolsLocalError(tools, now);
        if (toolsText) {
          showToast(toolsText, "error");
          return false;
        }
      }
      const expected = expectedFor(force);
      const { data, error: err } = await api.api.v1.agents({ id }).patch({
        ...body,
        ...(expected ? { expectedUpdatedAt: expected } : {}),
        ...replaceFor(force),
      });
      if (handleConflict(err, () => void saveWhole(units, true))) return false;
      if (err || !data) throw err ?? new Error("no data");
      const agent = data.agent;
      const selection = "toolSelection" in data ? data.toolSelection : null;
      syncedAgentRef.current = agent;
      if (selection) {
        syncedGrantsRef.current = selection.grants;
        setCatalog(selection.catalog);
      }
      if (has("general") && voiceAgent) {
        if (untouched("general", "behavior")) {
          applyGeneral(agent);
          applyBehavior(agent, !decides);
        }
      } else if (identity && untouched("general")) {
        applyGeneral(agent, "systemPrompt" in fields);
      }
      if (has("behavior") && untouched("behavior"))
        applyBehavior(agent, !decides);
      if (setup && untouched("decisions")) applyDecisions(agent);
      if (has("channelRedirect") && untouched("channelRedirect"))
        applyChannelRedirect(agent);
      if (has("guardrails") && untouched("guardrails")) applyGuardrails(agent);
      if (selection && has("tools") && untouched("tools")) {
        // On questions and rules the form keeps its hidden grant drafts; the baseline takes the
        // written grants, not the form.
        if (!decides) adoptHalf(mapGrants(selection.grants), false);
        syncToolConfig(agent, decides);
      }
      if (selection && has("knowledge") && untouched("knowledge")) {
        adoptHalf(mapGrants(selection.grants), true);
        if (reviewChanged) setReview(suggestionReviewToForm(agent.settings));
      }
      markSynced(String(agent.updatedAt));
      bumpSync();
      if (has("general")) settleRefusalFor("general");
      for (const unit of units) if (unit !== "general") settleRefusalFor(unit);
      if (setup) {
        setDecisionsAttempted(false);
        setDecisionsRefused(null);
        settleRefusalFor("decisions");
        // NOTE: The classifier is drawn on General, so `settleRefusalFor` (by drawing tab) leaves its
        // marks; this save wrote the whole setup, which answers every refusal about it.
        for (const owner of REFUSAL_SECTIONS) {
          const now = refusalRef.current[owner];
          if (now.field && DECISIONS_REFUSAL_FIELD.test(now.field)) now.clear();
        }
      }
      showToast(t("editor.saved", "Agent saved."), "success");
      if (voiceAgent && has("general")) void checkVoice();
      return true;
    } catch (e) {
      const refused = readRefusal(e);
      if (setup) setDecisionsRefused(decisionsRefusalFrom(refused, setupBlock));
      // One write, one holder: the first section it carried. Which holder does not decide where the
      // mark goes or what settles it (the tab that draws the value does), and the operator stays
      // where Save was pressed, with the banner row jumping to the value it names.
      const section: RefusalSection =
        units[0] === "general" || !units[0]
          ? identity || !setup
            ? "general"
            : "decisions"
          : units[0];
      answerRefusal(
        e,
        t("editor.saveError", "Could not save the agent."),
        section,
        sent,
      );
      return false;
    } finally {
      savingRef.current -= 1;
      setSaving(false);
    }
  }

  async function continueBarSave(): Promise<void> {
    const plan = barSaveRef.current;
    if (!plan) return;
    const end = (written = false) => {
      barSaveRef.current = null;
      barModelRef.current = null;
      plan.settle(written);
    };
    const planned = (key: (typeof SAVE_SECTIONS)[number]) =>
      plan.sections.has(key);
    const drawn = (key: TabKey) => visibleTabs.some((item) => item.key === key);
    // "ok" to write, "away" when the save went to judge the tab again, "held" when it stops.
    const judge = (key: TabKey): "ok" | "away" | "held" => {
      // A tab never drawn reported no hold to doubt (the decision setup, edited through General's
      // engine cards, is checked on the page itself).
      const drawnWith = drawnWithRef.current[key];
      const stale = drawnWith !== undefined && drawnWith !== crossTabKey;
      if (
        key !== tab &&
        (blockedRef.current[key] || stale) &&
        plan.rechecked.get(key) !== crossTabKey
      ) {
        plan.rechecked.set(key, crossTabKey);
        // The tab to come back to is the last one the operator chose, not one this save opened.
        if (tab !== plan.wentTo) plan.returnTo = tab;
        plan.wentTo = key;
        continueRef.current = { onTab: key };
        openTab(key);
        return "away";
      }
      // The tab on screen answers for its numbers as they are reported; what its bar reported may
      // still be the render before them.
      if (blockedRef.current[key] || (key === tab && rangeHeldRef.current)) {
        heldIn(
          key,
          t("editor.saveHeldField", "a field there cannot be saved as it is."),
        );
        end();
        return "held";
      }
      return "ok";
    };

    // General carries the decision setup its engine cards edit. A section whose tab this engine does
    // not draw is not written: its edits are the other engine's, and the Tools part already writes
    // the grants this engine hides as stored.
    const order = WRITE_UNITS.filter((key) =>
      key === "general"
        ? planned("general") ||
          planned("decisions") ||
          // A voice agent's General part carries its call settings too.
          (voiceAgent && planned("behavior"))
        : planned(key) && drawn(key) && !(voiceAgent && key === "behavior"),
    );
    // A planned section undone since is not written, so nothing on its tab can hold the save.
    const stillDirty = (key: WriteUnit) =>
      key === "general"
        ? dirty.general ||
          dirty.decisions ||
          decisionsHeadDirty ||
          (voiceAgent && dirty.behavior)
        : dirty[key];
    // Every hold is judged before the write, so a held section keeps the whole save back. The tabs
    // judge against the model this save writes (General's draft), not the stored one.
    for (const key of order)
      if (stillDirty(key) && planned(key) && judge(key) !== "ok") return;
    if (stillDirty("general")) {
      if (decisionsSetupHold()) return end();
      if (voiceAgent && callsFormErrors(calls).length > 0) {
        // A number out of range is marked on its field; the save waits for it to be fixed.
        openTab(voiceStopTab());
        showToast(
          t(
            "editor.callsFixRanges",
            "Some call settings are out of range. Fix the marked fields to save.",
          ),
          "error",
        );
        return end();
      }
      // A voice agent has no chat model to check: its save neither uses nor writes one.
      if (!decides && !voiceAgent && dirty.general && !guardModelBeforeSave()) {
        openTab("general");
        return end();
      }
    }
    if (timingHold()) return end();
    if (
      !voiceAgent &&
      planned("behavior") &&
      dirty.behavior &&
      behaviorPageHold() === false
    )
      return end();
    const toolsText =
      planned("tools") && dirty.tools && drawn("tools")
        ? toolsLocalError(toolsSave(), syncedAgentRef.current?.settings ?? {})
        : null;
    if (toolsText) {
      // On its own tab the reason is enough; from another one it names the tab to fix.
      if (tab === "tools") showToast(toolsText, "error");
      else heldIn("tools", toolsText);
      return end();
    }
    const units = order.filter(stillDirty);
    if (units.length > 0 && !(await saveWhole(units))) return end();
    end(true);
    if (sayHiddenDrafts()) return;
    // A planned section of a tab this mode does not draw (Guardrails, Redirect on a watcher) was not
    // written either, and nothing above names it. The decision setup is not among them: it goes out
    // with General whichever tab draws it.
    const skipped = [...plan.sections].filter(
      (item) =>
        item !== "decisions" &&
        !(voiceAgent && item === "behavior") &&
        !drawn(item) &&
        dirty[item],
    );
    if (skipped.length > 0) {
      showToast(
        t(
          "editor.hiddenTabsPending",
          "Changes on {{tabs}} were not saved: this agent does not use those tabs as it is set up now. Switch it back to save them, or discard them.",
          { tabs: skipped.map(tabName).join(", ") },
        ),
        "error",
      );
      return;
    }
    // Back to the tab the operator was on when the save took them elsewhere, and only from a tab the
    // save itself opened: one the operator moved to while the request was out keeps them there.
    const now = tabRef.current;
    if (plan.wentTo === now && plan.returnTo !== null && plan.returnTo !== now)
      openTab(plan.returnTo);
  }

  async function askDelete() {
    // Confirm against the PERSISTED name (the backend compares the same), so an unsaved rename can't
    // produce a confirm phrase the operator is unable to match.
    const confirmName = syncedAgentRef.current?.name ?? name;
    const held = id ? heldText(t, await agentStopPreview(id, true)) : null;
    const warning = t(
      "editor.deleteWarning",
      'This permanently deletes "{{name}}", including its Agent instructions, tool permissions, and behavior settings. Every inbox is detached. Shared tools, knowledge bases, and integrations remain.',
      { name: confirmName },
    );
    strongDelete.open({
      title: t("editor.deleteTitle", "Delete agent"),
      warning: held === null ? warning : `${warning} ${held}`,
      confirmPhrase: confirmName,
      confirmLabel: t("editor.deleteConfirmLabel", "Type {{name}} to confirm", {
        name: confirmName,
      }),
      actionLabel: t("common.delete", "Delete"),
      onConfirm: async (password) => {
        const { error: err } = await api.api.v1
          .agents({ id })
          .delete({ confirmName, password });
        if (err) {
          showToast(
            apiErrorMessage(err) ||
              t(
                "editor.deleteError",
                "Could not delete. Check your password and try again.",
              ),
            "error",
          );
          throw err; // keep the dialog open
        }
        showToast(t("editor.deleted", "Agent deleted."), "success");
        navigate("/agents");
      },
    });
  }

  // Asked when the switch goes off in the form, so the answer is on screen before the save, and for an
  // agent that is already off, which may hold conversations from before.
  const savedOn = syncedAgentRef.current?.enabled;
  const [stopPreview, setStopPreview] = useState<HeldPreview | null>(null);
  const [heldUnread, setHeldUnread] = useState(false);
  const [releasing, setReleasing] = useState(false);
  // What the button was clicked on, while that is being moved.
  const [released, setReleased] = useState<HeldPreview | null>(null);
  useEffect(() => {
    setStopPreview(null);
    setReleased(null);
    setHeldUnread(false);
    if (!id || enabled || savedOn === undefined) return;
    let alive = true;
    void agentStopPreview(id).then((preview) => {
      if (!alive) return;
      setStopPreview(preview);
      setHeldUnread(preview === null);
    });
    return () => {
      alive = false;
    };
  }, [id, enabled, savedOn]);
  // Asked again while the page says they are being moved, so that does not stay over one that failed or
  // was left behind.
  useEffect(() => {
    if (!id || !released) return;
    let alive = true;
    const timer = setInterval(async () => {
      const preview = await agentStopPreview(id);
      if (!alive || !preview) return;
      if (preview.count === 0) clearInterval(timer);
      else if (preview.failing || !preview.underway) {
        setStopPreview(preview);
        setReleased(null);
      }
    }, HELD_RECHECK_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id, released]);
  async function releaseHeld(held: HeldPreview) {
    if (!id) return;
    setReleasing(true);
    try {
      const { data, error: err } = await api.api.v1
        .agents({ id })
        ["held-conversations"].release.post();
      if (err) throw err;
      // Somebody moved them since the number was read: nothing is left to say.
      if (data?.held?.count === 0) setStopPreview(data.held);
      else setReleased(held);
    } catch (e) {
      showToast(
        apiErrorMessage(e) ||
          t("held.releaseError", "Could not release the conversations."),
        "error",
      );
    } finally {
      setReleasing(false);
    }
  }
  // Only for the agent some inbox has as its own, whatever its mode: with no inbox, or only watching one
  // another agent answers, its switch opens nothing. Nor does a voice agent's.
  const offNote =
    voiceAgent || !stopPreview?.answers
      ? null
      : t(
          "editor.offNote",
          "While it is off, a customer's message opens the conversation for the team.",
        );
  // One notice at a time, and none for an agent that is off and holds nothing.
  function heldNotice(): HeldNotice | null {
    if (enabled || savedOn === undefined) return null;
    if (savedOn) {
      const text = [
        stopPreview !== null || heldUnread
          ? heldOnSaveText(t, stopPreview)
          : null,
        offNote,
      ]
        .filter(Boolean)
        .join(" ");
      return text ? { text } : null;
    }
    if (released) return { text: releasedText(t, released), done: true };
    const text = stillHeldText(t, stopPreview);
    if (text === null || stopPreview === null) return null;
    // One that is failing is tried again by itself.
    if (stopPreview.failing) return { text };
    return {
      text,
      action: {
        label: releaseLabel(t, stopPreview),
        busy: releasing,
        run: () => releaseHeld(stopPreview),
      },
    };
  }

  // Shared onScheduleSaved handler: re-fetches hours then sets the saved id.
  const onScheduleSaved = (savedId: string, setter: (v: string) => void) => {
    void loadHours().then(() => setter(savedId));
  };

  const openTab = (key: TabKey) => {
    if (!mountedRef.current) return;
    setPicked(key === urlTabRef.current ? null : key);
  };

  // The order follows the work: set the agent up (General, then its kind's own settings), give it
  // tools and knowledge, try it in the Playground, and only then connect it to a channel. Every kind
  // draws a subset of this one list, so they share the order.
  const tabs: TabItem[] = [
    {
      key: "general",
      label: t("editor.tab.general", "General"),
      icon: Sparkles,
      // NOTE: The engine and the classifier are drawn here, so a pending change to them lights
      // this dot too.
      dirty: dirty.general || decisionsHeadDirty,
    },
    {
      key: "call",
      label: t("editor.tab.call", "Call settings"),
      icon: Phone,
      dirty: dirty.behavior,
    },
    {
      key: "decisions",
      label: t("editor.tab.decisions", "Questions and rules"),
      icon: ListChecks,
      dirty: dirty.decisions,
    },
    {
      key: "behavior",
      label: t("editor.tab.behavior", "Behavior"),
      icon: Clock,
      dirty: dirty.behavior,
    },
    {
      key: "guardrails",
      label: t("editor.tab.guardrails", "Guardrails"),
      icon: ShieldCheck,
      dirty: dirty.guardrails,
    },
    {
      key: "channelRedirect",
      label: t("editor.tab.channelRedirect", "Redirect"),
      icon: Share2,
      dirty: dirty.channelRedirect,
    },
    {
      key: "tools",
      label: t("editor.tab.tools", "Tools"),
      icon: Wrench,
      dirty: dirty.tools,
    },
    {
      key: "knowledge",
      label: t("editor.tab.knowledge", "Knowledge"),
      icon: BookOpen,
      dirty: dirty.knowledge,
    },
    {
      key: "proactive",
      label: t("editor.tab.proactive", "Proactive messages"),
      icon: Megaphone,
    },
    {
      key: "playground",
      label: t("editor.tab.playground", "Playground"),
      icon: MessageSquare,
    },
    {
      key: "channels",
      label: t("editor.tab.channels", "Channels"),
      icon: RadioTower,
    },
  ];
  const visibleTabs = voiceAgent
    ? tabs.filter((item) => VOICE_AGENT_TABS.has(item.key))
    : watcher
      ? tabs.filter((item) => watcherTabKeys(engine).has(item.key))
      : tabs.filter((item) => item.key !== "decisions" && item.key !== "call");
  // The header's last crumb is drawn from the URL, which keeps its tab while an edit is unsaved
  // (agents#1647), so it names the tab on screen instead.
  useBreadcrumbLabel(
    id && picked ? `/agents/${id}/${urlTab}` : null,
    picked ? (tabs.find((item) => item.key === picked)?.label ?? null) : null,
  );

  // One value for the card at the top and the compact line in every tab's save bar, so the two can
  // only show together and offer the same actions.
  const stale = staleNoticeOf(staleNotice, conflictRetry, {
    reload: () => void load(),
    clear: () => {
      setStaleNotice(false);
      setConflictRetry(null);
    },
    dismiss: () => setStaleNotice(false),
  });

  const page = (
    <PageContainer className="flex min-h-full flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <Link
          to="/agents"
          className="text-text-muted hover:text-text-primary inline-flex w-fit items-center gap-1.5 text-sm"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          {t("editor.back", "Back to agents")}
        </Link>
        {backToConversation && (
          <Link
            to={backToConversation}
            className="text-accent inline-flex w-fit items-center gap-1.5 text-sm hover:underline"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            {t("editor.backToConversation", "Back to the conversation")}
          </Link>
        )}
      </div>

      <DataBoundary
        loading={loading}
        error={error}
        onRetry={load}
        errorLabel={t("editor.error", "Could not load the agent.")}
        skeleton={<AgentEditorSkeleton />}
      >
        {catalog && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Settings2 className="text-accent h-6 w-6" aria-hidden="true" />
                <h1 className="text-text-primary truncate text-xl font-semibold">
                  {name || t("editor.untitled", "Untitled agent")}
                </h1>
                <Badge variant={enabled ? "success" : "secondary"}>
                  {enabled
                    ? t("common.enabled", "Enabled")
                    : t("common.disabled", "Disabled")}
                </Badge>
                {agentMode === "test" && <TestModeBadge state="agent" />}
                {agentMode === "monitoring" && <MonitoringBadge />}
                {anyDirty && (
                  <Badge
                    variant="warning"
                    className="inline-flex items-center gap-1.5"
                  >
                    <span
                      className="bg-warning h-1.5 w-1.5 rounded-full"
                      aria-hidden="true"
                    />
                    {t("editor.unsavedChanges", "Unsaved changes")}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {anyDirty && (
                  <Button variant="secondary" size="sm" onClick={askDiscardAll}>
                    {t("editor.discardAll", "Discard all")}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const suggested = t(
                      "editor.cloneDefaultName",
                      "{{name}} (copy)",
                      { name },
                    );
                    cloneNameDefaultRef.current = suggested;
                    setCloneName(suggested);
                    // NOTE: The component outlives the dialog, so a mark from the last session is still held here.
                    cloneRefusal.clear();
                    cloneModal.open();
                  }}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  {t("editor.clone", "Clone")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => exportModal.open()}
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  {t("editor.export", "Export")}
                </Button>
              </div>
            </div>

            <Tabs
              items={visibleTabs}
              value={tab}
              // NOTE: Preserve the ?from origin across tab switches so the "back to conversation" link
              // survives navigation within the editor.
              onChange={(k) => openTab(k as TabKey)}
              aria-label={t("editor.tabs", "Agent settings")}
            />
            {watcher && tab === "general" && (
              <p className="text-text-muted text-xs">
                {decides
                  ? t(
                      "editor.monitoringTabsHintDecisions",
                      "This agent only observes, so the tabs for answering are hidden. What it asks and what each answer does is under Questions and rules; when it looks is under Behavior.",
                    )
                  : t(
                      "editor.monitoringTabsHint",
                      "This agent only observes, so the tabs for answering are hidden. What it does comes from its instructions and the tools allowed in Tools; when it looks is under Behavior.",
                    )}
              </p>
            )}

            <StaleNoticeCard notice={stale} />

            {/* Import warnings: the exact messages from the import, threaded from AgentsPage.
                Dismissible once — they describe a past action, not the current config state. */}
            {importWarnings.length > 0 && (
              <div
                role="alert"
                className="border-warning bg-warning-soft flex items-start gap-2 rounded-lg border px-4 py-3"
              >
                <TriangleAlert
                  className="text-warning mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                {/* The body fills the row (flex-1) so each warning's "Review" link right-aligns to the
                    section edge, not to the longest message; the X lives in the header beside the title. */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-text-primary text-sm font-medium">
                      {t(
                        "editor.importWarningsTitle",
                        "Imported with warnings",
                      )}
                    </p>
                    <button
                      type="button"
                      onClick={() => setImportWarnings([])}
                      aria-label={t("common.dismiss", "Dismiss")}
                      className="text-text-muted hover:text-text-primary -mt-0.5 shrink-0 rounded"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                  <ul className="mt-1 flex flex-col gap-1">
                    {importWarnings.map((w) => (
                      <li
                        // NOTE: The import de-dupes by (code + params), so this is unique per warning.
                        key={`${w.code}:${JSON.stringify(w.params ?? {})}`}
                        className="flex items-baseline justify-between gap-3"
                      >
                        <span className="text-text-secondary min-w-0 text-xs">
                          {importWarningMessage(w, t)}
                        </span>
                        {w.target &&
                          (!watcher ||
                            w.target.kind !== "agentField" ||
                            watcherSectionReachable(
                              w.target.tab,
                              w.target.sectionId,
                              engine,
                            )) && (
                            <button
                              type="button"
                              onClick={() => goToImportWarning(w)}
                              className="text-accent shrink-0 rounded text-xs font-medium hover:underline focus-visible:underline"
                            >
                              {t("editor.importWarningReview", "Review")}
                            </button>
                          )}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {/* Live config health: features enabled without a credential to run them. Persists
                (not dismissible) since it reflects the CURRENT config; "Go to" deep-links to the field. */}
            {(configIssues.length > 0 || voiceCallWarning) && (
              <div className="border-warning bg-warning-soft flex flex-col gap-2 rounded-lg border px-4 py-3">
                <div className="flex items-start gap-2">
                  <TriangleAlert
                    className="text-warning mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <p className="text-text-primary text-sm font-medium">
                    {t("editor.configIssuesTitle", "Configuration warnings")}
                  </p>
                </div>
                <ul className="flex flex-col gap-1">
                  {voiceCallWarning && (
                    <li className="flex items-baseline justify-between gap-3 pl-6">
                      <span className="text-text-secondary min-w-0 text-xs">
                        {voiceCallWarning.message}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          goToEditorTarget({
                            tab: "general",
                            sectionId: "general-voice",
                          })
                        }
                        className="text-accent shrink-0 rounded text-xs font-medium hover:underline focus-visible:underline"
                      >
                        {voiceCallWarning.action}
                      </button>
                    </li>
                  )}
                  {configIssues.map((issue) => (
                    <li
                      key={
                        issue.field ??
                        issue.knowledgeBaseId ??
                        `${issue.key}:${issue.mcpConnectionName ?? ""}`
                      }
                      className="flex items-baseline justify-between gap-3 pl-6"
                    >
                      <span className="text-text-secondary min-w-0 text-xs">
                        {issueMessage(issue)}
                      </span>
                      {issueHasAction(issue) && (
                        <button
                          type="button"
                          onClick={() => goToIssue(issue)}
                          className="text-accent shrink-0 rounded text-xs font-medium hover:underline focus-visible:underline"
                        >
                          {issueActionLabel(issue)}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* The refusal the server just sent about a control on ANOTHER tab. Not dismissible and not
                a toast: the sentence is the only copy of the reason, and a toast takes it away after
                five seconds while the input it is about is still refused. It goes when the operator
                answers the refusal, or when they reach the tab that draws the mark. */}
            {refusalRows.length > 0 && (
              <div ref={bannerRef} className="flex scroll-mt-4 flex-col gap-2">
                {refusalRows.map((entry) => (
                  <div
                    key={entry.section}
                    role="alert"
                    className="border-error bg-error-soft flex items-baseline justify-between gap-3 rounded-lg border px-4 py-3"
                  >
                    <span className="text-text-primary min-w-0 text-sm">
                      {entry.message}
                      {entry.noControl && (
                        <span className="text-text-secondary block text-xs">
                          {t(
                            "editor.refusalNoControl",
                            "This value has no field in the console, so it can only be changed through the API.",
                          )}
                        </span>
                      )}
                    </span>
                    {entry.target && (
                      <button
                        type="button"
                        onClick={() =>
                          entry.target && goToEditorTarget(entry.target)
                        }
                        className="text-accent shrink-0 rounded text-xs font-medium hover:underline focus-visible:underline"
                      >
                        {t("editor.goToIssue", "Fix")}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {tab === "general" && (
              <CallFloorContext.Provider value={callFloor}>
                <GeneralTab
                  nameError={refusal.at("name", currentRef.current.name)}
                  promptError={refusal.at(
                    "systemPrompt",
                    currentRef.current.systemPrompt,
                  )}
                  modelCredentialError={refusal.at(
                    "modelConfig.credentialRef",
                    currentRef.current["modelConfig.credentialRef"],
                  )}
                  availability={promptAvailability}
                  conditionAttributes={conditionAttributes}
                  name={name}
                  setName={setName}
                  systemPrompt={systemPrompt}
                  setSystemPrompt={setSystemPrompt}
                  enabled={enabled}
                  setEnabled={setEnabled}
                  heldNotice={heldNotice()}
                  mode={agentMode}
                  setMode={setAgentMode}
                  model={model}
                  setModel={setModel}
                  modelCredBaseUrl={modelCredBaseUrl}
                  dirty={
                    voiceAgent
                      ? dirty.general || dirty.behavior
                      : dirty.general || decisionsHeadDirty
                  }
                  saving={saving}
                  onSave={() => void saveFromBar()}
                  onDiscard={
                    voiceAgent
                      ? () => {
                          revertGeneral();
                          revertBehavior();
                        }
                      : revertGeneral
                  }
                  watcher={
                    watcher
                      ? {
                          engineCards: (
                            <EngineCards
                              engine={engine}
                              onChange={switchEngine}
                              missing={
                                decides ? (
                                  <DecisionsSetupMissing
                                    issues={decisionsSetupIssues}
                                    onOpenDecisions={() => openTab("decisions")}
                                    timing={timingUnchosen}
                                    onOpenBehavior={() => openTab("behavior")}
                                    showErrors={decisionsAttempted}
                                  />
                                ) : null
                              }
                            />
                          ),
                          decides,
                          classifier:
                            decides && observation.decisions ? (
                              <Card
                                id="general-classifier"
                                className="flex scroll-mt-4 flex-col gap-4"
                              >
                                <div>
                                  <h3 className="text-text-primary text-sm font-medium">
                                    {t(
                                      "editor.classifierSection",
                                      "Classifier",
                                    )}
                                  </h3>
                                  <p className="text-text-muted text-xs">
                                    {t(
                                      "editor.classifierSectionHint",
                                      "The service that answers the questions about each conversation.",
                                    )}
                                  </p>
                                </div>
                                <ClassifierFields
                                  decisions={observation.decisions}
                                  storedDecisions={decisionsBaseline(
                                    observation,
                                  )}
                                  setDecisions={(next) =>
                                    setObservation((prev) =>
                                      editDecisions(prev, next),
                                    )
                                  }
                                  credentialError={refusal.at(
                                    "settings.monitoring.decisions.credentialRef",
                                    currentRef.current[
                                      "settings.monitoring.decisions.credentialRef"
                                    ],
                                  )}
                                  serverRefusal={decisionsRefusalStanding(
                                    decisionsRefused,
                                    decisionsBlockToStore(
                                      observation,
                                      true,
                                      customTools?.all ?? null,
                                    ),
                                  )}
                                />
                              </Card>
                            ) : null,
                        }
                      : undefined
                  }
                  voice={
                    voiceAgent
                      ? {
                          voiceCard,
                          instructionsNote:
                            calls.ttsModel === "eleven_flash_v2_5"
                              ? t(
                                  "editor.voiceFlashInstructions",
                                  "With the Flash voice model, write phone numbers, dates and times in words here.",
                                )
                              : null,
                        }
                      : undefined
                  }
                  onOpenPlayground={watcher ? undefined : openPlayground}
                  onDelete={askDelete}
                  previewVars={playgroundChat.promptVars}
                  catalog={voiceAgent ? voiceToolCatalog(catalog) : catalog}
                  grants={grants}
                />
              </CallFloorContext.Provider>
            )}

            {tab === "channels" && voiceAgent && (
              <VoiceChannelsTab
                agentId={id}
                testMode={
                  (syncedAgentRef.current?.mode ?? agentMode) === "test"
                }
                // NOTE: Saved, like the mode: a call routes on the stored switch (`answers`).
                disabled={syncedAgentRef.current?.enabled === false}
              />
            )}

            {tab === "channels" && !voiceAgent && (
              <ChannelsTab
                agentId={id}
                agentName={name}
                // NOTE: The SAVED mode, not the one General is editing: binding acts immediately
                // and the server judges the STORED agent, so a draft flipped to monitoring would
                // route the call to the observer endpoint and be refused, on a switch with no save
                // behind it.
                mode={
                  syncedAgentRef.current
                    ? normalizeAgentMode(syncedAgentRef.current.mode)
                    : agentMode
                }
                onBindingChanged={() => {
                  setServerSyncTick((n) => n + 1);
                }}
              />
            )}

            {tab === "proactive" && !voiceAgent && !watcher && id && (
              <ProactiveMessagesTab agentId={id} />
            )}

            {tab === "call" && voiceAgent && (
              <div className="flex grow flex-col gap-4">
                <CallSettings calls={calls} setCalls={setCalls} />
                <TabActionBar
                  dirty={dirty.general || dirty.behavior}
                  saving={saving}
                  onSave={() => void saveFromBar()}
                  onDiscard={() => {
                    revertGeneral();
                    revertBehavior();
                  }}
                  onOpenPlayground={openPlayground}
                />
              </div>
            )}

            {tab === "tools" && (
              <CallFloorContext.Provider value={callFloor}>
                <ToolsTab
                  agentId={id}
                  conditionAttributes={conditionAttributes}
                  observing={watcher}
                  voice={voiceAgent}
                  decides={decides}
                  catalog={catalog}
                  grants={grants}
                  onChange={setGrants}
                  onCatalogChange={refreshCatalog}
                  transferWithSummary={transferWithSummary}
                  setTransferWithSummary={setTransferWithSummary}
                  handoff={handoff}
                  setHandoff={setHandoff}
                  kanbanInstructions={kanbanInstructions}
                  setKanbanInstructions={setKanbanInstructions}
                  kanbanRequireBasis={kanbanRequireBasis}
                  setKanbanRequireBasis={setKanbanRequireBasis}
                  customAttributeInstructions={customAttributeInstructions}
                  setCustomAttributeInstructions={
                    setCustomAttributeInstructions
                  }
                  crossInboxCase={crossInboxCase}
                  setCrossInboxCase={setCrossInboxCase}
                  sendImage={sendImage}
                  setSendImage={setSendImage}
                  conversationPriority={conversationPriority}
                  setConversationPriority={setConversationPriority}
                  resolveConversation={resolveConversation}
                  setResolveConversation={setResolveConversation}
                  labelInstructions={labelInstructions}
                  setLabelInstructions={setLabelInstructions}
                  protectedLabels={protectedLabels}
                  setProtectedLabels={setProtectedLabels}
                  allowedLabels={allowedLabels}
                  setAllowedLabels={setAllowedLabels}
                  outsideAllowedLabels={outsideAllowedLabels}
                  setOutsideAllowedLabels={setOutsideAllowedLabels}
                  labelRemoval={labelRemoval}
                  setLabelRemoval={setLabelRemoval}
                  writableAttributes={writableAttributes}
                  setWritableAttributes={setWritableAttributes}
                  updateKanbanTaskInstructions={updateKanbanTaskInstructions}
                  toolPreconditions={toolPreconditions}
                  setToolPreconditions={setToolPreconditions}
                  choiceCheck={choiceCheck}
                  setChoiceCheck={setChoiceCheck}
                  agentModel={{
                    provider: modelAfterSave.provider,
                    credentialRef: modelAfterSave.credentialRef,
                    baseURL: modelAfterSaveBaseUrl,
                  }}
                  choiceCheckCredBaseUrl={vaultBaseUrl(
                    choiceCheck.credentialRef,
                  )}
                  choiceCheckCredentialError={
                    refusal.at(
                      "settings.choiceCheck.credentialRef",
                      currentRef.current["settings.choiceCheck.credentialRef"],
                    ) ?? undefined
                  }
                  setUpdateKanbanTaskInstructions={
                    setUpdateKanbanTaskInstructions
                  }
                  mcpTools={mcpTools}
                  setMcpTools={setMcpTools}
                  mcpInstructions={mcpInstructions}
                  setMcpInstructions={setMcpInstructions}
                  mcpCollapsed={mcpCollapsed}
                  setMcpCollapsed={setMcpCollapsed}
                  integrationCollapsed={integrationCollapsed}
                  setIntegrationCollapsed={setIntegrationCollapsed}
                  refusals={{
                    handoffInstructions: refusal.at(
                      "handoff.instructions",
                      currentRef.current["handoff.instructions"],
                    ),
                    kanbanInstructions: refusal.at(
                      "kanban.instructions",
                      currentRef.current["kanban.instructions"],
                    ),
                    attributeInstructions: refusal.at(
                      "toolGuidance.set_custom_attribute",
                      currentRef.current["toolGuidance.set_custom_attribute"],
                    ),
                    labelInstructions: refusal.at(
                      "toolGuidance.set_labels",
                      currentRef.current["toolGuidance.set_labels"],
                    ),
                    updateKanbanInstructions: refusal.at(
                      "toolGuidance.update_kanban_task",
                      currentRef.current["toolGuidance.update_kanban_task"],
                    ),
                    priorityInstructions: refusal.at(
                      "toolGuidance.set_conversation_priority",
                      currentRef.current[
                        "toolGuidance.set_conversation_priority"
                      ],
                    ),
                  }}
                  dirty={dirty.tools}
                  saving={saving}
                  onSave={() => void saveFromBar()}
                  onDiscard={revertTools}
                  onOpenPlayground={watcher ? undefined : openPlayground}
                />
              </CallFloorContext.Provider>
            )}

            {tab === "knowledge" && (
              <CallFloorContext.Provider value={callFloor}>
                <KnowledgeTab
                  catalog={voiceAgent ? voiceToolCatalog(catalog) : catalog}
                  suggestions={!voiceAgent}
                  grants={grants}
                  onChange={setGrants}
                  onCatalogChange={refreshCatalog}
                  review={review}
                  setReview={setReview}
                  // NOTE: The model this save writes and its effective endpoint, as Behavior's overrides read it.
                  agentModel={{
                    provider: modelAfterSave.provider,
                    credentialRef: modelAfterSave.credentialRef,
                    baseURL: modelAfterSaveBaseUrl,
                  }}
                  reviewCredBaseUrl={vaultBaseUrl(review.credentialRef)}
                  reviewCredentialError={
                    refusal.at(
                      "settings.knowledge.suggestionReview.credentialRef",
                      currentRef.current[
                        "settings.knowledge.suggestionReview.credentialRef"
                      ],
                    ) ?? undefined
                  }
                  dirty={dirty.knowledge}
                  saving={saving}
                  onSave={() => void saveFromBar()}
                  onDiscard={revertKnowledge}
                  onOpenPlayground={watcher ? undefined : openPlayground}
                />
              </CallFloorContext.Provider>
            )}

            {tab === "decisions" && decides && observation.decisions && (
              <div
                className="flex grow flex-col gap-4"
                data-problems-root="decisions"
              >
                <DecisionsFields
                  agentId={id}
                  savedAt={loadedUpdatedAtRef.current}
                  storedBlock={decisionsBlockFingerprint(
                    observation.storedDecisions,
                  )}
                  storedDecisions={decisionsBaseline(observation)}
                  savedDecisions={observation.storedDecisions}
                  storedRuleCount={
                    Array.isArray(observation.storedDecisions?.rules)
                      ? observation.storedDecisions.rules.length
                      : 0
                  }
                  decisions={observation.decisions}
                  setDecisions={(next) =>
                    setObservation((prev) => editDecisions(prev, next))
                  }
                  serverRefusal={decisionsRefusalStanding(
                    decisionsRefused,
                    decisionsBlockToStore(
                      observation,
                      true,
                      customTools?.all ?? null,
                    ),
                  )}
                  granted={rulesGranted}
                  customTools={customTools?.all ?? null}
                  grantsPending={toolGrantsPending}
                  grantWriting={saving}
                  onGrantTool={(tool) => void grantNativeTool(tool)}
                  onOpenTools={(tool) => {
                    const custom = customTools?.all.get(tool);
                    goToEditorTarget({
                      tab: "tools",
                      sectionId: custom
                        ? `tools-${custom.kind}`
                        : nativeToolAnchor(tool),
                    });
                  }}
                  onOpenGeneral={() => openTab("general")}
                  showErrors={decisionsAttempted}
                />
                <TabActionBar
                  dirty={dirty.decisions}
                  saving={saving}
                  onSave={() => void saveFromBar()}
                  onDiscard={revertDecisions}
                />
              </div>
            )}

            {tab === "behavior" && (
              <BehaviorTab
                agentId={id}
                agentName={name}
                companyName={tenantName}
                langfuseSendContent={langfuseSendContent}
                savedObservability={savedObservability}
                hours={hours}
                businessHoursId={businessHoursId}
                setBusinessHoursId={setBusinessHoursId}
                awayEnabled={awayEnabled}
                setAwayEnabled={setAwayEnabled}
                awayMessage={awayMessage}
                setAwayMessage={setAwayMessage}
                outOfHours={outOfHours}
                setOutOfHours={setOutOfHours}
                followUpHoursId={followUpHoursId}
                setFollowUpHoursId={setFollowUpHoursId}
                debounce={debounce}
                setDebounce={setDebounce}
                stt={stt}
                setStt={setStt}
                sttCredBaseUrl={sttCredBaseUrl}
                contactAuth={contactAuth}
                setContactAuth={setContactAuth}
                tts={tts}
                setTts={setTts}
                // NOTE: The model this save writes (see modelAfterSave above), and its EFFECTIVE
                // endpoint: a credential that carries its own wins over the typed field, exactly as
                // the runtime resolves it.
                agentModelProvider={modelAfterSave.provider}
                agentModelName={modelAfterSave.model}
                agentModelCredentialRef={modelAfterSave.credentialRef}
                agentModelBaseUrl={modelAfterSaveBaseUrl}
                callFloor={callFloor}
                draftPrompt={systemPrompt}
                ttsNormalizeCredBaseUrl={ttsNormalizeCredBaseUrl}
                split={split}
                setSplit={setSplit}
                signature={signature}
                setSignature={setSignature}
                signatureSeed={signatureSeed}
                serviceWindow={serviceWindow}
                setServiceWindow={setServiceWindow}
                followUp={followUp}
                setFollowUp={setFollowUp}
                snoozedFollowUp={snoozedFollowUp}
                setSnoozedFollowUp={setSnoozedFollowUp}
                followUpModel={followUpModel}
                setFollowUpModel={setFollowUpModel}
                followUpModelCredBaseUrl={vaultBaseUrl(
                  followUpModel.credentialRef,
                )}
                redirectSuppressesFollowUp={
                  channelRedirect.enabled &&
                  (channelRedirect.entryInboxId !== "" ||
                    channelRedirect.widgetInboxId !== null)
                }
                vision={vision}
                setVision={setVision}
                visionCredBaseUrl={visionCredBaseUrl}
                memoryCredBaseUrl={memoryCredBaseUrl}
                modelFallbackCredBaseUrl={modelFallbackCredBaseUrl}
                limits={limits}
                setLimits={setLimits}
                memory={memory}
                setMemory={setMemory}
                mode={agentMode}
                observation={observation}
                setObservation={setObservation}
                observationAttempted={decisionsAttempted}
                modelFallback={modelFallback}
                setModelFallback={setModelFallback}
                observability={observability}
                setObservability={setObservability}
                takeover={takeover}
                setTakeover={setTakeover}
                conversationNotes={conversationNotes}
                setConversationNotes={setConversationNotes}
                readReceipt={readReceipt}
                setReadReceipt={setReadReceipt}
                otherInboxes={otherInboxes}
                setOtherInboxes={setOtherInboxes}
                attributeContext={attributeContext}
                setAttributeContext={setAttributeContext}
                contactFields={contactFields}
                setContactFields={setContactFields}
                onScheduleSaved={onScheduleSaved}
                refusals={{
                  sttCredential: refusal.at(
                    "settings.stt.credentialRef",
                    currentRef.current["settings.stt.credentialRef"],
                  ),
                  ttsCredential: refusal.at(
                    "settings.tts.credentialRef",
                    currentRef.current["settings.tts.credentialRef"],
                  ),
                  ttsNormalizeCredential: refusal.at(
                    "settings.tts.normalizeCredentialRef",
                    currentRef.current["settings.tts.normalizeCredentialRef"],
                  ),
                  ttsFallbackCredential: refusal.at(
                    "settings.tts.fallbackCredentialRef",
                    currentRef.current["settings.tts.fallbackCredentialRef"],
                  ),
                  visionCredential: refusal.at(
                    "settings.vision.credentialRef",
                    currentRef.current["settings.vision.credentialRef"],
                  ),
                  visionExtractionPrompt: refusal.at(
                    "vision.extractionPrompt",
                    currentRef.current["vision.extractionPrompt"],
                  ),
                  ttsSpokenNoticeText: refusal.at(
                    "tts.spokenNoticeText",
                    currentRef.current["tts.spokenNoticeText"],
                  ),
                  ttsTextChoiceNote: refusal.at(
                    "tts.textChoiceNote",
                    currentRef.current["tts.textChoiceNote"],
                  ),
                  contactAuthCredential: refusal.at(
                    "settings.contactAuth.credentialRef",
                    currentRef.current["settings.contactAuth.credentialRef"],
                  ),
                  contactAuthDenyMessage: refusal.at(
                    "contactAuth.denyMessage",
                    currentRef.current["contactAuth.denyMessage"],
                  ),
                  memoryCredential: refusal.at(
                    "settings.memory.compaction.credentialRef",
                    currentRef.current[
                      "settings.memory.compaction.credentialRef"
                    ],
                  ),
                  modelFallbackCredential: refusal.at(
                    "settings.modelFallback.credentialRef",
                    currentRef.current["settings.modelFallback.credentialRef"],
                  ),
                  followUpModelCredential: refusal.at(
                    "settings.followUpModel.credentialRef",
                    currentRef.current["settings.followUpModel.credentialRef"],
                  ),
                  awayMessage: refusal.at(
                    "availability.awayMessage",
                    currentRef.current["availability.awayMessage"],
                  ),
                  followUpSteps: followUp.steps.map((_step, i) =>
                    refusal.at(
                      followUpStepField(i),
                      currentRef.current[followUpStepField(i)],
                    ),
                  ),
                  snoozedFollowUpSteps: snoozedFollowUp.cadences.map(
                    (c, ci) => {
                      const stored = snoozedStoredIndices[ci] ?? null;
                      return c.steps.map((_step, i) =>
                        stored === null
                          ? null
                          : refusal.at(
                              snoozedFollowUpStepField(stored, i),
                              currentRef.current[
                                snoozedFollowUpStepField(stored, i)
                              ],
                            ),
                      );
                    },
                  ),
                }}
                dirty={dirty.behavior}
                saving={saving}
                onSave={() => void saveFromBar()}
                onDiscard={revertBehavior}
                onOpenPlayground={watcher ? undefined : openPlayground}
              />
            )}

            {tab === "guardrails" && (
              <GuardrailsTab
                agentId={id}
                guardrails={guardrails}
                setGuardrails={setGuardrails}
                wholeRules={guardrailsWholeRules}
                storedRules={guardrailsStoredRules}
                goodBaseUrl={guardrailsGoodBaseUrl}
                storedBaseUrl={guardrailsStoredBaseUrl}
                ruleRefusals={guardrailsRuleRefusals}
                guardrailsCredBaseUrl={vaultBaseUrl(
                  guardrails.credentialRef ?? "",
                )}
                groundingCredBaseUrl={vaultBaseUrl(
                  guardrails.factualGrounding.credentialRef ?? "",
                )}
                knowledgeBases={catalog?.knowledgeBases}
                onCatalogChange={refreshCatalog}
                maxToolCalls={
                  readLimitsConfig({ limits: limitsToStored(limits) })
                    .maxToolCalls
                }
                refusals={{
                  credential: refusal.at(
                    "settings.guardrails.credentialRef",
                    currentRef.current["settings.guardrails.credentialRef"],
                  ),
                  decisionsCredential: refusal.at(
                    "settings.guardrails.decisions.credentialRef",
                    currentRef.current[
                      "settings.guardrails.decisions.credentialRef"
                    ],
                  ),
                  customPolicy: refusal.at(
                    "guardrails.customPolicy",
                    currentRef.current["guardrails.customPolicy"],
                  ),
                  groundingScope: refusal.at(
                    "guardrails.factualGrounding.scopeGuidance",
                    currentRef.current[
                      "guardrails.factualGrounding.scopeGuidance"
                    ],
                  ),
                  inputTemplateMessage: refusal.at(
                    "guardrails.input.templateMessage",
                    currentRef.current["guardrails.input.templateMessage"],
                  ),
                  outputTemplateMessage: refusal.at(
                    "guardrails.output.templateMessage",
                    currentRef.current["guardrails.output.templateMessage"],
                  ),
                  outputGenerationPrompt: refusal.at(
                    "guardrails.output.generationPrompt",
                    currentRef.current["guardrails.output.generationPrompt"],
                  ),
                  inputHandoffMessage: refusal.at(
                    "guardrails.input.handoffMessage",
                    currentRef.current["guardrails.input.handoffMessage"],
                  ),
                  outputHandoffMessage: refusal.at(
                    "guardrails.output.handoffMessage",
                    currentRef.current["guardrails.output.handoffMessage"],
                  ),
                  externalUrl: refusal.at(
                    "guardrails.external.url",
                    currentRef.current["guardrails.external.url"],
                  ),
                  externalSecret: refusal.at(
                    "settings.guardrails.external.credentialRef",
                    currentRef.current[
                      "settings.guardrails.external.credentialRef"
                    ],
                  ),
                  groundingCredential: refusal.at(
                    "settings.guardrails.factualGrounding.credentialRef",
                    currentRef.current[
                      "settings.guardrails.factualGrounding.credentialRef"
                    ],
                  ),
                  turnRulePatterns: guardrails.turnReview.rules.map((_r, i) =>
                    refusal.at(
                      turnRulePatternField(i),
                      currentRef.current[turnRulePatternField(i)],
                    ),
                  ),
                }}
                dirty={dirty.guardrails}
                saving={saving}
                onSave={() => void saveFromBar()}
                onDiscard={revertGuardrails}
              />
            )}

            {tab === "channelRedirect" && (
              <ChannelRedirectTab
                channelRedirect={channelRedirect}
                setChannelRedirect={setChannelRedirect}
                agentId={id}
                dirty={dirty.channelRedirect}
                saving={saving}
                onSave={() => void saveFromBar()}
                onDiscard={revertChannelRedirect}
                onOpenPlayground={openPlayground}
                onGoToChannels={() => navigate(`/agents/${id}/channels`)}
              />
            )}

            {tab === "playground" && voiceAgent && (
              <VoicePlayground
                agentId={id}
                provider={calls.provider}
                // The saved version can still be called while a removal of its key is unsaved.
                hasKey={playgroundHasKey(
                  calls,
                  syncedAgentRef.current?.settings,
                )}
                unsaved={
                  dirty.general ||
                  dirty.behavior ||
                  dirty.tools ||
                  dirty.knowledge
                }
                liveness={liveness(
                  syncedAgentRef.current?.mode ?? agentMode,
                  agentMode,
                )}
                onSave={
                  dirty.tools || dirty.knowledge
                    ? undefined
                    : () => saveFromBar()
                }
                onOpenGeneral={() => openTab("general")}
              />
            )}

            {tab === "playground" && !voiceAgent && (
              <PlaygroundTab
                chat={playgroundChat}
                agentId={id}
                missingConfig={playgroundMissing}
                capabilities={playgroundCapabilities}
                toolsDirty={toolsDirty}
              />
            )}

            {/* Floating playground panel over the other tabs (opened from the save bar's "Test in
                playground" button): tweak config + test live without leaving. */}
            {tab !== "playground" && !voiceAgent && (
              <PlaygroundFab
                chat={playgroundChat}
                agentId={id}
                missingConfig={playgroundMissing}
                capabilities={playgroundCapabilities}
                toolsDirty={toolsDirty}
                open={playgroundOpen}
                onOpenChange={setPlaygroundOpen}
              />
            )}
          </>
        )}
      </DataBoundary>

      <Modal
        modal={fillCredModal}
        title={
          fillCredModal.payload?.readable === false
            ? t("vault.reenterTitle", "Enter the credential again")
            : t("vault.fillTitle", "Fill pending credential")
        }
      >
        {fillCredModal.payload && (
          <CredentialForm
            mode="update"
            requireValue
            initialId={fillCredModal.payload.id}
            initialName={fillCredModal.payload.name}
            initialKind={fillCredModal.payload.kind ?? "generic"}
            initialBaseUrl={fillCredModal.payload.baseUrl ?? undefined}
            initialParamName={fillCredModal.payload.paramName ?? undefined}
            initialFieldNames={fillCredModal.payload.fieldNames}
            initialOauth={fillCredModal.payload.oauth}
            onSaved={() => {
              fillCredModal.close();
              // NOTE: Refresh the pending set so the warning clears once the secret is in.
              invalidateVault();
            }}
            onCancel={() => fillCredModal.close()}
          />
        )}
      </Modal>

      <Modal
        modal={cloneModal}
        title={t("editor.cloneTitle", "Clone agent")}
        unsavedChanges={cloneName !== cloneNameDefaultRef.current}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => cloneModal.close()}>
              {t("common.cancel", "Cancel")}
            </Button>
            <Button onClick={doClone}>{t("editor.clone", "Clone")}</Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          {anyDirty && (
            <div className="border-warning/40 bg-warning-soft text-text-secondary rounded-lg border px-3 py-2 text-xs">
              {t(
                "editor.cloneUnsavedNote",
                "Cloning uses the last saved version; your unsaved changes won't be included.",
              )}
            </div>
          )}
          <FormField
            label={t("editor.cloneName", "New agent name")}
            error={cloneRefusal.at("name", cloneName.trim() || undefined)}
          >
            <Input
              value={cloneName}
              onChange={(e) => setCloneName(e.target.value)}
            />
          </FormField>
        </div>
      </Modal>

      <ExportAgentModal
        modal={exportModal}
        anyDirty={anyDirty}
        saving={anySaving}
        onExport={async ({
          includeComponents,
          includeDocuments,
          includeTableRows,
          saveFirst,
        }) => {
          if (saveFirst && !(await saveFromBar(true))) return;
          await doExport(includeComponents, includeDocuments, includeTableRows);
        }}
      />

      {/* KB documents manager, opened from the "index" config-health warning. */}
      {knowledgeManager.modals}

      {/* Edit modals opened from the import-warning "Review" deep-links (reused components). They fetch
          by id and refetch the catalog on save so any in-place tweak reflects without a reload. */}
      <ToolEditModal
        modal={toolEditModal}
        onSaved={() => {
          void refreshCatalog();
        }}
      />
      <CodeToolEditModal
        modal={codeToolEditModal}
        onSaved={() => {
          void refreshCatalog();
        }}
      />
      <McpEditModal
        modal={mcpEditModal}
        onSaved={() => {
          void refreshCatalog();
        }}
      />
      <IntegrationEditModal
        modal={integrationEditModal}
        onSaved={() => {
          void refreshCatalog();
        }}
      />
      {/* Schedule review opened from a reused-business-hours import warning. */}
      <Modal
        modal={businessHoursReviewModal}
        size="lg"
        title={t("hours.editTitle", "Edit schedule")}
      >
        {businessHoursReviewItem && (
          <BusinessHoursForm
            mode="update"
            initial={{
              id: businessHoursReviewItem.id,
              name: businessHoursReviewItem.name,
              timezone: businessHoursReviewItem.timezone,
              windows: businessHoursReviewItem.windows.map((w) => ({ ...w })),
              exceptions: businessHoursReviewItem.exceptions.map((e) => ({
                ...e,
                ranges: e.ranges.map((r) => ({ ...r })),
              })),
            }}
            onSaved={() => businessHoursReviewModal.close()}
            onCancel={() => businessHoursReviewModal.close()}
          />
        )}
      </Modal>

      <StrongConfirmModal modal={strongDelete} />
      <ConfirmDialog modal={confirm} />
    </PageContainer>
  );

  return (
    <StaleNoticeContext.Provider value={stale}>
      <EditorBarContext.Provider value={editorBar}>
        <PlaygroundIsCallContext.Provider value={voiceAgent}>
          {/* Only the drawn tab's fields are mounted, so its bar holds for its own numbers. */}
          <RangeHolds onHeldChange={onRangeHeld}>{page}</RangeHolds>
        </PlaygroundIsCallContext.Provider>
      </EditorBarContext.Provider>
    </StaleNoticeContext.Provider>
  );
}
