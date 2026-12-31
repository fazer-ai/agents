import {
  AlarmClockCheck,
  AlertTriangle,
  ArrowRightLeft,
  BellRing,
  Brain,
  CalendarClock,
  CheckCheck,
  Eye,
  Gauge,
  Image,
  Inbox,
  Layers,
  LifeBuoy,
  ListChecks,
  Megaphone,
  Mic,
  PenLine,
  Play,
  Plus,
  Scissors,
  ScrollText,
  ShieldCheck,
  Square,
  StickyNote,
  Trash2,
  UserCheck,
  UserMinus,
  UserRoundCheck,
  Volume2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ChoiceCards,
  ComboBox,
  type ComboItem,
  CredentialPicker,
  FormField,
  HelpPopover,
  Input,
  ModelPicker,
  NumberInput,
  type ScheduleOption,
  SchedulePicker,
  Select,
  SwitchField,
  Textarea,
  useHoldSave,
} from "@/client/components";
import { Markdown } from "@/client/components/Markdown";
import { useTtsCheckInfo } from "@/client/contexts/AuthContext";
import {
  ChatwootTargetsWarning,
  useChatwootTargets,
} from "@/client/hooks/useChatwootTargets";
import { stopSampleOf, useSamplePlayer } from "@/client/hooks/useSamplePlayer";
import { api } from "@/client/lib/api";
import { credentialCompat } from "@/client/lib/credentialCompat";
import { AGENTS_REPO_URL } from "@/client/lib/navigation";
import {
  STT_DEFAULT_MODEL,
  TTS_DEFAULT_MODEL,
  TTS_DEFAULT_VOICE,
  TTS_PROVIDERS,
  VISION_DEFAULT_MODEL,
} from "@/client/lib/providerDefaults";
import { providerLabel } from "@/client/lib/providerLabels";
import { serverNow, serverNowDate } from "@/client/lib/serverClock";
import { cn } from "@/client/lib/utils";
import { isValidHttpUrl } from "@/client/lib/validation";
import { pickVoiceSample, type VoiceSamples } from "@/client/lib/voiceSample";
import { formatters } from "@/client/pages/admin/database/format";
import { MODEL_FALLBACK_TIMEOUT_DEFAULT_MS } from "@/graph/fallback-settings";
import { MODEL_PROVIDERS } from "@/graph/model-config";
import { PROVIDER_DEFAULT_MODEL } from "@/graph/model-defaults";
import {
  buildPromptVars,
  interpolatePromptVars,
  PROMPT_CONTEXT_VARS,
  PROMPT_PREVIEW_AGENT,
  PROMPT_PREVIEW_COMPANY,
  PROMPT_PREVIEW_CONTACT,
  type PromptRenderOpts,
} from "@/graph/prompt";
import { diagnoseConditionalText } from "@/graph/prompt-conditions";
import { REPLY_AS_TEXT_TOOL } from "@/graph/tools/catalog";
import { inRange, type NumberRange } from "@/lib/number-range";
import { clipText } from "@/lib/text";
import type { AgentMode } from "@/modules/agents/mode";
import {
  CONTACT_AUTH_RANGES,
  DEBOUNCE_RANGES,
  delayRange,
  LIMITS_RANGES,
  MODEL_FALLBACK_RANGES,
  OBSERVABILITY_RANGES,
  SERVICE_WINDOW_RANGES,
  SPLIT_RANGES,
  TTS_SPEAKABLE_RANGES,
  TTS_TIMEOUT_RANGES,
  TTS_VOICE_RANGES,
} from "@/modules/agents/number-ranges";
import {
  EXTRACTION_PROMPT_MAX,
  FOLLOW_UP_INSTRUCTIONS_MAX,
  SIGNATURE_MAX,
  SNOOZED_CADENCE_LABEL_MAX,
  TEMPLATE_MESSAGE_MAX,
} from "@/modules/agents/text-caps";
import type {
  OutOfHoursAction,
  OutOfHoursChoice,
} from "@/modules/availability/away";
import { formatWindowsSummary } from "@/modules/business-hours/announce";
import { SCOPE_MODEL } from "@/modules/chatwoot/attributes";
import {
  CONTACT_FIELDS,
  type ContactField,
  type ContactFieldsConfig,
} from "@/modules/chatwoot/contact-fields";
import { debugModesFrom } from "@/modules/flowlog/debug-mode";
import {
  FULL_DETAIL_ARM_HOURS,
  FULL_DETAIL_RETENTION_DEFAULT_DAYS,
  isFullDetailWindowOpen,
  type ObservabilityConfig,
} from "@/modules/flowlog/settings";
import { FOLLOW_UP_MAX_STEPS } from "@/modules/followups/settings";
import { SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES } from "@/modules/followups/snoozed-settings";
import type {
  ReadReceiptConfig,
  ReadReceiptMode,
} from "@/modules/read-receipt/settings";
import type { TemplateDefinition } from "@/modules/service-window/service";
import {
  SPOKEN_NOTICE_DEFAULT,
  TTS_CHECK_MODES,
  TTS_TIMEOUT_DEFAULT_MS,
  type TtsCheckMode,
  VOICE_CHOICE_TEXT_MAX,
} from "@/modules/tts/settings-shared";
import { visionAcceptsDocuments } from "@/modules/vision/document-support";
import type { VisionReasoningEffort } from "@/modules/vision/output-limits";
import { DEFAULT_EXTRACTION_PROMPT } from "@/modules/vision/prompt-default";
import {
  type CallFloor,
  CallFloorContext,
  CallFloorLine,
  FieldSize,
  ToolTokens,
} from "./CallFloor";
import { ContactAuthConditionList } from "./ContactAuthConditionFields";
import {
  type ContactAuthRuleForm,
  contactAuthGateEmpty,
  contactAuthRuleInvalid,
} from "./contactAuthRuleForm";
import { watcherSectionUsed } from "./editorTabs";
import type { FollowUpModelState } from "./followUpModelFormState";
import { HighlightedPromptEditor } from "./HighlightedPromptEditor";
import { type InboxLabelOption, LabelPicker } from "./LabelPicker";
import { ModelOverrideFields } from "./ModelOverrideFields";
import {
  fallbackIsConfigured,
  fallbackModelIsMissing,
} from "./modelFallbackFormState";
import {
  overrideBaseUrlInvalid,
  overrideBaseUrlUnsupported,
  overrideNeedsOwnCredential,
  overridePicked,
  overridePickerSource,
  overrideProviderChanged,
} from "./modelOverrideForm";
import { ObservationSection } from "./ObservationSection";
import {
  OtherInboxesFields,
  type OtherInboxesState,
  otherInboxesBlocksSave,
} from "./OtherInboxesFields";
import type { ObservationState } from "./observationFormState";
import { ConditionIssueLine } from "./PromptConditions";
import { Section, SectionNav } from "./SectionNav";
import {
  EMPTY_CHOICE,
  type ServiceWindowForm,
  ServiceWindowTemplates,
  TemplateChoiceEditor,
  type TemplateChoiceForm,
  useServiceWindowTemplates,
} from "./ServiceWindowTemplates";
import { type SignatureSeed, signatureOnToggle } from "./signatureFormState";
import {
  newSnoozedStep,
  type SnoozedCadenceState,
  type SnoozedFollowUpIssues,
  type SnoozedFollowUpState,
  snoozedFollowUpBlocksSave,
  snoozedFollowUpIssues,
} from "./snoozedFollowUpFormState";
import { TabActionBar } from "./TabActionBar";
import {
  type TtsFormState,
  ttsFallbackNeedsOwnCredential,
  ttsFallbackProviderChanged,
  ttsNormalizerBaseUrlInvalid,
  ttsNormalizerBaseUrlUnsupported,
  ttsNormalizerNeedsOwnCredential,
  ttsNormalizerOverridePicked,
  ttsNormalizerPickerSource,
  ttsNormalizerProviderChanged,
} from "./ttsFormState";

import type { BehaviorRefusals, Hours } from "./types";

// Transcription providers (mirror src/modules/stt/providers.ts).
const STT_PROVIDERS = [
  "openai",
  "openai-compatible",
  "gemini",
  "elevenlabs",
  "openrouter",
] as const;

// Audio-reply providers (mirror src/modules/tts/providers). The three reply modes are rendered
// inline as <option>s below.

// Image/document extraction providers (mirror src/modules/vision/providers).
const VISION_PROVIDERS = [
  "openai",
  "openai-compatible",
  "gemini",
  "anthropic",
  "openrouter",
] as const;

// Curated ISO-639-1 codes offered for the transcription language, plus an "other" escape that
// reveals a free-text input (any code the provider accepts).
const STT_LANGUAGES = [
  "pt",
  "en",
  "es",
  "fr",
  "de",
  "it",
  "nl",
  "ja",
  "zh",
  "ko",
  "ru",
  "ar",
  "hi",
] as const;

interface DebounceState {
  enabled: boolean;
  windowSeconds: string;
  maxMessagesPerBurst: string;
  maxWindowSeconds: string;
}

interface SttState {
  enabled: boolean;
  provider: string;
  model: string;
  language: string;
  credentialRef: string;
  baseURL: string;
}

// The contact authorization gate (agent.settings.contactAuth). Numbers stay text so a
// half-typed value survives editing; the runtime reader clamps on read and the save normalizes.
export interface ContactAuthState extends ContactAuthRuleForm {
  enabled: boolean;
  // The editor's endpoint switch: with conditions, ask the endpoint about what they let through
  // (saved as `askEndpointAfterRule`); with none, the endpoint decides alone. See
  // readContactAuthEndpointEnabled for how a stored gate reads.
  endpointEnabled: boolean;
  url: string;
  credentialRef: string;
  timeoutMs: string;
  noticeCooldownSeconds: string;
  includeMessageText: boolean;
  denyMessage: string;
  // "perMessage" | "once" — kept as a plain string like every other select in this file; the
  // runtime reader is what decides, and it treats anything but "once" as the default.
  mode: string;
  grantTtlSeconds: string;
  handoffEnabled: boolean;
  handoffTeamId: string;
  // The ChatwootInstance the team above was picked from, recorded with it: a team id belongs to one
  // account, and the runtime only assigns it in that one.
  handoffTeamInstanceId: string;
  // Whether a denial writes the operator's private note.
  operatorNoteEnabled: boolean;
}

interface SplitState {
  enabled: boolean;
  maxChars: string;
  typingWpm: string;
  maxDelayMs: string;
}

// The example context for the signature preview, built through `buildPromptVars` (the function
// production uses), so every variable the chips offer resolves here too. The CONTACT is an example;
// the agent and the company are the operator's OWN, since a signature is mostly those two names.
// The stand-ins cover an agent still being named and a tenant with no company name set. The preview
// RENDERS through <Markdown>: the field is a plain textarea, so the preview is the only place that
// shows whether `**Gi**` lands as bold or as four asterisks.
export function signaturePreviewVars(
  agentName?: string | null,
  companyName?: string | null,
): Record<string, string> {
  return buildPromptVars({
    agentName: agentName?.trim() || PROMPT_PREVIEW_AGENT,
    companyName: companyName?.trim() || PROMPT_PREVIEW_COMPANY,
    ...PROMPT_PREVIEW_CONTACT,
  });
}

// The signature preview, one array per message: repetition is what is being previewed, and under
// `once` it shows WHICH message carries the signature. The message count follows the SPLIT, not the
// frequency: with the split off the agent sends one message. `opts` carries the operator's own
// availability and clock, since `interpolatePromptVars` resolves schedule and time names from it
// (fenced by tests/client/signature-preview-vars.test.ts).
export function signaturePreviewParts(
  sig: SignatureState,
  t: (k: string, d: string) => string,
  vars: Record<string, string>,
  opts: PromptRenderOpts = {},
  splitOn = true,
): string[][] {
  // Interpolated like the signature itself, so the example name in the body and the one a
  // `{{nome_contato}}` in the signature resolves to are the SAME person. A preview that greets Ana
  // and signs off to somebody else teaches the operator the variables do not work.
  const bodies = [
    t("editor.signaturePreviewBody", "Hi {{primeiro_nome}}, all set here."),
    ...(splitOn
      ? [t("editor.signaturePreviewBody2", "Any questions, just ask.")]
      : []),
  ].map((b) => interpolatePromptVars(b, vars, opts));
  // Through the RUNTIME's own interpolation, not a second copy of it: what the preview shows and
  // what the customer receives have to be the same function, including the rule that an unknown
  // placeholder is left standing instead of blanked, which is how a typo stays visible here.
  const text = interpolatePromptVars(sig.text.trim(), vars, opts);
  if (!text) return bodies.map((b) => [b]);
  // The same index `attachSignature` picks, spelled once: every message with `all`, otherwise the
  // first with `top` and the last with `bottom`.
  const signedAt = (i: number): boolean =>
    sig.frequency === "all" ||
    (sig.position === "top" ? i === 0 : i === bodies.length - 1);
  return bodies.map((b, i) =>
    signedAt(i) ? (sig.position === "top" ? [text, b] : [b, text]) : [b],
  );
}

export interface SignatureState {
  enabled: boolean;
  text: string;
  position: "top" | "bottom";
  frequency: "all" | "once";
  separator: "blank" | "--";
}

export interface VisionState {
  enabled: boolean;
  provider: string;
  model: string;
  credentialRef: string;
  baseURL: string;
  extractionPrompt: string;
  // No control on the tab: carried through the save so a value set over the API survives it
  // (./visionFormState).
  maxOutputTokens: number | null;
  reasoningEffort: VisionReasoningEffort | null;
}

export interface LimitsState {
  maxToolCalls: string;
  // Empty string = no ceiling. Kept as text so an operator can clear the field to disable it; the
  // reader turns anything non-positive into null.
  maxHistoryTokens: string;
  // No control on the tab: carried so the save does not delete it (see ./limitsFormState).
  retrySilence: boolean;
  // Empty string = no limit, stored as 0 so it is told apart from a key never set (which reads as
  // the default).
  maxTurnsPerHour: string;
  // Same reading as maxTurnsPerHour.
  maxProactivePerDay: string;
  allowJsonReply: boolean;
}

// The summarizer's block. The four model fields are an OVERRIDE of the agent's model: all blank is
// "run on the agent's model", the default for every agent.
export interface MemoryState {
  compactionEnabled: boolean;
  // Each message reaches the model behind the date it was sent. On by default.
  historyDatesEnabled: boolean;
  provider: string;
  model: string;
  credentialRef: string;
  baseURL: string;
}

// The second provider behind the agent's own. No `enabled` flag of its own, deliberately: a
// fallback exists exactly when a provider AND a model are named, so the switch would be a third way
// to say the same thing and a way for the two to disagree.
export interface ModelFallbackState {
  provider: string;
  model: string;
  credentialRef: string;
  baseURL: string;
  // Seconds in the form, milliseconds in the bag; "" = the default, stored as null.
  timeoutSeconds: string;
}

// Mirrors agent.settings.takeover / readTakeoverConfig. Its own block rather than a field on
// `handoff`, because the Tools tab REPLACES that one wholesale on every save.
export interface TakeoverState {
  onHumanReply: boolean;
}

// Mirrors agent.settings.conversationNotes / readConversationNotesConfig.
export type ConversationNoteFormat = "off" | "activity" | "note";
export interface ConversationNotesState {
  toolsUsed: ConversationNoteFormat;
  errors: ConversationNoteFormat;
}

// Which Chatwoot custom attributes the agent sees the CURRENT VALUES of (one key list per
// scope). Mirrors agent.settings.attributeContext / readAttributeContextConfig.
interface AttributeContextState {
  conversation: string[];
  contact: string[];
  task: string[];
}

type ServiceWindowState = ServiceWindowForm;

export interface FollowUpStepState {
  delayValue: string;
  delayUnit: string;
  instructions: string;
  assignLabels: string[]; // labels added to the conversation when this step fires
  resolve: boolean; // honored only on the last step
  ignoreAppointmentPause: boolean; // fire this step even while an appointment stands
  template: TemplateChoiceForm | null; // sent outside the 24h window in place of the step's message
}

export interface FollowUpState {
  enabled: boolean;
  steps: FollowUpStepState[];
  pauseWhileAppointment: boolean;
}

interface BehaviorTabProps {
  agentId: string;
  // The name being edited on General, live, so the signature preview signs with the operator's own
  // agent instead of a stand-in. Empty while a new agent is still unnamed.
  agentName: string;
  // The active tenant's display name, resolved by the page rather than by a hook here, so this tab
  // renders without an AuthProvider. Null while it is still resolving, or when a fleet session has
  // nothing selected.
  companyName: string | null;
  // The refused input this tab draws, if the standing refusal is about one of them. Read in
  // AgentEditorPage and passed as answers -- see the note on the type.
  refusals: BehaviorRefusals;
  hours: Hours[];
  businessHoursId: string;
  setBusinessHoursId: (v: string) => void;
  awayEnabled: boolean;
  setAwayEnabled: (v: boolean) => void;
  awayMessage: string;
  setAwayMessage: (v: string) => void;
  outOfHours: OutOfHoursChoice;
  setOutOfHours: (v: OutOfHoursChoice) => void;
  followUpHoursId: string;
  setFollowUpHoursId: (v: string) => void;
  debounce: DebounceState;
  setDebounce: React.Dispatch<React.SetStateAction<DebounceState>>;
  stt: SttState;
  setStt: React.Dispatch<React.SetStateAction<SttState>>;
  sttCredBaseUrl: string | null;
  contactAuth: ContactAuthState;
  setContactAuth: React.Dispatch<React.SetStateAction<ContactAuthState>>;
  tts: TtsFormState;
  setTts: React.Dispatch<React.SetStateAction<TtsFormState>>;
  // The agent's own model, to render the speech rewrite's inherited default honestly (blank there
  // means "the agent's model" while the provider is unchanged) and to let the rewrite's model picker
  // authenticate with the key the rewrite will actually run on.
  agentModelProvider: string;
  agentModelName: string;
  agentModelCredentialRef: string;
  agentModelBaseUrl: string;
  ttsNormalizeCredBaseUrl: string | null;
  // What every call sends before the history, loaded by the editor; null until it loads.
  callFloor: CallFloor | null;
  // The instructions as typed on General, unsaved included: the floor counts them live.
  draftPrompt: string;
  split: SplitState;
  setSplit: React.Dispatch<React.SetStateAction<SplitState>>;
  signature: SignatureState;
  setSignature: React.Dispatch<React.SetStateAction<SignatureState>>;
  // What the switch last seeded (`signatureOnToggle`), held by the page so it outlives the tab.
  signatureSeed: React.MutableRefObject<SignatureSeed | null>;
  vision: VisionState;
  setVision: React.Dispatch<React.SetStateAction<VisionState>>;
  visionCredBaseUrl: string | null;
  limits: LimitsState;
  memory: MemoryState;
  setMemory: React.Dispatch<React.SetStateAction<MemoryState>>;
  // The agent's mode decides which sections are drawn: a watcher never answers, so the sections that
  // configure how it answers are hidden, and the Observation block appears.
  mode: AgentMode;
  observation: ObservationState;
  setObservation: React.Dispatch<React.SetStateAction<ObservationState>>;
  // A Save was pressed while the Observation block still owed a choice.
  observationAttempted: boolean;
  modelFallback: ModelFallbackState;
  setModelFallback: React.Dispatch<React.SetStateAction<ModelFallbackState>>;
  modelFallbackCredBaseUrl: string | null;
  // The base URL stored on the summarizer's OWN credential, when it has one. Outranks the typed
  // field, exactly as it does for the speech rewrite.
  memoryCredBaseUrl: string | null;
  observability: ObservabilityConfig;
  setObservability: React.Dispatch<React.SetStateAction<ObservabilityConfig>>;
  // What the SERVER is recording right now, which is not what the switches say once one is touched.
  // The warning reads this and the switches read `observability`, because a switch flipped off stops
  // recording when the save lands: a warning driven by the form goes quiet on the touch and tells
  // the operator recording stopped while it is still running — and an operator who then leaves
  // without saving takes that answer with them.
  savedObservability: ObservabilityConfig;
  // Whether the tenant asked for trace CONTENT to reach Langfuse. It is the third switch that
  // widens what is recorded, it lives on another page entirely (Resources > Advanced), and it is
  // therefore the one an operator forgets — so the warning here reads it too. Null while it is
  // still loading, which reads as "not known yet" and never as "off".
  langfuseSendContent: boolean | null;
  setLimits: React.Dispatch<React.SetStateAction<LimitsState>>;
  takeover: TakeoverState;
  setTakeover: React.Dispatch<React.SetStateAction<TakeoverState>>;
  conversationNotes: ConversationNotesState;
  setConversationNotes: React.Dispatch<
    React.SetStateAction<ConversationNotesState>
  >;
  readReceipt: ReadReceiptConfig;
  setReadReceipt: React.Dispatch<React.SetStateAction<ReadReceiptConfig>>;
  attributeContext: AttributeContextState;
  setAttributeContext: React.Dispatch<
    React.SetStateAction<AttributeContextState>
  >;
  otherInboxes: OtherInboxesState;
  setOtherInboxes: React.Dispatch<React.SetStateAction<OtherInboxesState>>;
  contactFields: ContactFieldsConfig;
  setContactFields: React.Dispatch<React.SetStateAction<ContactFieldsConfig>>;
  serviceWindow: ServiceWindowState;
  setServiceWindow: React.Dispatch<React.SetStateAction<ServiceWindowState>>;
  followUp: FollowUpState;
  setFollowUp: React.Dispatch<React.SetStateAction<FollowUpState>>;
  // True when the WhatsApp→chat redirect is enabled with an inbox wired: the follow-up below is then
  // suppressed for the redirect's entry + widget inboxes (a callout in the section explains it).
  redirectSuppressesFollowUp: boolean;
  snoozedFollowUp: SnoozedFollowUpState;
  setSnoozedFollowUp: React.Dispatch<
    React.SetStateAction<SnoozedFollowUpState>
  >;
  // The follow-up turns' own model, one value for both ladders, and the endpoint its credential carries.
  followUpModel: FollowUpModelState;
  setFollowUpModel: React.Dispatch<React.SetStateAction<FollowUpModelState>>;
  followUpModelCredBaseUrl: string | null;
  onScheduleSaved: (savedId: string, setter: (v: string) => void) => void;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  // Absent for a watcher: the bar then shows no playground entry, the way the tab itself is not drawn
  // for one.
  onOpenPlayground?: () => void;
}

function toScheduleOption(h: Hours): ScheduleOption {
  return {
    id: String(h.id),
    name: h.name,
    windows: (h.windows ?? []) as ScheduleOption["windows"],
    exceptions: (h.exceptions ?? []) as ScheduleOption["exceptions"],
    timezone: h.timezone,
  };
}

// Service-window HSM template field: a picker populated with the approved templates of the agent's
// inbox(es) (live from Chatwoot), over a free-text input that stays the source of truth. With no
// templates (e.g. baileys channels have none) only the input shows, plus a note. Derived Eden type.

// TTS voice/model picker backed by the live listing endpoint: OpenAI returns a curated set,
// ElevenLabs is fetched with the vault credential so the operator picks a real per-account voice by
// name. Eager-loads (when it won't error for lack of a credential) so the trigger shows the human
// label; typing a custom value still works. A voice the provider ships a sample for gets a play
// control beside the field (the chosen voice) and on its row in the list.
export function TtsOptionPicker({
  kind,
  provider,
  credentialRef,
  baseURL,
  value,
  onChange,
  placeholder,
  ariaLabel,
}: {
  kind: "voices" | "models";
  provider: string;
  credentialRef?: string;
  baseURL?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  ariaLabel: string;
}) {
  const { t, i18n } = useTranslation();
  // The samples each listed voice ships, and the name to announce on its control.
  const [samples, setSamples] = useState<
    ReadonlyMap<string, VoiceSamples & { name: string }>
  >(() => new Map());
  const loaderKey = `${kind}||${provider}||${credentialRef ?? ""}||${baseURL ?? ""}`;
  const loader = useCallback(async (): Promise<ComboItem[]> => {
    setSamples(new Map());
    const { data, error } = await api.api.v1.agents.tts.list.post({
      provider,
      kind,
      credentialRef,
      baseURL,
    });
    if (error || !data) throw new Error("tts list failed");
    setSamples(
      new Map(
        data.items.map(
          (i) =>
            [
              i.id,
              {
                previewUrl: i.previewUrl,
                languageSamples: i.languageSamples,
                name: i.label ?? i.id,
              },
            ] as const,
        ),
      ),
    );
    return data.items.map((i) => ({
      id: i.id,
      label: i.label ?? undefined,
      hint: i.label && i.label !== i.id ? i.id : undefined,
    }));
  }, [provider, kind, credentialRef, baseURL]);
  // The sample to play for a voice, in the console's language when the voice has one.
  const sampleOf = (id: string) => {
    const voice = samples.get(id);
    const url = voice && pickVoiceSample(voice, i18n.language);
    return url && voice ? { url, name: voice.name } : undefined;
  };
  const chosenSample = sampleOf(value);
  // This picker, as the owner of the samples it starts. A new listing (another key, provider or
  // language) and leaving the page stop its sample, so it never plays on with no control left to stop
  // it; a sample another picker started is left alone, even when it is the same voice.
  const me = useRef(Symbol("voice picker")).current;
  const player = useSamplePlayer(me);
  const play = (url: string) => player.toggle(url);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each listing or language change is the trigger.
  useEffect(() => () => stopSampleOf(me), [loaderKey, i18n.language]);
  // Choosing another voice stops this picker's sample of the old one, whose control is gone from the
  // field; a sample of the voice just chosen (heard on its row, then picked) plays on under its Stop.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the chosen voice is the trigger.
  useEffect(() => stopSampleOf(me, chosenSample?.url), [value]);
  const sampleLabel = (name: string, on: boolean) =>
    on
      ? t("editor.voiceSampleStop", "Stop the sample of {{name}}", { name })
      : t("editor.voiceSamplePlay", "Play a sample of {{name}}", { name });
  const sampleTitle = (on: boolean) =>
    on
      ? t("editor.voiceSampleStopShort", "Stop sample")
      : t("editor.voiceSamplePlayShort", "Play sample");
  const sampleIcon = (on: boolean) =>
    on ? (
      <Square className="h-3.5 w-3.5" aria-hidden="true" />
    ) : (
      <Play className="h-3.5 w-3.5" aria-hidden="true" />
    );
  const chosenOn =
    chosenSample !== undefined && player.playing === chosenSample.url;
  return (
    <div className="flex w-full items-center gap-1.5">
      <div className="min-w-0 flex-1">
        <ComboBox
          value={value}
          onChange={onChange}
          loader={loader}
          loaderKey={loaderKey}
          eager
          needsCredential={provider === "elevenlabs" && !credentialRef}
          placeholder={placeholder}
          searchPlaceholder={t("common.search", "Search")}
          aria-label={ariaLabel}
          itemAction={(item) => {
            const sample = sampleOf(item.id);
            if (!sample) return null;
            const on = player.playing === sample.url;
            return {
              label: sampleLabel(sample.name, on),
              hint: sampleTitle(on),
              pressed: on,
              icon: sampleIcon(on),
              onPress: () => play(sample.url),
            };
          }}
        />
      </div>
      {chosenSample && (
        // Beside the field the control says what it does in words; on a row of the list the icon is enough.
        <button
          type="button"
          aria-pressed={chosenOn}
          aria-label={sampleLabel(chosenSample.name, chosenOn)}
          onClick={() => play(chosenSample.url)}
          className={cn(
            "border-border-hover text-text-muted hover:bg-bg-hover hover:text-text-primary focus-visible:ring-accent-soft inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border px-2.5 text-sm transition-colors focus:outline-none focus-visible:ring-2",
            { "text-accent": chosenOn },
          )}
        >
          {sampleIcon(chosenOn)}
          <span>
            {chosenOn
              ? t("editor.voiceSampleStopText", "Stop")
              : t("editor.voiceSamplePlayText", "Listen")}
          </span>
        </button>
      )}
    </div>
  );
}

// Chatwoot attribute definition (Eden-derived), for the attribute-context pickers below.
type InboxCustomAttribute = NonNullable<
  Awaited<
    ReturnType<
      ReturnType<(typeof api.api.v1.chatwoot)["custom-attributes"]>["get"]
    >
  >["data"]
>["attributes"][number];

// The three attribute pickers (conversation / contact / kanban card). Each lists the account's
// definitions for that scope, and still accepts a typed key the listing doesn't know (an unreachable
// Chatwoot, or an attribute created after this page loaded) — the runtime only needs the key.
function AttributeContextPickers({
  agentId,
  attributeContext,
  setAttributeContext,
}: {
  agentId: string;
  attributeContext: AttributeContextState;
  setAttributeContext: React.Dispatch<
    React.SetStateAction<AttributeContextState>
  >;
}) {
  const { t } = useTranslation();
  const [defs, setDefs] = useState<InboxCustomAttribute[]>([]);
  const [multiAccount, setMultiAccount] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // NOTE: Drop the previous agent's definitions BEFORE fetching. If the new request fails (the
    // catch below is deliberately silent), keeping them would offer one agent's attribute keys —
    // and the multi-account warning — while editing another.
    setDefs([]);
    setMultiAccount(false);
    void (async () => {
      try {
        const { data } = await api.api.v1.chatwoot["custom-attributes"]({
          agentId,
        }).get();
        if (!cancelled && data) {
          setDefs(data.attributes);
          setMultiAccount(data.accountCount > 1);
        }
      } catch {
        // NOTE: best-effort — the pickers still accept typed keys
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  const scopes: Array<{
    scope: keyof AttributeContextState;
    label: string;
    hint: string;
  }> = [
    {
      scope: "conversation",
      label: t("editor.attributeContextConversation", "Conversation"),
      hint: t(
        "editor.attributeContextConversationHint",
        "Attributes of this conversation (reset with each new conversation).",
      ),
    },
    {
      scope: "contact",
      label: t("editor.attributeContextContact", "Contact"),
      hint: t(
        "editor.attributeContextContactHint",
        "Attributes of the customer, kept across every conversation they have.",
      ),
    },
    {
      scope: "task",
      label: t("editor.attributeContextTask", "Kanban card"),
      hint: t(
        "editor.attributeContextTaskHint",
        "Attributes of the card linked to this conversation, when there is one.",
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      {scopes.map(({ scope, label, hint }) => (
        <FormField key={scope} group label={label} description={hint}>
          <ComboBox
            multiple
            values={attributeContext[scope]}
            onChange={(values) =>
              setAttributeContext((prev) => ({ ...prev, [scope]: values }))
            }
            items={defs
              .filter((d) => d.model === SCOPE_MODEL[scope])
              .map((d) => ({
                id: d.key,
                label: d.displayName || d.key,
                hint: d.displayName && d.displayName !== d.key ? d.key : "",
              }))}
            placeholder={t(
              "editor.attributeContextPlaceholder",
              "Add an attribute…",
            )}
            searchPlaceholder={t(
              "editor.attributeContextSearch",
              "Search attributes…",
            )}
            aria-label={label}
          />
        </FormField>
      ))}
      {multiAccount && (
        <span className="text-text-muted text-xs">
          {t(
            "editor.attributeContextMultiAccount",
            "This agent serves more than one Chatwoot account, so the listed attributes mix accounts. Type each key exactly as it appears.",
          )}
        </span>
      )}
    </div>
  );
}

// The contact's standard Chatwoot fields, one row each: whether the agent sees the current value,
// and whether update_contact may change it. A field the agent cannot see cannot be writable, so
// clearing "in context" clears "can update" too. Mirrors readContactFieldsConfig.
function ContactFieldsPicker({
  contactFields,
  setContactFields,
}: {
  contactFields: ContactFieldsConfig;
  setContactFields: React.Dispatch<React.SetStateAction<ContactFieldsConfig>>;
}) {
  const { t } = useTranslation();
  const labels: Record<ContactField, string> = {
    name: t("editor.contactFieldName", "Name"),
    email: t("editor.contactFieldEmail", "Email"),
    company_name: t("editor.contactFieldCompany", "Company"),
    city: t("editor.contactFieldCity", "City"),
    country: t("editor.contactFieldCountry", "Country"),
    description: t("editor.contactFieldDescription", "Description"),
  };
  const setVisible = (field: ContactField, on: boolean) =>
    setContactFields((prev) => ({
      context: on
        ? CONTACT_FIELDS.filter((f) => f === field || prev.context.includes(f))
        : prev.context.filter((f) => f !== field),
      writable: on ? prev.writable : prev.writable.filter((f) => f !== field),
    }));
  const setWritable = (field: ContactField, on: boolean) =>
    setContactFields((prev) => ({
      ...prev,
      writable: on
        ? CONTACT_FIELDS.filter((f) => f === field || prev.writable.includes(f))
        : prev.writable.filter((f) => f !== field),
    }));
  return (
    <FormField
      group
      label={t("editor.contactFields", "Contact details")}
      description={t(
        "editor.contactFieldsHint",
        "The contact's own Chatwoot fields. The agent sees the current value of each one you check, and can save what the customer tells it in the ones marked as updatable.",
      )}
    >
      <div className="flex flex-col gap-1.5">
        {CONTACT_FIELDS.map((field) => {
          const visible = contactFields.context.includes(field);
          return (
            <div
              key={field}
              className="flex flex-wrap items-center gap-x-4 gap-y-1"
            >
              <span className="text-text-primary w-28 text-sm">
                {labels[field]}
              </span>
              <label className="text-text-secondary flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={visible}
                  onChange={(e) => setVisible(field, e.target.checked)}
                />
                {t("editor.contactFieldVisible", "In context")}
              </label>
              <label
                className={cn(
                  "text-text-secondary flex items-center gap-1.5 text-xs",
                  { "opacity-50": !visible },
                )}
              >
                <input
                  type="checkbox"
                  checked={contactFields.writable.includes(field)}
                  disabled={!visible}
                  onChange={(e) => setWritable(field, e.target.checked)}
                />
                {t("editor.contactFieldWritable", "Agent can update")}
              </label>
              {field === "email" && contactFields.writable.includes(field) && (
                <span className="text-warning basis-full text-xs">
                  {t(
                    "editor.contactFieldEmailGate",
                    "The email is one of the values contact authorization sends to identify the person, so an agent that can change it changes who that check asks about.",
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </FormField>
  );
}

// Team a refused conversation is assigned to after the open. Fed by the same live listing the
// handoff pinned-target picker uses, which only lists when the agent serves exactly ONE Chatwoot
// account (teams are account-scoped). A stored id that is not in the listing still shows, so a
// saved choice is never silently hidden.
function ContactAuthTeamSelect({
  agentId,
  value,
  instanceId: storedInstanceId,
  onChange,
}: {
  agentId: string;
  value: string;
  // The account the stored team was picked in, as recorded next to it. Empty for a value written
  // before the field existed, or through REST/MCP without it.
  instanceId: string;
  // The team AND the account it came from: stored together, because the id alone means nothing
  // outside it.
  onChange: (teamId: string, instanceId: string) => void;
}) {
  const { t } = useTranslation();
  const data = useChatwootTargets(agentId);
  const teams = data?.teams ?? [];
  const accounts = data?.accounts ?? [];
  const listed = teams.some((tm) => String(tm.id) === value);
  // Populated only when the agent serves exactly one account, which is the only case the picker
  // offers teams in.
  const instanceId =
    accounts.length === 1 ? (accounts[0]?.instanceId ?? "") : "";
  // A Chatwoot team id means something inside ONE account, so the ACCOUNT RECORDED NEXT TO IT
  // decides whether a stored target is usable, the same rule as `teamTargetUsable` in
  // modules/chatwoot/webhook.ts. Counting accounts is only the fallback for a value stored without
  // one; judged by the count alone, an agent with one inbox per account would lose its team here.
  // That fallback counts what the runtime counts: the accounts the agent answers in, a binding to an
  // inbox Chatwoot deleted included, not the live accounts the picker offers from.
  const storedAccount = accounts.find((a) => a.instanceId === storedInstanceId);
  const storedUsable = storedInstanceId
    ? !!storedAccount
    : (data?.responderAccountCount ?? 0) <= 1;
  // Only judge once the listing came back with accounts. Zero means no inbox is bound yet (or the
  // read failed), which says nothing about the target and must not cost the operator their choice.
  const judged = accounts.length > 0;
  const drop = judged && !!value && !storedUsable;
  useEffect(() => {
    if (drop) onChange("", "");
  }, [drop, onChange]);
  const keptElsewhere =
    judged && !!value && storedUsable && accounts.length > 1;
  return (
    <FormField
      label={t("editor.contactAuthTeam", "Assign to team")}
      group
      description={t(
        "editor.contactAuthTeamHint",
        "Optional. Without a team, Chatwoot's inbox routing decides who takes it.",
      )}
    >
      <div className="flex flex-col gap-1.5">
        <Select
          value={value}
          onChange={(e) => onChange(e.target.value, instanceId)}
          aria-label={t("editor.contactAuthTeam", "Assign to team")}
        >
          <option value="">
            {t("editor.contactAuthNoTeam", "No team (inbox routing)")}
          </option>
          {!listed && value && !drop && (
            <option value={value}>
              {t("editor.contactAuthTeamStored", "Team #{{id}} (not listed)", {
                id: value,
              })}
            </option>
          )}
          {teams.map((tm) => (
            <option key={tm.id} value={String(tm.id)}>
              {tm.name}
            </option>
          ))}
        </Select>
        <ChatwootTargetsWarning
          data={data}
          needs={["teams"]}
          incomplete={t(
            "editor.contactAuthTeamsUnreadable",
            "Chatwoot did not return the teams just now, so none can be listed and a saved team is kept as it is. Reload the page to try again.",
          )}
        />
        {data && !data.failed && accounts.length !== 1 && (
          <span className="text-text-muted text-xs">
            {accounts.length === 0
              ? t(
                  "editor.handoffPinnedNoInbox",
                  "Attach this agent to at least one inbox in the Channels tab first, to answer or to observe it.",
                )
              : keptElsewhere && storedAccount
                ? t(
                    "editor.contactAuthTeamKept",
                    "This agent serves more than one Chatwoot account, so teams cannot be listed here. The saved team belongs to {{account}} and is applied only to conversations in that account; elsewhere Chatwoot's inbox routing decides.",
                    {
                      account:
                        storedAccount.accountName ??
                        `#${storedAccount.accountId}`,
                    },
                  )
                : keptElsewhere
                  ? t(
                      "editor.contactAuthTeamKeptLegacy",
                      "This agent serves more than one Chatwoot account, so teams cannot be listed here. The saved team was stored without its account and is applied because this agent answers inboxes in only one account.",
                    )
                  : t(
                      "editor.contactAuthTeamMultiAccount",
                      "This agent serves more than one Chatwoot account. A team id belongs to one account, so no team can be targeted here — Chatwoot's inbox routing decides who takes a refused conversation.",
                    )}
          </span>
        )}
      </div>
    </FormField>
  );
}

// The agent inbox's labels, for the label pickers of a step list (and the snoozed ladder's cadence
// label). Fetched once per agent; best-effort, the pickers stay free-text without it.
function useInboxLabels(agentId: string): {
  labels: InboxLabelOption[];
  multiAccount: boolean;
} {
  const [labels, setLabels] = useState<InboxLabelOption[]>([]);
  const [multiAccount, setMultiAccount] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await api.api.v1.chatwoot.labels({ agentId }).get();
        if (!cancelled && data) {
          setLabels(data.labels);
          setMultiAccount(data.accountCount > 1);
        }
      } catch {
        // best-effort: leave the free-text field as the fallback
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId]);
  return { labels, multiAccount };
}

// The multi-step follow-up editor: an ordered list of step cards (delay + instructions + optional
// label, and a resolve toggle on the LAST step). Labels are fetched once per agent from the inbox.
function FollowUpStepsEditor({
  agentId,
  followUp,
  setFollowUp,
  stepRefusals,
}: {
  agentId: string;
  followUp: FollowUpState;
  setFollowUp: React.Dispatch<React.SetStateAction<FollowUpState>>;
  // By index: the server refuses a note as `followUp.steps[2].instructions`, and the step it names is
  // the one that has to carry the mark.
  stepRefusals: readonly (string | null)[];
}) {
  const { t } = useTranslation();
  const { labels, multiAccount } = useInboxLabels(agentId);
  const { templates, loaded } = useServiceWindowTemplates(agentId);
  return (
    <StepsEditor
      steps={followUp.steps}
      templates={templates}
      templatesLoaded={loaded}
      templateKind="followup"
      setSteps={(update) =>
        setFollowUp((prev) => ({ ...prev, steps: update(prev.steps) }))
      }
      labels={labels}
      multiAccount={multiAccount}
      stepRefusals={stepRefusals}
      showAppointmentPause={followUp.pauseWhileAppointment}
      firstDelayLabel={t("editor.followUpDelay", "Inactivity delay")}
      newStep={() => ({
        delayValue: "1",
        delayUnit: "days",
        instructions: "",
        assignLabels: [],
        resolve: false,
        ignoreAppointmentPause: false,
        template: null,
      })}
    />
  );
}

// One ladder's step cards, shared by the follow-up and the snoozed follow-up, whose steps are the
// same shape (one step reader on the server, one step mapper in ./followUpFormState): delay + unit,
// instructions, labels to assign, the step's own template outside the 24h window, and "resolve" on the
// LAST step only.
function StepsEditor({
  steps,
  setSteps,
  labels,
  multiAccount,
  stepRefusals,
  showAppointmentPause,
  firstDelayLabel,
  newStep,
  templates,
  templatesLoaded,
  templateKind,
}: {
  steps: FollowUpStepState[];
  templates: TemplateDefinition[];
  templatesLoaded: boolean;
  templateKind: "followup" | "snoozed_followup";
  setSteps: (
    update: (prev: FollowUpStepState[]) => FollowUpStepState[],
  ) => void;
  labels: InboxLabelOption[];
  multiAccount: boolean;
  stepRefusals: readonly (string | null)[];
  // The per-step appointment exemption, drawn only where the ladder has the agent-wide pause on. The
  // snoozed ladder has no appointment pause, so it never draws it (the value is still carried).
  showAppointmentPause: boolean;
  firstDelayLabel: string;
  newStep: () => FollowUpStepState;
}) {
  const { t } = useTranslation();
  const updateStep = (index: number, patch: Partial<FollowUpStepState>) =>
    setSteps((prev) =>
      prev.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    );
  const addStep = () => setSteps((prev) => [...prev, newStep()]);
  const removeStep = (index: number) =>
    setSteps((prev) => prev.filter((_, i) => i !== index));
  // Hold Save while a step's template was added and none chosen: the save would drop it.
  useHoldSave(
    steps.some((s) => s.template !== null && !s.template.name.trim()),
  );

  return (
    <div className="flex flex-col gap-3">
      {steps.map((step, index) => {
        const isLast = index === steps.length - 1;
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional (no stable id); reorder is add/remove only
            key={index}
            className="border-border bg-bg-secondary flex flex-col gap-3 rounded-lg border p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h5 className="text-text-secondary text-sm font-medium">
                {t("editor.followUpStep", "Step {{n}}", { n: index + 1 })}
              </h5>
              {steps.length > 1 && (
                <button
                  type="button"
                  onClick={() => removeStep(index)}
                  aria-label={t("editor.followUpRemoveStep", "Remove step")}
                  className="text-text-muted hover:text-error flex h-7 w-7 items-center justify-center rounded transition-colors"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <FormField
              label={
                index === 0
                  ? firstDelayLabel
                  : t("editor.followUpStepDelay", "Wait after previous step")
              }
              group
            >
              <div className="flex items-stretch gap-2">
                <NumberInput
                  range={delayRange(step.delayUnit)}
                  value={step.delayValue}
                  onChange={(e) =>
                    updateStep(index, { delayValue: e.target.value })
                  }
                  className="w-24 text-sm"
                />
                <Select
                  value={step.delayUnit}
                  onChange={(e) =>
                    updateStep(index, { delayUnit: e.target.value })
                  }
                >
                  <option value="minutes">
                    {t("editor.followUpMinutes", "Minutes")}
                  </option>
                  <option value="hours">
                    {t("editor.followUpHoursUnit", "Hours")}
                  </option>
                  <option value="days">
                    {t("editor.followUpDays", "Days")}
                  </option>
                </Select>
              </div>
            </FormField>
            <FormField
              label={t("editor.followUpInstructions", "Follow-up instructions")}
              error={stepRefusals[index] ?? null}
            >
              <Textarea
                value={step.instructions}
                onChange={(e) =>
                  updateStep(index, { instructions: e.target.value })
                }
                maxLength={FOLLOW_UP_INSTRUCTIONS_MAX}
                rows={3}
                placeholder={t(
                  "editor.followUpInstructionsPlaceholder",
                  "E.g.: Greet the customer warmly, remind them of the open question, and offer to help.",
                )}
              />
              <FieldSize
                max={FOLLOW_UP_INSTRUCTIONS_MAX}
                text={step.instructions}
                sentWith="followUp"
              />
            </FormField>
            <FormField
              label={t(
                "editor.followUpStepTemplate",
                "Template outside the 24h window",
              )}
              group
              description={t(
                "editor.followUpStepTemplateHint",
                "Optional. Sent instead of this step's message when the customer last wrote more than 24 hours ago. Without one, the step sends this situation's template, or the default.",
              )}
            >
              {step.template ? (
                <div
                  className="flex flex-col gap-2"
                  data-testid={`step-template-${index}`}
                >
                  <TemplateChoiceEditor
                    value={step.template}
                    onChange={(c) => updateStep(index, { template: c })}
                    templates={templates}
                    loaded={templatesLoaded}
                    kind={templateKind}
                  />
                  <div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => updateStep(index, { template: null })}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      {t(
                        "editor.followUpStepTemplateRemove",
                        "Remove this step's template",
                      )}
                    </Button>
                  </div>
                </div>
              ) : (
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      updateStep(index, { template: { ...EMPTY_CHOICE } })
                    }
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {t(
                      "editor.followUpStepTemplateAdd",
                      "Use a template for this step",
                    )}
                  </Button>
                </div>
              )}
            </FormField>
            <FormField
              label={t("editor.followUpAssignLabel", "Assign label")}
              group
              description={t(
                "editor.followUpAssignLabelHint",
                "Added to the conversation when this step fires (even if the agent stays silent).",
              )}
            >
              <LabelPicker
                values={step.assignLabels}
                onChange={(v) => updateStep(index, { assignLabels: v })}
                labels={labels}
                multiAccount={multiAccount}
                ariaLabel={t("editor.followUpAssignLabel", "Assign label")}
              />
            </FormField>
            {/* Only while the agent-wide pause is ON: with it off nothing pauses, so this switch
                would decide nothing. Hidden is not off — the value is kept and saved either way. */}
            {showAppointmentPause && (
              <div className="flex flex-col gap-1.5">
                <SwitchField
                  checked={step.ignoreAppointmentPause}
                  onCheckedChange={(v) =>
                    updateStep(index, { ignoreAppointmentPause: v })
                  }
                  label={t(
                    "editor.followUpIgnorePause",
                    "Send this step even during an appointment",
                  )}
                />
                <p className="text-text-muted text-xs">
                  {t(
                    "editor.followUpIgnorePauseHint",
                    "Exempts THIS step from the pause below. Use it for a step that only means anything while the appointment stands, such as a payment deadline; the other steps keep waiting.",
                  )}
                </p>
              </div>
            )}
            {isLast && (
              <div className="flex flex-col gap-1.5">
                <SwitchField
                  checked={step.resolve}
                  onCheckedChange={(v) => updateStep(index, { resolve: v })}
                  label={t(
                    "editor.followUpResolve",
                    "Resolve the conversation on this step",
                  )}
                />
                {step.resolve && !step.instructions.trim() && (
                  <p className="text-text-muted text-xs">
                    {t(
                      "editor.followUpResolveSilentHint",
                      "With no instructions, this step sends no message: it only applies the labels and resolves the conversation.",
                    )}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })}
      {steps.length < FOLLOW_UP_MAX_STEPS && (
        <Button variant="secondary" size="sm" onClick={addStep}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t("editor.followUpAddStep", "Add step")}
        </Button>
      )}
    </div>
  );
}

// The snoozed follow-up (settings.snoozedFollowUp, docs/snoozed-followup.md): reminders on a PERSON's
// behalf when they snoozed a conversation "until next reply" and the customer never answered. A list
// of cadences, each a step list in the follow-up's own editor: the default one (label null, optional)
// first, then up to SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES picked by a Chatwoot label. What the reader
// would drop (a label taken twice, a cadence with no step) is flagged here and blocks Save, instead of
// being saved and silently ignored.
function SnoozedFollowUpEditor({
  agentId,
  snoozedFollowUp,
  setSnoozedFollowUp,
  issues,
  stepRefusals,
  sharedFields,
}: {
  agentId: string;
  snoozedFollowUp: SnoozedFollowUpState;
  setSnoozedFollowUp: React.Dispatch<
    React.SetStateAction<SnoozedFollowUpState>
  >;
  issues: SnoozedFollowUpIssues;
  // By cadence, then by step: the server refuses a note as
  // `snoozedFollowUp.cadences[1].steps[0].instructions`.
  stepRefusals: readonly (readonly (string | null)[])[];
  // The schedule and the model shared with the follow-up, drawn right under the switch that turns
  // the section on, where the follow-up draws them under its own switch.
  sharedFields?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { labels, multiAccount } = useInboxLabels(agentId);
  const { templates, loaded } = useServiceWindowTemplates(agentId);
  const cadences = snoozedFollowUp.cadences;
  const hasDefault = cadences.some((c) => c.label === null);
  const labeledCount = cadences.filter((c) => c.label !== null).length;
  const updateCadence = (
    index: number,
    update: (c: SnoozedCadenceState) => SnoozedCadenceState,
  ) =>
    setSnoozedFollowUp((prev) => ({
      ...prev,
      cadences: prev.cadences.map((c, i) => (i === index ? update(c) : c)),
    }));
  const removeCadence = (index: number) =>
    setSnoozedFollowUp((prev) => ({
      ...prev,
      cadences: prev.cadences.filter((_, i) => i !== index),
    }));
  // The default goes first, where the form keeps it; a labeled one goes last, which is also the last
  // place the reader tries.
  const addDefault = () =>
    setSnoozedFollowUp((prev) => ({
      ...prev,
      cadences: [{ label: null, steps: [newSnoozedStep()] }, ...prev.cadences],
    }));
  const addLabeled = () =>
    setSnoozedFollowUp((prev) => ({
      ...prev,
      cadences: [...prev.cadences, { label: "", steps: [newSnoozedStep()] }],
    }));

  return (
    <div className="flex flex-col gap-4">
      <SwitchField
        checked={snoozedFollowUp.enabled}
        onCheckedChange={(v) =>
          setSnoozedFollowUp((prev) => ({ ...prev, enabled: v }))
        }
        label={t(
          "editor.snoozedFollowUpEnabled",
          "Remind the customer when a person snoozed the conversation and got no reply",
        )}
      />
      {snoozedFollowUp.enabled && (
        <>
          {sharedFields}
          <div className="flex flex-col gap-1.5">
            <SwitchField
              checked={snoozedFollowUp.signature}
              onCheckedChange={(v) =>
                setSnoozedFollowUp((prev) => ({ ...prev, signature: v }))
              }
              label={t(
                "editor.snoozedFollowUpSignature",
                "Sign the reminders with the agent's signature",
              )}
            />
            <p className="text-text-muted text-xs">
              {t(
                "editor.snoozedFollowUpSignatureHint",
                "Off by default: the reminder speaks for the person who asked, so the agent's sign-off is usually wrong there.",
              )}
            </p>
          </div>
          <div>
            <h4 className="text-text-secondary text-sm font-medium">
              {t("editor.snoozedFollowUpCadences", "Cadences")}
            </h4>
            <p className="text-text-muted text-xs">
              {t(
                "editor.snoozedFollowUpCadencesHint",
                "A conversation follows the first cadence below whose label it carries, and otherwise the default cadence.",
              )}
            </p>
          </div>
          {!hasDefault && (
            <p className="border-border bg-bg-tertiary text-text-secondary rounded-md border px-3 py-2 text-xs">
              {t(
                "editor.snoozedFollowUpNoDefault",
                "No default cadence: only conversations carrying one of the labels below are chased. A plain snooze, with none of them, gets no reminder.",
              )}
            </p>
          )}
          {issues.tooManyLabeled && (
            <p role="alert" className="text-error text-xs">
              {t(
                "editor.snoozedFollowUpTooMany",
                "Up to {{max}} cadences by label. Remove the extra ones to save.",
                { max: SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES },
              )}
            </p>
          )}
          {cadences.map((cadence, index) => {
            const issue = issues.cadences[index];
            const isDefault = cadence.label === null;
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: cadences are positional (no stable id); reorder is add/remove only
                key={index}
                className="border-border flex flex-col gap-3 rounded-lg border p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h5 className="text-sm font-medium">
                    {isDefault
                      ? t(
                          "editor.snoozedFollowUpDefaultCadence",
                          "Default cadence",
                        )
                      : t(
                          "editor.snoozedFollowUpLabeledCadence",
                          "Cadence by label",
                        )}
                  </h5>
                  <button
                    type="button"
                    onClick={() => removeCadence(index)}
                    aria-label={
                      isDefault
                        ? t(
                            "editor.snoozedFollowUpRemoveDefault",
                            "Remove the default cadence",
                          )
                        : t(
                            "editor.snoozedFollowUpRemoveCadence",
                            "Remove cadence",
                          )
                    }
                    className="text-text-muted hover:text-error flex h-7 w-7 items-center justify-center rounded transition-colors"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
                {isDefault ? (
                  <p className="text-text-muted text-xs">
                    {/* With no labeled cadence there is no "below" to point at. */}
                    {labeledCount === 0
                      ? t(
                          "editor.snoozedFollowUpDefaultHintAlone",
                          "Applies to every snoozed conversation.",
                        )
                      : t(
                          "editor.snoozedFollowUpDefaultHint",
                          "For a snoozed conversation that carries none of the labels below.",
                        )}
                  </p>
                ) : (
                  <FormField
                    label={t("editor.snoozedFollowUpLabel", "Label")}
                    group
                    description={t(
                      "editor.snoozedFollowUpLabelHint",
                      "A snoozed conversation with this label follows this cadence.",
                    )}
                    error={
                      issue?.label === "missing"
                        ? t(
                            "editor.snoozedFollowUpLabelMissing",
                            "Pick a label. Without one, this cadence would be read as a second default.",
                          )
                        : issue?.label === "duplicate"
                          ? t(
                              "editor.snoozedFollowUpLabelDuplicate",
                              "Another cadence above already uses this label (case is ignored). Only the first one would ever be picked.",
                            )
                          : issue?.label === "tooLong"
                            ? t(
                                "editor.snoozedFollowUpLabelTooLong",
                                "This label is longer than the reminder reads ({{max}} characters). Use a shorter label.",
                                { max: SNOOZED_CADENCE_LABEL_MAX },
                              )
                            : null
                    }
                  >
                    <LabelPicker
                      single
                      value={cadence.label ?? ""}
                      onChange={(v) =>
                        updateCadence(index, (c) => ({ ...c, label: v }))
                      }
                      labels={labels}
                      multiAccount={multiAccount}
                      placeholder={t(
                        "editor.snoozedFollowUpLabelPlaceholder",
                        "Pick a label…",
                      )}
                      ariaLabel={t("editor.snoozedFollowUpLabel", "Label")}
                    />
                  </FormField>
                )}
                {isDefault && issue?.label === "duplicate" && (
                  <p role="alert" className="text-error text-xs">
                    {t(
                      "editor.snoozedFollowUpDefaultDuplicate",
                      "There is already a default cadence above. Only the first one would ever be used.",
                    )}
                  </p>
                )}
                <StepsEditor
                  steps={cadence.steps}
                  templates={templates}
                  templatesLoaded={loaded}
                  templateKind="snoozed_followup"
                  setSteps={(update) =>
                    updateCadence(index, (c) => ({
                      ...c,
                      steps: update(c.steps),
                    }))
                  }
                  labels={labels}
                  multiAccount={multiAccount}
                  stepRefusals={stepRefusals[index] ?? []}
                  showAppointmentPause={false}
                  firstDelayLabel={t(
                    "editor.snoozedFollowUpFirstDelay",
                    "Wait after the person's message",
                  )}
                  newStep={newSnoozedStep}
                />
                {issue?.noSteps && (
                  <p role="alert" className="text-error text-xs">
                    {t(
                      "editor.snoozedFollowUpNoSteps",
                      "A cadence with no step reminds nobody. Add a step or remove the cadence.",
                    )}
                  </p>
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            {!hasDefault && (
              <Button variant="secondary" size="sm" onClick={addDefault}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("editor.snoozedFollowUpAddDefault", "Add default cadence")}
              </Button>
            )}
            {labeledCount < SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES && (
              <Button variant="secondary" size="sm" onClick={addLabeled}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("editor.snoozedFollowUpAddLabeled", "Add cadence by label")}
              </Button>
            )}
            {/* At the limit the button is gone, and this says why. Past it, the refusal above says
                it already, and holds Save. */}
            {labeledCount === SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES && (
              <p className="text-text-muted text-xs">
                {t(
                  "editor.snoozedFollowUpAtLimit",
                  "Up to {{max}} cadences by label.",
                  { max: SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES },
                )}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// What a WATCHER's Behavior tab shows. A watcher runs the ordinary graph, so the rule is: hide what
// is about SPEAKING TO THE CUSTOMER (availability and away message, grouping, audio, splitting,
// images, takeover, the proactive ladder), show everything else, because everything else runs. The
// contact gate is drawn with its rule alone: on the observer path the rule decides which
// conversations are observed, and nothing of the endpoint or the notices runs. Hidden, not unmounted (`Section.hidden`): the form keeps its state, and
// flipping the mode back shows it again untouched.
export const MONITORING_SECTIONS: ReadonlySet<string> = new Set([
  "observation",
  "memory",
  "observability",
  "modelFallback",
  "attributeContext",
  "contactAuth",
  "limits",
  // NOTE: STT and vision run for a watcher: the receiver runs `runEagerMedia` under the observer's own
  // settings when it is the inbox's media reader, so their controls and configuration warnings have to
  // be reachable.
  "stt",
  "vision",
]);

// The one timeout field both fallbacks draw, under the fallback it bounds: each attempt, the
// primary's and the fallback's, gets this long before the next one runs. Seconds on screen.
function FallbackTimeoutField({
  value,
  onChange,
  defaultSeconds,
  range,
}: {
  value: string;
  onChange: (v: string) => void;
  defaultSeconds: number;
  // In seconds, as the field asks for it.
  range: NumberRange;
}) {
  const { t } = useTranslation();
  return (
    <FormField
      label={t("editor.fallbackTimeout", "Timeout per attempt (seconds)")}
      description={t(
        "editor.fallbackTimeoutHint",
        "Empty = {{seconds}} s ({{min}}-{{max}}). Past it, the request goes to the fallback; the fallback gets the same time.",
        { seconds: defaultSeconds, min: range.min, max: range.max },
      )}
    >
      <NumberInput
        range={range}
        optional
        placeholder={String(defaultSeconds)}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </FormField>
  );
}

// What this agent's kept full turn detail is using, read again whenever the SAVED
// retention changes, since only a save changes what the server keeps. Best-effort: a failed read
// leaves the sentence out rather than showing a zero.
function useFullDetailUsage(
  agentId: string,
  savedDays: number | null,
): {
  lines: number;
  bytes: number;
  effectiveDays: number | null;
  logRetentionDays: number;
} | null {
  const [usage, setUsage] = useState<{
    lines: number;
    bytes: number;
    effectiveDays: number | null;
    logRetentionDays: number;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: savedDays is the refetch trigger, not an input
  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await api.api.v1
          .agents({ id: agentId })
          ["full-detail-usage"].get();
        if (!cancelled && data) setUsage(data);
      } catch {
        // NOTE: best-effort, see above.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, savedDays]);
  return usage;
}

export function BehaviorTab({
  agentId,
  agentName,
  companyName,
  refusals,
  hours,
  businessHoursId,
  setBusinessHoursId,
  awayEnabled,
  setAwayEnabled,
  awayMessage,
  setAwayMessage,
  outOfHours,
  setOutOfHours,
  followUpHoursId,
  setFollowUpHoursId,
  debounce,
  setDebounce,
  stt,
  setStt,
  sttCredBaseUrl,
  contactAuth,
  setContactAuth,
  tts,
  setTts,
  agentModelProvider,
  agentModelName,
  agentModelCredentialRef,
  agentModelBaseUrl,
  ttsNormalizeCredBaseUrl,
  callFloor,
  draftPrompt,
  split,
  setSplit,
  signature,
  setSignature,
  signatureSeed,
  vision,
  setVision,
  visionCredBaseUrl,
  limits,
  memory,
  setMemory,
  mode,
  observation,
  setObservation,
  observationAttempted,
  modelFallback,
  setModelFallback,
  modelFallbackCredBaseUrl,
  memoryCredBaseUrl,
  observability,
  savedObservability,
  langfuseSendContent,
  setObservability,
  setLimits,
  takeover,
  setTakeover,
  conversationNotes,
  setConversationNotes,
  readReceipt,
  setReadReceipt,
  attributeContext,
  setAttributeContext,
  otherInboxes,
  setOtherInboxes,
  contactFields,
  setContactFields,
  serviceWindow,
  setServiceWindow,
  followUp,
  setFollowUp,
  redirectSuppressesFollowUp,
  snoozedFollowUp,
  setSnoozedFollowUp,
  followUpModel,
  setFollowUpModel,
  followUpModelCredBaseUrl,
  onScheduleSaved,
  dirty,
  saving,
  onSave,
  onDiscard,
  onOpenPlayground,
}: BehaviorTabProps) {
  const { t, i18n } = useTranslation();
  // Whether this install runs the audio detector, and its default mode.
  const ttsCheck = useTtsCheckInfo();
  const checkModeLabel = (m: TtsCheckMode) =>
    m === "enforce"
      ? t("editor.ttsCheckEnforce", "Regenerate")
      : m === "shadow"
        ? t("editor.ttsCheckShadow", "Record only")
        : t("editor.ttsCheckOff", "Off");

  // The signature's "insert variable" helper, the same affordance as the prompt editor's
  // (`HighlightedPromptEditor` forwards its ref to the inner <textarea> for it). Context vars only:
  // a time or schedule name would make the signature change on every message, the one property the
  // feature exists to remove.
  const signatureRef = useRef<HTMLTextAreaElement>(null);
  // The signature's conditions, judged against Data in context as the save judges them: the tag at
  // fault underlined in the field, and the problem written under it.
  const signatureConditions = useMemo(
    () =>
      diagnoseConditionalText(signature.text, {
        attributes: {
          contact: attributeContext.contact,
          conversation: attributeContext.conversation,
        },
      }),
    [signature.text, attributeContext.contact, attributeContext.conversation],
  );
  const signatureConditionIssueId = useId();
  // How much a SELECTION would free, since an insert REPLACES it. Tracked in state because the
  // chips' disabled state is decided at render and a selection change does not otherwise cause one:
  // without it a chip stays greyed out while the very text it would overwrite sits highlighted.
  const [signatureSelected, setSignatureSelected] = useState(0);
  const readSignatureSelection = useCallback(() => {
    const el = signatureRef.current;
    if (!el) return;
    setSignatureSelected(
      Math.max(0, (el.selectionEnd ?? 0) - (el.selectionStart ?? 0)),
    );
  }, []);
  // What is left before the cap. A chip whose token does not fit is DISABLED rather than
  // clipped: clipping cuts the TAIL of what the operator already wrote, far from the caret, with
  // nothing on screen connecting the two.
  const signatureRoom =
    SIGNATURE_MAX - signature.text.length + signatureSelected;
  // The agent's own Availability, so a `{{horario_atendimento}}` in the signature previews the hours
  // the operator configured rather than a plausible fake. `null` when none is picked, which is what
  // production passes and what the gate reads as always on.
  const signaturePreviewSchedule =
    hours.find((h) => String(h.id) === businessHoursId) ?? null;
  const signaturePreviewOpts: PromptRenderOpts = {
    availability: {
      schedule: signaturePreviewSchedule
        ? (toScheduleOption(signaturePreviewSchedule) as unknown as NonNullable<
            NonNullable<PromptRenderOpts["availability"]>["schedule"]
          >)
        : null,
    },
  };
  // Live on both names: the one being typed on General, and the tenant's, through the same hook the
  // prompt editor's preview reads. A signature is mostly those two, so previewing a stand-in
  // previews a message the operator never sends.
  const signatureVars = signaturePreviewVars(agentName, companyName);
  const signatureVarsBlocked = PROMPT_CONTEXT_VARS.some(
    (v) => `{{${v}}}`.length > signatureRoom,
  );
  function insertSignatureVar(name: string) {
    const token = `{{${name}}}`;
    // Asked here too, not only on the button, and against the LIVE selection rather than the tracked
    // one: the guard has to hold whatever reaches this, including a selection the render has not
    // seen yet.
    const el0 = signatureRef.current;
    const selected = el0
      ? Math.max(0, (el0.selectionEnd ?? 0) - (el0.selectionStart ?? 0))
      : signatureSelected;
    if (token.length > SIGNATURE_MAX - signature.text.length + selected) return;
    const el = signatureRef.current;
    if (!el) {
      setSignature((sg) => ({
        ...sg,
        text: clipText(sg.text + token, SIGNATURE_MAX),
      }));
      return;
    }
    // A caret index, not a cap: `selectionStart` is a position the browser maintains and it never
    // sits between the two halves of an astral character, which is why this cut is bare and the two
    // that bound the value are not (tests/lib/astral-cap-sweep.test.ts).
    const start = el.selectionStart ?? signature.text.length;
    const end = el.selectionEnd ?? signature.text.length;
    const next =
      signature.text.slice(0, start) + token + signature.text.slice(end);
    setSignature({ ...signature, text: clipText(next, SIGNATURE_MAX) });
    setSignatureSelected(0);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  }

  // The `enabled` guards are load-bearing, not defensive. Each block is HIDDEN when its
  // feature is off, so a leftover openai-compatible provider with no endpoint would disable Save for
  // the whole tab with nothing on screen to explain it — including the save that turns the feature
  // off. A disabled feature cannot be misconfigured.
  const sttBaseUrlInvalid =
    stt.enabled &&
    stt.provider === "openai-compatible" &&
    !sttCredBaseUrl &&
    !isValidHttpUrl(stt.baseURL);

  // The saved config's size switch expires on its own, so an editor left open past the
  // deadline would keep saying full detail is recorded after the runtime stopped. The state is
  // re-derived once, exactly when the window closes.
  const [judgedAt, setJudgedAt] = useState(() => serverNowDate());
  const savedUntilMs = savedObservability.fullDetailUntil?.getTime() ?? null;
  const fullDetailUsage = useFullDetailUsage(
    agentId,
    savedObservability.fullDetailRetentionDays,
  );
  // The days field's text while it is typed: the form holds a number, and an intermediate value
  // ("" or "1" on the way to "14") must not be written into it. Re-synced whenever the form's
  // block is replaced (load, discard, the switch, a valid keystroke): keyed on the object and not
  // on the number, because a discard that puts back the same number must still clear a field left
  // empty, or the field keeps blocking Save.
  const [retentionDraft, setRetentionDraft] = useState(
    String(observability.fullDetailRetentionDays ?? ""),
  );
  useEffect(() => {
    setRetentionDraft((d) =>
      Number(d) === observability.fullDetailRetentionDays && d.trim() !== ""
        ? d
        : String(observability.fullDetailRetentionDays ?? ""),
    );
  }, [observability]);
  const formUntilMs = observability.fullDetailUntil?.getTime() ?? null;
  // The deadlines are TRIGGERS here, not reads: the body uses neither, and their changing is the
  // whole signal.
  // biome-ignore lint/correctness/useExhaustiveDependencies: trigger, not a read
  useEffect(() => {
    // Re-judged whenever a deadline CHANGES, not only when one expires. A tab left open overnight
    // still holds its mount-time instant, and a deadline armed 12h ahead of NOW reads as more than
    // 24h ahead of THAT — so the reader's far-side bound would refuse it and the warning would stay
    // silent for the whole window it was just armed for.
    setJudgedAt(serverNowDate());
  }, [savedUntilMs, formUntilMs]);
  // `judgedAt` is a TRIGGER here, not a read: it is what re-runs this after a timer fires, so the
  // next deadline gets scheduled.
  // biome-ignore lint/correctness/useExhaustiveDependencies: trigger, not a read
  useEffect(() => {
    // The next moment either answer changes: the saved deadline governs the warning, the form's
    // governs the switch, and whichever comes first is when something on screen stops being true.
    const next = [savedUntilMs, formUntilMs]
      .filter((v): v is number => v !== null && v > serverNow())
      .sort((a, b) => a - b)[0];
    if (next === undefined) return;
    const ms = next - serverNow();
    // `setTimeout` saturates past ~24.9 days, and a delay it cannot represent fires IMMEDIATELY,
    // which would read as an expiry that already happened. The window is bounded far below that,
    // so this only ever guards a hand-written deadline.
    if (ms > 2_147_483_647) return;
    const timer = setTimeout(() => setJudgedAt(serverNowDate()), ms);
    return () => clearTimeout(timer);
    // `judgedAt` is a dependency so this re-runs AFTER a timer fires and schedules whatever comes
    // next. Without it the effect arms the earlier of the two deadlines and then never runs again,
    // because neither deadline changed — so a form deadline of 12h and a saved one of 20h would
    // leave the warning standing after the saved window closed.
  }, [savedUntilMs, formUntilMs, judgedAt]);

  const debugModesOn = useMemo(() => {
    // Through the shared derivation, never a second copy of the same `||`: a switch added to it
    // would light the indicator everywhere except in the copy, and the copy is the one place the
    // tests that cover that file cannot see.
    const m = debugModesFrom(
      savedObservability,
      langfuseSendContent === true,
      judgedAt,
    );
    if (!m.any) return null;
    const on: string[] = [];
    if (m.logToolValues)
      on.push(t("editor.observabilityOnToolValues", "tool values"));
    if (m.fullDetail)
      on.push(t("editor.observabilityOnFullDetail", "full log detail"));
    if (m.langfuseSendContent)
      on.push(t("editor.observabilityOnLangfuse", "content sent to Langfuse"));
    return on;
  }, [savedObservability, langfuseSendContent, judgedAt, t]);

  // Required while the gate is on: an enabled gate with no URL fails closed on every message.
  // A `user:pass@` URL is refused as the reader refuses it (credentials belong in the vault), or the
  // save would succeed on a field the runtime reads as unconfigured. See docs/contact-auth.md.
  const contactAuthUrlHasCredentials = (() => {
    try {
      const u = new URL(contactAuth.url.trim());
      return Boolean(u.username || u.password);
    } catch {
      return false;
    }
  })();
  // The conditions are the local rule; with none there is no rule.
  const contactAuthUsesRule = contactAuth.ruleConditions.length > 0;
  // The endpoint is asked only with its switch on: after the conditions when there are some, alone
  // when there are none. Off, its URL is kept but not asked, so an empty one is not an error.
  const contactAuthAsksEndpoint = contactAuth.endpointEnabled;
  const contactAuthEmpty = contactAuthGateEmpty(contactAuth);
  // The quiet refusal: no message, no note, and the conversation handed to humans. What a gate used
  // as a scope filter looks like, said in the section so it reads as a setup rather than a gap.
  const contactAuthQuietRefusal =
    !contactAuth.denyMessage.trim() &&
    !contactAuth.operatorNoteEnabled &&
    contactAuth.handoffEnabled;
  const contactAuthRuleBad =
    contactAuth.enabled && contactAuthRuleInvalid(contactAuth);
  const contactAuthUrlInvalid =
    contactAuth.enabled &&
    contactAuthAsksEndpoint &&
    (!contactAuth.url.trim() ||
      !isValidHttpUrl(contactAuth.url) ||
      contactAuthUrlHasCredentials);

  const visionBaseUrlInvalid =
    vision.enabled &&
    vision.provider === "openai-compatible" &&
    !visionCredBaseUrl &&
    !isValidHttpUrl(vision.baseURL);

  // The speech rewrite's model, resolved the way the RUNTIME will resolve it (inherited field by
  // field while the provider is the agent's own), so the picker queries with a key that works and
  // the endpoint check covers the inherited case too.
  const agentModel = {
    provider: agentModelProvider,
    credentialRef: agentModelCredentialRef,
    baseURL: agentModelBaseUrl,
  };
  const normalizeSource = ttsNormalizerPickerSource(
    tts,
    agentModel,
    ttsNormalizeCredBaseUrl,
  );
  // Blank means "the agent's", both here and in the resolver, so the fields below follow THIS
  // rather than the raw override: an openai-compatible agent whose rewrite inherits the provider
  // still runs against an endpoint, and hiding that field made it un-inspectable.
  // The key the fallback's voice and model lists are read with: its own, or the main voice's on the
  // same provider (the one it would run on).
  const fallbackPickerCredential =
    tts.fallbackCredentialRef ||
    (tts.fallbackProvider === tts.provider ? tts.credentialRef : "");
  const normalizeEffectiveProvider =
    tts.normalizeProvider || agentModelProvider;

  // The summarizer's model, resolved the SAME way, through the shared projection rather than a
  // second copy of the rule.
  const memoryOverride = {
    provider: memory.provider,
    model: memory.model,
    credentialRef: memory.credentialRef,
    baseURL: memory.baseURL,
  };
  // The endpoint half of the same resolution, and the reason it is here rather than only on the
  // field: the summariser is the second override in this tab, and the first one already blocks the
  // save on both of these. A section that renders the picker without them saves a configuration the
  // runtime refuses, and the operator's only signal is attendances quietly staying raw.
  // The summary model serves both summarisers: the attendance's and the contact's other inboxes'.
  const summaryModelInUse = memory.compactionEnabled || otherInboxes.enabled;
  const memoryBaseUrlInvalid = overrideBaseUrlInvalid(
    memoryOverride,
    agentModel,
    memoryCredBaseUrl,
    summaryModelInUse,
  );
  const memoryBaseUrlUnsupported = overrideBaseUrlUnsupported(
    memoryOverride,
    agentModel,
    memoryCredBaseUrl,
    summaryModelInUse,
  );
  const fallbackOverride = {
    provider: modelFallback.provider,
    model: modelFallback.model,
    credentialRef: modelFallback.credentialRef,
    baseURL: modelFallback.baseURL,
  };
  // A fallback is CONFIGURED once a destination is named, and every check below reads this
  // flag, including the endpoint ones, so it has to be the backend's own predicate: a model-less
  // `openai-compatible` fallback is configured, and its base URL must still be checked.
  const fallbackConfigured = fallbackIsConfigured(modelFallback);
  // Named, and on the save gate, because the round trip does not survive it: `modelFallbackToStored`
  // persists `{provider: "openai", model: null}`, `hasModelFallback` answers false, and the form
  // reader maps that straight back to "No fallback" — so the provider the operator picked is gone on
  // the next load with nothing on screen to say why. The write boundary refuses it too
  // (`assertSettingsModelFallback`, which is what covers the MCP patch); this is what keeps the
  // operator from meeting that refusal as a 400 on a button they were never stopped from pressing.
  const fallbackModelMissing = fallbackModelIsMissing(modelFallback);
  // The snoozed ladder's cadences, checked the way its reader reads them (a label taken twice, a
  // cadence with no step). On the gate only while its fields are drawn: a watcher hides the section and
  // the switch hides the cadences, and a Save held by a field nobody can see is a dead button.
  const snoozedIssues = useMemo(
    () => snoozedFollowUpIssues(snoozedFollowUp),
    [snoozedFollowUp],
  );
  const snoozedFollowUpInvalid = snoozedFollowUpBlocksSave(
    snoozedFollowUp,
    mode,
  );
  // The follow-up model's endpoint checks, asked while a ladder that draws its fields is on.
  const followUpModelShown =
    mode !== "monitoring" && (followUp.enabled || snoozedFollowUp.enabled);
  const followUpModelBlocksSave =
    overrideBaseUrlInvalid(
      followUpModel,
      agentModel,
      followUpModelCredBaseUrl,
      followUpModelShown,
    ) ||
    overrideBaseUrlUnsupported(
      followUpModel,
      agentModel,
      followUpModelCredBaseUrl,
      followUpModelShown,
    );
  const fallbackSource = overridePickerSource(
    fallbackOverride,
    agentModel,
    modelFallbackCredBaseUrl,
  );
  const fallbackEffectiveProvider =
    modelFallback.provider || agentModelProvider;
  const fallbackNeedsOwnCredential = overrideNeedsOwnCredential(
    fallbackOverride,
    agentModel,
    modelFallbackCredBaseUrl,
  );
  const fallbackBaseUrlInvalid = overrideBaseUrlInvalid(
    fallbackOverride,
    agentModel,
    modelFallbackCredBaseUrl,
    fallbackConfigured,
  );
  const fallbackBaseUrlUnsupported = overrideBaseUrlUnsupported(
    fallbackOverride,
    agentModel,
    modelFallbackCredBaseUrl,
    fallbackConfigured,
  );
  const normalizeBaseUrlInvalid = ttsNormalizerBaseUrlInvalid(
    tts,
    agentModel,
    ttsNormalizeCredBaseUrl,
  );
  const normalizeBaseUrlUnsupported = ttsNormalizerBaseUrlUnsupported(
    tts,
    agentModel,
    ttsNormalizeCredBaseUrl,
  );

  // Transcription language: a curated dropdown with an "other" escape to a free-text ISO code.
  const sttLangKnown = (STT_LANGUAGES as readonly string[]).includes(
    stt.language,
  );
  const langNames = (() => {
    try {
      return new Intl.DisplayNames([i18n.language], { type: "language" });
    } catch {
      return null;
    }
  })();
  const langLabel = (code: string) => {
    const name = langNames?.of(code);
    return name && name !== code ? `${name} (${code})` : code;
  };

  // Section index: the left-rail nav + scroll-spy track these in order. Labels reuse the section
  // titles; icons are thematic.
  const sections = [
    {
      id: "availability",
      icon: CalendarClock,
      label: t("editor.availability", "Availability"),
    },
    {
      id: "debounce",
      icon: Layers,
      label: t("editor.debounce", "Message grouping (debounce)"),
    },
    {
      id: "stt",
      icon: Mic,
      label: t("editor.stt", "Voice transcription (audio)"),
    },
    {
      id: "vision",
      icon: Image,
      label: t("editor.vision", "Image & document reading"),
    },
    {
      id: "tts",
      icon: Volume2,
      label: t("editor.tts", "Audio replies (text-to-speech)"),
    },
    {
      id: "split",
      icon: Scissors,
      label: t("editor.split", "Reply in multiple messages"),
    },
    {
      id: "readReceipt",
      icon: CheckCheck,
      label: t("editor.readReceipt", "Read receipts"),
    },
    {
      id: "signature",
      icon: PenLine,
      label: t("editor.signature", "Signature"),
    },
    {
      id: "attributeContext",
      icon: ListChecks,
      label: t("editor.attributeContext", "Data in context"),
    },
    {
      id: "otherInboxes",
      icon: Inbox,
      label: t("editor.otherInboxes.title", "Other inboxes of the contact"),
    },
    // Last of the behaviour sections and before the operational ones: most agents never turn this
    // on, so it does not belong above the grouping/audio/memory settings every agent uses — but it
    // decides whether the agent speaks at all, so it does not belong at the very bottom either.
    {
      id: "contactAuth",
      icon: ShieldCheck,
      label: t("editor.contactAuth", "Who this agent serves"),
    },
    {
      id: "takeover",
      icon: UserRoundCheck,
      label: t("editor.takeover", "When a person answers"),
    },
    {
      id: "conversationNotes",
      icon: StickyNote,
      label: t("editor.conversationNotes", "Notes in the conversation"),
    },
    {
      id: "limits",
      icon: Gauge,
      label: t("editor.limits", "Execution limits"),
    },
    {
      id: "memory",
      icon: Brain,
      label: t("editor.memory", "Memory"),
    },
    {
      id: "modelFallback",
      icon: LifeBuoy,
      label: t("editor.modelFallback", "Fallback provider"),
    },
    {
      id: "observability",
      icon: ScrollText,
      label: t("editor.observability", "Logs"),
    },
    {
      id: "proactive",
      icon: Megaphone,
      label: t("editor.proactiveSection", "Proactive messages"),
    },
    {
      id: "snoozedFollowUp",
      icon: BellRing,
      label: t("editor.snoozedFollowUp", "Snoozed follow-up"),
    },
  ];

  const watcher = mode === "monitoring";
  // A watcher deciding with questions and rules runs no chat model, so the sections that configure
  // one (memory is compacted by it, the fallback stands in for it) are not drawn for it (agents#1224).
  const chatModelUnused = watcher && observation.engine === "decisions";
  const visibleSections = watcher
    ? [
        {
          id: "observation",
          icon: Eye,
          label: t("editor.observation", "Observation"),
        },
        ...sections.filter(
          (s) =>
            MONITORING_SECTIONS.has(s.id) &&
            watcherSectionUsed(observation.engine, s.id),
        ),
      ]
    : sections;

  // The follow-up's schedule (`followUpHoursId`, else the agent's main one) holds BOTH ladders, so it
  // is drawn under each one that is on: an operator with only the snoozed ladder on would otherwise
  // have no way to see or change when its reminders fire.
  // The follow-up turns' own model, drawn in both ladders' sections like the schedule above it: one
  // value, edited from either.
  // Drawn like the memory's summary model: a title with a "?" holding what the model does, then the
  // fields. `note` is a line that must stay in sight (the snoozed section's "shared" reminder).
  const followUpModelField = (help: string, note?: string) => (
    <div className="flex flex-col gap-3">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        {t("editor.followUpModel", "Follow-up model")}
        <HelpPopover
          content={help}
          label={t("editor.followUpModel", "Follow-up model")}
        />
      </p>
      {note && <p className="text-text-secondary text-xs">{note}</p>}
      <ModelOverrideFields
        value={followUpModel}
        onChange={setFollowUpModel}
        parent={agentModel}
        credBaseUrl={followUpModelCredBaseUrl}
        credentialError={refusals.followUpModelCredential ?? undefined}
        sameAsLabel={t("editor.followUpModelSameAsAgent", "Same as the agent")}
        credentialHint={t(
          "editor.followUpModelCredentialHint",
          "Required when the follow-ups use another provider; without its own key, no follow-up is sent.",
        )}
        baseURLHint={t(
          "editor.followUpModelBaseURLHint",
          "Required for OpenAI-compatible endpoints, unless the credential already carries one.",
        )}
      />
    </div>
  );

  const followUpScheduleField = (description: string) => (
    <FormField
      label={t("editor.followUpWindowField", "Allowed schedule")}
      group
      description={description}
    >
      <SchedulePicker
        value={followUpHoursId}
        onChange={setFollowUpHoursId}
        schedules={hours.map(toScheduleOption)}
        emptyLabel={t(
          "editor.followUpHoursDefault",
          "Follow agent's main schedule",
        )}
        emptySummary={(() => {
          if (businessHoursId) {
            const inherited = hours.find(
              (h) => String(h.id) === businessHoursId,
            );
            if (inherited) {
              const summary = formatWindowsSummary(
                toScheduleOption(inherited).windows,
                t("schedule.noWindows", "No windows"),
                i18n.language,
              );
              return `${t("editor.followUpHoursInherited", "Inherited:")} ${inherited.name} — ${summary}`;
            }
          }
          return t(
            "editor.followUpHoursAnyTime",
            "No schedule set — follow-up may fire at any time.",
          );
        })()}
        aria-label={t("editor.followUpWindowField", "Allowed schedule")}
        onScheduleSaved={(savedId) => {
          onScheduleSaved(savedId, setFollowUpHoursId);
        }}
      />
    </FormField>
  );

  return (
    <div className="flex grow flex-col gap-4" data-problems-root="behavior">
      <div className="flex gap-6">
        <SectionNav sections={visibleSections} />
        <div className="flex min-w-0 grow flex-col gap-4">
          {watcher && (
            <ObservationSection
              observation={observation}
              setObservation={setObservation}
              showErrors={observationAttempted}
            />
          )}
          <Section
            id="availability"
            hidden={watcher}
            icon={CalendarClock}
            title={t("editor.availability", "Availability")}
            description={t(
              "editor.availabilityHint",
              "When the agent is active and answering. Outside these hours it stays silent and notifies the operator with a private note. Below, choose what else it does with those messages.",
            )}
          >
            <FormField
              label={t("editor.businessHours", "Business hours")}
              group
            >
              <SchedulePicker
                value={businessHoursId}
                onChange={setBusinessHoursId}
                schedules={hours.map(toScheduleOption)}
                emptyLabel={t("editor.always", "Always on")}
                aria-label={t("editor.businessHours", "Business hours")}
                onScheduleSaved={(savedId) => {
                  onScheduleSaved(savedId, setBusinessHoursId);
                }}
              />
            </FormField>
            <SwitchField
              checked={awayEnabled}
              onCheckedChange={setAwayEnabled}
              label={t(
                "editor.awayEnabled",
                "Reply to the customer while closed",
              )}
            />
            {awayEnabled && (
              <FormField
                label={t("editor.awayMessage", "Out-of-hours message")}
                error={refusals.awayMessage}
                description={t(
                  "editor.awayMessageHint",
                  "Sent once a day per conversation; use {next_open}, or {proximo_atendimento} in Portuguese, for the next opening.",
                )}
              >
                <Textarea
                  value={awayMessage}
                  onChange={(e) => setAwayMessage(e.target.value)}
                  rows={2}
                  maxLength={TEMPLATE_MESSAGE_MAX}
                  placeholder={t(
                    "editor.awayMessagePlaceholder",
                    "We are closed right now. We will be back {next_open}.",
                  )}
                />
              </FormField>
            )}
            <FormField
              label={t("editor.outOfHours", "Messages received while closed")}
              group
              help={t(
                "editor.outOfHoursHelp",
                "Every option leaves a private note, once per closed period, saying what will happen.\n\nAnswer at the opening: one reply per conversation in the first minutes. When WhatsApp's 24-hour window has closed and there is no template, the conversation is opened for the team instead.\n\nOpen for the team: while the conversation is open the agent does not answer in it, until somebody hands it back. Applies to new messages. An agent in test mode does not use this option: it keeps the rules of test mode.",
              )}
            >
              <ChoiceCards<OutOfHoursAction>
                value={outOfHours.action}
                onChange={(action) =>
                  setOutOfHours({ action, unconfirmed: false })
                }
                aria-label={t(
                  "editor.outOfHours",
                  "Messages received while closed",
                )}
                className="sm:grid-cols-3"
                options={[
                  {
                    value: "answer_at_opening",
                    icon: AlarmClockCheck,
                    title: t(
                      "editor.outOfHoursAnswer",
                      "Answer at the opening",
                    ),
                    hint: t(
                      "editor.outOfHoursAnswerHint",
                      "The agent answers in the first minutes after the hours open. The customer waits until then.",
                    ),
                    testId: "out-of-hours-answer_at_opening",
                  },
                  {
                    value: "open_for_team",
                    icon: Inbox,
                    title: t("editor.outOfHoursTeam", "Open for the team"),
                    hint: t(
                      "editor.outOfHoursTeamHint",
                      "The conversation goes to the team's queue as soon as the message arrives, and the agent stays quiet in it until it is handed back.",
                    ),
                    testId: "out-of-hours-open_for_team",
                  },
                  {
                    value: "note_only",
                    icon: StickyNote,
                    title: t("editor.outOfHoursNote", "Only leave the note"),
                    hint: t(
                      "editor.outOfHoursNoteHint",
                      "The conversation stays pending with a private note. Nobody answers until the team does or the customer writes again.",
                    ),
                    testId: "out-of-hours-note_only",
                  },
                ]}
              />
              {outOfHours.unconfirmed && businessHoursId !== "" && (
                <div
                  role="status"
                  className="border-warning bg-warning-soft text-text-primary mt-3 flex flex-col gap-2 rounded-lg border px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="flex items-start gap-2">
                    <AlertTriangle
                      className="text-warning mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    {t(
                      "editor.outOfHoursUnconfirmed",
                      "New: a message that arrives out of hours now opens the conversation for the team. Before, it only got a note. Keep it this way or pick another option, then save.",
                    )}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start sm:self-auto"
                    data-testid="out-of-hours-confirm"
                    onClick={() =>
                      setOutOfHours({ ...outOfHours, unconfirmed: false })
                    }
                  >
                    {t("editor.outOfHoursConfirm", "Keep this option")}
                  </Button>
                </div>
              )}
            </FormField>
          </Section>

          <Section
            id="debounce"
            hidden={watcher}
            icon={Layers}
            title={t("editor.debounce", "Message grouping (debounce)")}
            description={t(
              "editor.debounceHint",
              "Wait for the customer to stop typing, then answer their whole burst in one reply.",
            )}
          >
            <SwitchField
              checked={debounce.enabled}
              onCheckedChange={(v) => setDebounce({ ...debounce, enabled: v })}
              label={t(
                "editor.debounceEnabled",
                "Group rapid messages before replying",
              )}
            />
            {debounce.enabled && (
              <div className="grid gap-4 sm:grid-cols-3">
                <FormField
                  label={t("editor.debounceWindow", "Wait window (s)")}
                  description={t(
                    "editor.debounceWindowHint",
                    "Idle time after the last message before replying (3-120).",
                  )}
                >
                  <NumberInput
                    range={DEBOUNCE_RANGES.windowSeconds}
                    value={debounce.windowSeconds}
                    onChange={(e) =>
                      setDebounce({
                        ...debounce,
                        windowSeconds: e.target.value,
                      })
                    }
                  />
                </FormField>
                <FormField
                  label={t(
                    "editor.debounceMaxMessages",
                    "Max messages / reply",
                  )}
                  description={t(
                    "editor.debounceMaxMessagesHint",
                    "Cap on messages grouped into one turn (1-50).",
                  )}
                >
                  <NumberInput
                    range={DEBOUNCE_RANGES.maxMessagesPerBurst}
                    value={debounce.maxMessagesPerBurst}
                    onChange={(e) =>
                      setDebounce({
                        ...debounce,
                        maxMessagesPerBurst: e.target.value,
                      })
                    }
                  />
                </FormField>
                <FormField
                  label={t("editor.debounceMaxWindow", "Max total wait (s)")}
                  description={t(
                    "editor.debounceMaxWindowHint",
                    "Reply at most this long after the first message, even if more keep arriving.",
                  )}
                >
                  <NumberInput
                    range={DEBOUNCE_RANGES.maxWindowSeconds}
                    value={debounce.maxWindowSeconds}
                    onChange={(e) =>
                      setDebounce({
                        ...debounce,
                        maxWindowSeconds: e.target.value,
                      })
                    }
                  />
                </FormField>
              </div>
            )}
          </Section>

          <Section
            id="stt"
            icon={Mic}
            title={t("editor.stt", "Voice transcription (audio)")}
            description={t(
              "editor.sttHint",
              "Transcribe customer voice notes so the agent can read and answer them.",
            )}
          >
            <SwitchField
              checked={stt.enabled}
              onCheckedChange={(v) => setStt({ ...stt, enabled: v })}
              label={t("editor.sttEnabled", "Transcribe voice notes")}
            />
            {stt.enabled && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField label={t("editor.sttProvider", "Provider")}>
                    <Select
                      value={stt.provider}
                      onChange={(e) =>
                        setStt({ ...stt, provider: e.target.value })
                      }
                    >
                      {STT_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {providerLabel(p, t)}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                  <FormField
                    label={t("editor.sttCredential", "API key")}
                    error={refusals.sttCredential}
                    group
                  >
                    <CredentialPicker
                      value={stt.credentialRef}
                      onChange={(v) => setStt({ ...stt, credentialRef: v })}
                      required={stt.provider !== "openai-compatible"}
                      compatibleTypes={credentialCompat.stt(stt.provider)}
                      defaultCreateType={credentialCompat.stt(stt.provider)[0]}
                      ariaLabel={t("editor.sttCredential", "API key")}
                    />
                  </FormField>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    label={t("editor.sttModel", "Model")}
                    group
                    description={t(
                      "editor.sttModelHint",
                      "Leave blank for the provider default.",
                    )}
                  >
                    <ModelPicker
                      value={stt.model}
                      onChange={(v) => setStt({ ...stt, model: v })}
                      provider={stt.provider}
                      capability="transcription"
                      credentialRef={stt.credentialRef || undefined}
                      baseURL={sttCredBaseUrl ?? (stt.baseURL || undefined)}
                      placeholder={STT_DEFAULT_MODEL[stt.provider] ?? ""}
                      aria-label={t("editor.sttModel", "Model")}
                    />
                  </FormField>
                  <FormField label={t("editor.sttLanguage", "Language")} group>
                    <div className="flex flex-col gap-2">
                      <Select
                        value={sttLangKnown ? stt.language : "other"}
                        onChange={(e) =>
                          setStt({
                            ...stt,
                            language:
                              e.target.value === "other" ? "" : e.target.value,
                          })
                        }
                      >
                        {STT_LANGUAGES.map((l) => (
                          <option key={l} value={l}>
                            {langLabel(l)}
                          </option>
                        ))}
                        <option value="other">
                          {t("editor.sttLanguageOther", "Other (custom code)")}
                        </option>
                      </Select>
                      {!sttLangKnown && (
                        <Input
                          value={stt.language}
                          onChange={(e) =>
                            setStt({ ...stt, language: e.target.value })
                          }
                          placeholder="pt-BR"
                          aria-label={t(
                            "editor.sttLanguageCustom",
                            "Custom language code",
                          )}
                        />
                      )}
                    </div>
                  </FormField>
                </div>
                {stt.provider === "openai-compatible" && (
                  <FormField
                    label={t("editor.sttBaseURL", "Base URL")}
                    description={
                      sttCredBaseUrl
                        ? t(
                            "editor.baseURLFromCredential",
                            "Defined by the selected credential.",
                          )
                        : t(
                            "editor.sttBaseURLHint",
                            "Required for OpenAI-compatible transcription endpoints.",
                          )
                    }
                    error={
                      sttBaseUrlInvalid && stt.baseURL.trim()
                        ? t("common.invalidUrl", "Must be a valid http(s) URL.")
                        : null
                    }
                  >
                    <Input
                      value={sttCredBaseUrl ?? stt.baseURL}
                      onChange={(e) =>
                        setStt({ ...stt, baseURL: e.target.value })
                      }
                      disabled={!!sttCredBaseUrl}
                      placeholder="https://api.groq.com/openai/v1"
                    />
                  </FormField>
                )}
              </>
            )}
          </Section>

          <Section
            id="vision"
            icon={Image}
            title={t("editor.vision", "Image & document reading")}
            description={t(
              "editor.visionHint",
              "Extract the content of images and PDFs the customer sends so the agent can read them.",
            )}
          >
            <SwitchField
              checked={vision.enabled}
              onCheckedChange={(v) => setVision({ ...vision, enabled: v })}
              label={t("editor.visionEnabled", "Read images and documents")}
            />
            {vision.enabled && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    label={t("editor.visionProvider", "Provider")}
                    // NOTE: Said here, and not only in the docs, because the alternative way to learn it is a PDF
                    // that comes back unextracted mid-attendance.
                    hint={
                      visionAcceptsDocuments(
                        vision.provider,
                        visionCredBaseUrl ?? vision.baseURL,
                      )
                        ? undefined
                        : t(
                            "editor.visionImageOnly",
                            "PDF attachments are skipped with this setup; only images are read.",
                          )
                    }
                  >
                    <Select
                      value={vision.provider}
                      onChange={(e) =>
                        setVision({ ...vision, provider: e.target.value })
                      }
                    >
                      {VISION_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {providerLabel(p, t)}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                  <FormField
                    label={t("editor.visionCredential", "API key")}
                    error={refusals.visionCredential}
                    group
                  >
                    <CredentialPicker
                      value={vision.credentialRef}
                      onChange={(v) =>
                        setVision({ ...vision, credentialRef: v })
                      }
                      required={vision.provider !== "openai-compatible"}
                      compatibleTypes={credentialCompat.vision(vision.provider)}
                      defaultCreateType={
                        credentialCompat.vision(vision.provider)[0]
                      }
                      ariaLabel={t("editor.visionCredential", "API key")}
                    />
                  </FormField>
                </div>
                <FormField
                  label={t("editor.visionModel", "Model")}
                  group
                  // NOTE: What a provider reads is a property of the provider, so it is said on the provider
                  // field above, not listed here.
                  description={t(
                    "editor.visionModelHint",
                    "Leave blank for the provider default.",
                  )}
                >
                  <ModelPicker
                    value={vision.model}
                    onChange={(v) => setVision({ ...vision, model: v })}
                    provider={vision.provider}
                    capability="vision"
                    credentialRef={vision.credentialRef || undefined}
                    baseURL={visionCredBaseUrl ?? (vision.baseURL || undefined)}
                    placeholder={VISION_DEFAULT_MODEL[vision.provider] ?? ""}
                    offersDefault
                    aria-label={t("editor.visionModel", "Model")}
                  />
                </FormField>
                {vision.provider === "openai-compatible" && (
                  <FormField
                    label={t("editor.visionBaseURL", "Base URL")}
                    description={
                      visionCredBaseUrl
                        ? t(
                            "editor.baseURLFromCredential",
                            "Defined by the selected credential.",
                          )
                        : t(
                            "editor.visionBaseURLHint",
                            "Required for OpenAI-compatible vision endpoints (e.g. a self-hosted Qwen-VL).",
                          )
                    }
                    error={
                      visionBaseUrlInvalid && vision.baseURL.trim()
                        ? t("common.invalidUrl", "Must be a valid http(s) URL.")
                        : null
                    }
                  >
                    <Input
                      value={visionCredBaseUrl ?? vision.baseURL}
                      onChange={(e) =>
                        setVision({ ...vision, baseURL: e.target.value })
                      }
                      disabled={!!visionCredBaseUrl}
                      placeholder="https://your-qwen-endpoint/v1"
                    />
                  </FormField>
                )}
                <FormField
                  error={refusals.visionExtractionPrompt}
                  label={
                    <span className="flex items-center justify-between gap-2">
                      <span>
                        {t("editor.visionPrompt", "Extraction prompt")}
                      </span>
                      {vision.extractionPrompt.trim() !==
                        DEFAULT_EXTRACTION_PROMPT && (
                        <button
                          type="button"
                          className="text-accent text-xs font-normal hover:underline"
                          onClick={() =>
                            setVision({
                              ...vision,
                              extractionPrompt: DEFAULT_EXTRACTION_PROMPT,
                            })
                          }
                        >
                          {t("editor.visionPromptReset", "Restore default")}
                        </button>
                      )}
                    </span>
                  }
                  description={t(
                    "editor.visionPromptHint",
                    "How the model should read the file.",
                  )}
                >
                  <Textarea
                    value={vision.extractionPrompt}
                    onChange={(e) =>
                      setVision({
                        ...vision,
                        extractionPrompt: e.target.value,
                      })
                    }
                    rows={3}
                    maxLength={EXTRACTION_PROMPT_MAX}
                    placeholder={DEFAULT_EXTRACTION_PROMPT}
                  />
                  <FieldSize
                    max={EXTRACTION_PROMPT_MAX}
                    text={vision.extractionPrompt}
                    fallback={DEFAULT_EXTRACTION_PROMPT}
                    sentWith="vision"
                  />
                </FormField>
              </>
            )}
          </Section>

          <Section
            id="tts"
            hidden={watcher}
            icon={Volume2}
            title={t("editor.tts", "Audio replies (text-to-speech)")}
            description={t(
              "editor.ttsHint",
              "Optionally answer with a voice note.",
            )}
          >
            <FormField label={t("editor.ttsMode", "When to reply with audio")}>
              <Select
                value={tts.mode}
                onChange={(e) => setTts({ ...tts, mode: e.target.value })}
              >
                <option value="never">
                  {t("editor.ttsModeNever", "Never (text only)")}
                </option>
                <option value="mirror">
                  {t("editor.ttsModeMirror", "When the customer sends audio")}
                </option>
                <option value="preference">
                  {t(
                    "editor.ttsModePreference",
                    "Follow the customer's preference",
                  )}
                </option>
              </Select>
            </FormField>
            {tts.mode !== "never" && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField label={t("editor.ttsProvider", "Provider")}>
                    <Select
                      value={tts.provider}
                      onChange={(e) =>
                        setTts({ ...tts, provider: e.target.value })
                      }
                    >
                      {TTS_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {providerLabel(p, t)}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                  <FormField
                    label={t("editor.ttsCredential", "API key")}
                    error={refusals.ttsCredential}
                    group
                  >
                    <CredentialPicker
                      value={tts.credentialRef}
                      onChange={(v) => setTts({ ...tts, credentialRef: v })}
                      required
                      compatibleTypes={credentialCompat.tts(tts.provider)}
                      defaultCreateType={credentialCompat.tts(tts.provider)[0]}
                      ariaLabel={t("editor.ttsCredential", "API key")}
                    />
                  </FormField>
                </div>
                {tts.provider === "openrouter" && (
                  <div className="border-warning bg-warning-soft text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                    <AlertTriangle
                      className="text-warning mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {t(
                        "editor.ttsOpenRouterFileWarning",
                        "OpenRouter doesn't output Ogg/Opus, so replies arrive as a regular audio file attachment, not a native WhatsApp voice note (PTT).",
                      )}
                    </span>
                  </div>
                )}
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    label={t("editor.ttsVoice", "Voice")}
                    // A ComboBox-based picker, not one focusable control: `group` per the
                    // repo rule, so the label names the group instead of dangling.
                    group
                    description={t(
                      "editor.ttsVoiceHint",
                      "Voice id/name (required for ElevenLabs).",
                    )}
                  >
                    <TtsOptionPicker
                      kind="voices"
                      provider={tts.provider}
                      credentialRef={tts.credentialRef}
                      value={tts.voice}
                      onChange={(v) => setTts({ ...tts, voice: v })}
                      placeholder={
                        TTS_DEFAULT_VOICE[tts.provider] ||
                        t("editor.ttsVoiceRequired", "required")
                      }
                      ariaLabel={t("editor.ttsVoice", "Voice")}
                    />
                  </FormField>
                  <FormField
                    label={t("editor.ttsModel", "Model")}
                    // A ComboBox-based picker, not one focusable control: `group` per the
                    // repo rule, so the label names the group instead of dangling.
                    group
                    description={t(
                      "editor.ttsModelHint",
                      "Leave blank for the provider default.",
                    )}
                  >
                    <TtsOptionPicker
                      kind="models"
                      provider={tts.provider}
                      credentialRef={tts.credentialRef}
                      value={tts.model}
                      onChange={(v) => setTts({ ...tts, model: v })}
                      placeholder={TTS_DEFAULT_MODEL[tts.provider] ?? ""}
                      ariaLabel={t("editor.ttsModel", "Model")}
                    />
                  </FormField>
                </div>
                <div className="flex flex-col gap-1.5">
                  <SwitchField
                    checked={tts.normalize}
                    onCheckedChange={(v) => setTts({ ...tts, normalize: v })}
                    label={t(
                      "editor.ttsNormalize",
                      "Rewrite the reply to be spoken, not read",
                    )}
                    help={t(
                      "editor.ttsNormalizeHelp",
                      "This option prepares audio replies to be heard rather than read.\n\nNumbers, dates, and amounts become words, while lists of options become natural spoken sentences.\n\nThe AI processes each audio reply one extra time. Logs show this as a separate step, and the dashboard tracks its usage separately.",
                    )}
                  />
                </div>
                {tts.normalize && (
                  <div className="flex flex-col gap-3">
                    <p className="flex items-center gap-1.5 text-sm font-medium">
                      {t("editor.ttsNormalizeModel", "Rewrite model")}
                      <HelpPopover
                        content={t(
                          "editor.ttsNormalizeModelHelp",
                          "The rewrite model adjusts the text before each audio reply is generated.\n\nA cheaper model lowers the cost of these replies and is usually enough for this task, which is simpler than writing the answer.\n\nRewriting runs for every audio reply. Agent model uses the same model as the conversation.",
                        )}
                        label={t("editor.ttsNormalizeModel", "Rewrite model")}
                      />
                    </p>
                    <FormField label={t("editor.provider", "Provider")}>
                      <Select
                        value={tts.normalizeProvider}
                        onChange={(e) =>
                          setTts((prev) =>
                            ttsNormalizerProviderChanged(prev, e.target.value),
                          )
                        }
                      >
                        <option value="">
                          {t(
                            "editor.ttsNormalizeSameAsAgent",
                            "Same as the agent",
                          )}
                        </option>
                        {MODEL_PROVIDERS.map((p) => (
                          <option key={p} value={p}>
                            {providerLabel(p, t)}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                    <FormField
                      label={t("editor.credential", "API key")}
                      error={refusals.ttsNormalizeCredential}
                      description={t(
                        "editor.ttsNormalizeCredentialHint",
                        "Required when the provider differs from the agent's: the agent's key is never sent to another vendor, so without a key of its own the rewrite is skipped and the audio goes out unrewritten.",
                      )}
                      group
                    >
                      <CredentialPicker
                        value={tts.normalizeCredentialRef}
                        onChange={(v) =>
                          setTts(
                            ttsNormalizerOverridePicked(
                              tts,
                              "normalizeCredentialRef",
                              v,
                              agentModelProvider,
                            ),
                          )
                        }
                        required={ttsNormalizerNeedsOwnCredential(
                          tts,
                          agentModel,
                          ttsNormalizeCredBaseUrl,
                        )}
                        compatibleTypes={credentialCompat.model(
                          normalizeEffectiveProvider,
                        )}
                        defaultCreateType={
                          credentialCompat.model(normalizeEffectiveProvider)[0]
                        }
                        ariaLabel={t("editor.credential", "API key")}
                      />
                    </FormField>
                    <FormField label={t("editor.model", "Model")} group>
                      <ModelPicker
                        value={tts.normalizeModel}
                        onChange={(v) =>
                          setTts(
                            ttsNormalizerOverridePicked(
                              tts,
                              "normalizeModel",
                              v,
                              agentModelProvider,
                            ),
                          )
                        }
                        provider={normalizeEffectiveProvider}
                        // The picker lists models by CALLING the provider, so it has to use the
                        // credential the rewrite will actually run on: the agent's own, while
                        // the provider is unchanged and no dedicated key was picked.
                        credentialRef={
                          normalizeSource.credentialRef || undefined
                        }
                        baseURL={normalizeSource.baseURL || undefined}
                        // NOTE: blank inherits the AGENT's model while the provider is unchanged,
                        // and only falls back to the provider default once it differs (see
                        // resolveNormalizeModel). The placeholder has to say the same thing, or
                        // the operator reads one model here and another one runs.
                        placeholder={
                          normalizeEffectiveProvider === agentModelProvider
                            ? agentModelName ||
                              (PROVIDER_DEFAULT_MODEL[
                                normalizeEffectiveProvider
                              ] ??
                                "")
                            : (PROVIDER_DEFAULT_MODEL[
                                normalizeEffectiveProvider
                              ] ?? "")
                        }
                        aria-label={t("editor.model", "Model")}
                      />
                    </FormField>
                    {(normalizeEffectiveProvider === "openai-compatible" ||
                      !!ttsNormalizeCredBaseUrl ||
                      !!tts.normalizeBaseURL.trim()) && (
                      <FormField
                        label={t("editor.baseURL", "Base URL")}
                        description={
                          ttsNormalizeCredBaseUrl
                            ? t(
                                "editor.baseURLFromCredential",
                                "Defined by the selected credential.",
                              )
                            : t(
                                "editor.ttsNormalizeBaseURLHint",
                                "Required for OpenAI-compatible endpoints, unless the credential already carries one.",
                              )
                        }
                        error={
                          normalizeBaseUrlUnsupported
                            ? t(
                                "editor.baseURLNotSentByProvider",
                                "This provider does not send a base URL: the request would go to its own endpoint instead. Pick a credential without one, or use an OpenAI-compatible provider.",
                              )
                            : normalizeBaseUrlInvalid &&
                                tts.normalizeBaseURL.trim()
                              ? t(
                                  "common.invalidUrl",
                                  "Must be a valid http(s) URL.",
                                )
                              : null
                        }
                      >
                        <Input
                          value={
                            ttsNormalizeCredBaseUrl ?? tts.normalizeBaseURL
                          }
                          onChange={(e) =>
                            setTts({
                              ...tts,
                              normalizeBaseURL: e.target.value,
                            })
                          }
                          disabled={!!ttsNormalizeCredBaseUrl}
                          placeholder="https://api.groq.com/openai/v1"
                        />
                      </FormField>
                    )}
                  </div>
                )}
                {/* Fallback voice */}
                <div className="border-border flex flex-col gap-3 border-t pt-4">
                  <div>
                    <h4 className="text-text-secondary text-sm font-medium">
                      {t("editor.ttsFallback", "Fallback voice")}
                    </h4>
                    <p className="text-text-muted text-xs">
                      {t(
                        "editor.ttsFallbackHint",
                        "Tried once when the main voice times out or its provider is overloaded (5xx, 429). An invalid key or request goes straight to text, so a broken main voice is never hidden.",
                      )}
                    </p>
                  </div>
                  <FormField label={t("editor.provider", "Provider")}>
                    <Select
                      value={tts.fallbackProvider}
                      onChange={(e) =>
                        setTts(ttsFallbackProviderChanged(tts, e.target.value))
                      }
                    >
                      <option value="">
                        {t("editor.ttsFallbackNone", "No fallback voice")}
                      </option>
                      {TTS_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {providerLabel(p, t)}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                  {tts.fallbackProvider && (
                    <>
                      <FormField
                        label={t("editor.credential", "API key")}
                        error={refusals.ttsFallbackCredential}
                        description={t(
                          "editor.ttsFallbackCredentialHint",
                          "Empty uses the main voice's key on the same provider. Another provider needs its own: a key is never sent to another vendor.",
                        )}
                        group
                      >
                        <CredentialPicker
                          value={tts.fallbackCredentialRef}
                          onChange={(v) =>
                            setTts({ ...tts, fallbackCredentialRef: v })
                          }
                          required={ttsFallbackNeedsOwnCredential(tts)}
                          compatibleTypes={credentialCompat.tts(
                            tts.fallbackProvider,
                          )}
                          defaultCreateType={
                            credentialCompat.tts(tts.fallbackProvider)[0]
                          }
                          ariaLabel={t("editor.credential", "API key")}
                        />
                      </FormField>
                      <FormField
                        label={t("editor.ttsVoice", "Voice")}
                        // A ComboBox-based picker, not one focusable control: `group` per the
                        // repo rule, so the label names the group instead of dangling.
                        group
                      >
                        <TtsOptionPicker
                          kind="voices"
                          provider={tts.fallbackProvider}
                          credentialRef={fallbackPickerCredential}
                          value={tts.fallbackVoice}
                          onChange={(v) => setTts({ ...tts, fallbackVoice: v })}
                          placeholder={
                            TTS_DEFAULT_VOICE[tts.fallbackProvider] ||
                            t("editor.ttsVoiceRequired", "required")
                          }
                          ariaLabel={t("editor.ttsVoice", "Voice")}
                        />
                      </FormField>
                      <FormField label={t("editor.ttsModel", "Model")} group>
                        <TtsOptionPicker
                          kind="models"
                          provider={tts.fallbackProvider}
                          credentialRef={fallbackPickerCredential}
                          value={tts.fallbackModel}
                          onChange={(v) => setTts({ ...tts, fallbackModel: v })}
                          placeholder={
                            TTS_DEFAULT_MODEL[tts.fallbackProvider] ?? ""
                          }
                          ariaLabel={t("editor.ttsModel", "Model")}
                        />
                      </FormField>
                      <FallbackTimeoutField
                        value={tts.fallbackTimeoutSeconds}
                        onChange={(v) =>
                          setTts({ ...tts, fallbackTimeoutSeconds: v })
                        }
                        defaultSeconds={TTS_TIMEOUT_DEFAULT_MS / 1000}
                        range={TTS_TIMEOUT_RANGES.fallbackTimeoutSeconds}
                      />
                    </>
                  )}
                </div>
                {tts.provider === "elevenlabs" && (
                  <div className="flex flex-col gap-3">
                    <div>
                      <p className="text-sm font-medium">
                        {t("editor.ttsDelivery", "Voice delivery")}
                      </p>
                      <p className="text-text-muted text-xs">
                        {t(
                          "editor.ttsDeliveryHint",
                          "Leave a field blank to use the voice's own saved setting. Lower stability makes the delivery more expressive; high stability sounds monotone.",
                        )}
                      </p>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <FormField
                        label={t("editor.ttsStability", "Stability")}
                        description={t(
                          "editor.ttsStabilityHint",
                          "0 = expressive, 1 = monotone (0-1).",
                        )}
                      >
                        <NumberInput
                          range={TTS_VOICE_RANGES.stability}
                          optional
                          value={tts.stability}
                          onChange={(e) =>
                            setTts({ ...tts, stability: e.target.value })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t("editor.ttsSimilarity", "Similarity")}
                        description={t(
                          "editor.ttsSimilarityHint",
                          "How closely to match the original voice (0-1).",
                        )}
                      >
                        <NumberInput
                          range={TTS_VOICE_RANGES.similarityBoost}
                          optional
                          value={tts.similarityBoost}
                          onChange={(e) =>
                            setTts({ ...tts, similarityBoost: e.target.value })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t("editor.ttsStyle", "Style")}
                        description={t(
                          "editor.ttsStyleHint",
                          "Extra emphasis. Costs latency and can destabilize (0-1).",
                        )}
                      >
                        <NumberInput
                          range={TTS_VOICE_RANGES.style}
                          optional
                          value={tts.style}
                          onChange={(e) =>
                            setTts({ ...tts, style: e.target.value })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t("editor.ttsSpeed", "Speed")}
                        description={t(
                          "editor.ttsSpeedHint",
                          "Speaking rate, 1 being natural speed (0.25-4).",
                        )}
                      >
                        <NumberInput
                          range={TTS_VOICE_RANGES.speed}
                          optional
                          value={tts.speed}
                          onChange={(e) =>
                            setTts({ ...tts, speed: e.target.value })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t("editor.ttsSpeakerBoost", "Speaker boost")}
                        description={t(
                          "editor.ttsSpeakerBoostHint",
                          "The provider enables it by default; pick a value only to override that.",
                        )}
                      >
                        {/* a Select, not a Switch: this knob has THREE states, and a switch
                            would render the untouched "leave it to the voice" as visibly off while
                            the provider actually turns it on. */}
                        <Select
                          value={
                            tts.speakerBoost === null
                              ? ""
                              : String(tts.speakerBoost)
                          }
                          onChange={(e) =>
                            setTts({
                              ...tts,
                              speakerBoost:
                                e.target.value === ""
                                  ? null
                                  : e.target.value === "true",
                            })
                          }
                        >
                          <option value="">
                            {t("editor.ttsVoiceDefault", "Voice default")}
                          </option>
                          <option value="true">
                            {t("common.enabled", "Enabled")}
                          </option>
                          <option value="false">
                            {t("common.disabled", "Disabled")}
                          </option>
                        </Select>
                      </FormField>
                    </div>
                  </div>
                )}
                <FormField
                  label={t("editor.ttsCheckMode", "Audio check")}
                  help={t(
                    "editor.ttsCheckModeHelp",
                    "A synthesized voice note sometimes comes out broken: babbling, a hum or a silent gap. The detector listens to each one before it goes out.\n\nRecord only logs the verdict and changes nothing. Regenerate synthesizes a broken one again, and sends text if it keeps failing.\n\nThe detector's thresholds were calibrated on one provider's audio: on another provider, start on Record only and check what it flags.",
                  )}
                  description={
                    ttsCheck.configured ? undefined : (
                      <>
                        {t(
                          "editor.ttsCheckModeUnavailable",
                          "This install runs no audio detector (TTS_CHECK_URL).",
                        )}{" "}
                        <a
                          href={`${AGENTS_REPO_URL}/blob/main/docs/tts.md#checking-the-audio-tts_check_-issue-779`}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          {t("editor.ttsCheckModeDocs", "How to set it up")}
                        </a>
                      </>
                    )
                  }
                >
                  <Select
                    value={ttsCheck.configured ? tts.checkMode : ""}
                    disabled={!ttsCheck.configured}
                    onChange={(e) =>
                      setTts({
                        ...tts,
                        checkMode: e.target.value as TtsFormState["checkMode"],
                      })
                    }
                  >
                    <option value="">
                      {t(
                        "editor.ttsCheckModeDefault",
                        "Instance default ({{mode}})",
                        {
                          mode: checkModeLabel(
                            ttsCheck.configured ? ttsCheck.mode : "off",
                          ),
                        },
                      )}
                    </option>
                    {TTS_CHECK_MODES.map((m) => (
                      <option key={m} value={m}>
                        {checkModeLabel(m)}
                      </option>
                    ))}
                  </Select>
                </FormField>
                {/* A reply built to be read goes as text even when audio is on. */}
                <div className="flex flex-col gap-3">
                  <SwitchField
                    checked={tts.textInstead}
                    onCheckedChange={(v) => setTts({ ...tts, textInstead: v })}
                    label={t(
                      "editor.ttsTextInstead",
                      "Send long or list-like replies as text",
                    )}
                    help={t(
                      "editor.ttsTextInsteadHelp",
                      "A price table or a list of steps is hard to follow by ear. With this on, a reply past any of the limits below goes as a text message instead of a voice note. Leave a limit empty to turn that check off.",
                    )}
                  />
                  {tts.textInstead && (
                    <div className="grid gap-4 sm:grid-cols-3">
                      <FormField
                        label={t(
                          "editor.ttsTextOverChars",
                          "Longer than (characters)",
                        )}
                        description={t(
                          "editor.ttsTextOverCharsHint",
                          "Links do not count (80-4000).",
                        )}
                      >
                        <NumberInput
                          range={TTS_SPEAKABLE_RANGES.textOverChars}
                          optional
                          value={tts.textOverChars}
                          onChange={(e) =>
                            setTts({ ...tts, textOverChars: e.target.value })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t(
                          "editor.ttsTextOverListItems",
                          "List items, from",
                        )}
                        description={t(
                          "editor.ttsTextOverListItemsHint",
                          "Bullets, numbered steps or table rows (2-50).",
                        )}
                      >
                        <NumberInput
                          range={TTS_SPEAKABLE_RANGES.textOverListItems}
                          optional
                          value={tts.textOverListItems}
                          onChange={(e) =>
                            setTts({
                              ...tts,
                              textOverListItems: e.target.value,
                            })
                          }
                        />
                      </FormField>
                      <FormField
                        label={t(
                          "editor.ttsTextOverNumbers",
                          "Prices or long numbers, from",
                        )}
                        description={t(
                          "editor.ttsTextOverNumbersHint",
                          "Money values, or numbers of 4+ digits (2-50).",
                        )}
                      >
                        <NumberInput
                          range={TTS_SPEAKABLE_RANGES.textOverNumbers}
                          optional
                          value={tts.textOverNumbers}
                          onChange={(e) =>
                            setTts({ ...tts, textOverNumbers: e.target.value })
                          }
                        />
                      </FormField>
                    </div>
                  )}
                </div>
                {/* The model is told its reply will be spoken, and may choose text. */}
                <div className="flex flex-col gap-3">
                  <SwitchField
                    checked={tts.spokenNotice}
                    onCheckedChange={(v) => setTts({ ...tts, spokenNotice: v })}
                    label={t(
                      "editor.ttsSpokenNotice",
                      "Tell the agent when its reply will be a voice note",
                    )}
                    help={t(
                      "editor.ttsSpokenNoticeHelp",
                      "On a turn that will be answered in audio, the agent reads a notice saying so, and writes for the ear: short, no lists, the essential first.",
                    )}
                  />
                  {tts.spokenNotice && (
                    <FormField
                      label={t("editor.ttsSpokenNoticeText", "Notice")}
                      error={refusals.ttsSpokenNoticeText}
                      description={t(
                        "editor.ttsSpokenNoticeTextHint",
                        "Leave empty to use the default shown here.",
                      )}
                    >
                      <Textarea
                        rows={3}
                        maxLength={VOICE_CHOICE_TEXT_MAX}
                        value={tts.spokenNoticeText}
                        placeholder={SPOKEN_NOTICE_DEFAULT}
                        onChange={(e) =>
                          setTts({ ...tts, spokenNoticeText: e.target.value })
                        }
                      />
                      <FieldSize
                        max={VOICE_CHOICE_TEXT_MAX}
                        text={tts.spokenNoticeText}
                        fallback={SPOKEN_NOTICE_DEFAULT}
                        sentWith="spokenNotice"
                      />
                    </FormField>
                  )}
                  <SwitchField
                    checked={tts.textChoice}
                    onCheckedChange={(v) => setTts({ ...tts, textChoice: v })}
                    label={t(
                      "editor.ttsTextChoice",
                      "Let the agent send a reply as text",
                    )}
                    help={t(
                      "editor.ttsTextChoiceHelp",
                      "Offers the agent a tool to send one reply as a text message instead of a voice note, when the customer needs to read it: prices, steps, a code to copy.",
                    )}
                  />
                  {tts.textChoice && (
                    <CallFloorContext.Provider value={callFloor}>
                      <ToolTokens tool={{ system: REPLY_AS_TEXT_TOOL }} />
                    </CallFloorContext.Provider>
                  )}
                  {tts.textChoice && (
                    <FormField
                      label={t("editor.ttsTextChoiceNote", "When to use it")}
                      error={refusals.ttsTextChoiceNote}
                      description={t(
                        "editor.ttsTextChoiceNoteHint",
                        "Optional. Added to the tool's description, like the notes on the other tools.",
                      )}
                    >
                      <Textarea
                        rows={2}
                        maxLength={VOICE_CHOICE_TEXT_MAX}
                        value={tts.textChoiceNote}
                        onChange={(e) =>
                          setTts({ ...tts, textChoiceNote: e.target.value })
                        }
                      />
                      <FieldSize
                        max={VOICE_CHOICE_TEXT_MAX}
                        text={tts.textChoiceNote}
                        sentWith="toolDescription"
                      />
                    </FormField>
                  )}
                </div>
              </>
            )}
          </Section>

          <Section
            id="split"
            hidden={watcher}
            icon={Scissors}
            title={t("editor.split", "Reply in multiple messages")}
            description={t(
              "editor.splitHint",
              "Break long replies into smaller messages, with a typing pause between them (feels more human).",
            )}
          >
            <SwitchField
              checked={split.enabled}
              onCheckedChange={(v) => setSplit({ ...split, enabled: v })}
              label={t(
                "editor.splitEnabled",
                "Split replies into several messages with a typing delay",
              )}
            />
            {split.enabled && (
              <div className="grid gap-4 sm:grid-cols-3">
                <FormField
                  label={t("editor.splitMaxChars", "Max chars / message")}
                  description={t(
                    "editor.splitMaxCharsHint",
                    "Longer paragraphs are split further.",
                  )}
                >
                  <NumberInput
                    range={SPLIT_RANGES.maxChars}
                    value={split.maxChars}
                    onChange={(e) =>
                      setSplit({ ...split, maxChars: e.target.value })
                    }
                  />
                </FormField>
                <FormField
                  label={t("editor.splitWpm", "Typing speed (wpm)")}
                  description={t(
                    "editor.splitWpmHint",
                    "Higher = shorter pauses.",
                  )}
                >
                  <NumberInput
                    range={SPLIT_RANGES.typingWpm}
                    value={split.typingWpm}
                    onChange={(e) =>
                      setSplit({ ...split, typingWpm: e.target.value })
                    }
                  />
                </FormField>
                <FormField
                  label={t("editor.splitMaxDelay", "Max pause (ms)")}
                  description={t(
                    "editor.splitMaxDelayHint",
                    "Cap on the typing pause per message.",
                  )}
                >
                  <NumberInput
                    range={SPLIT_RANGES.maxDelayMs}
                    value={split.maxDelayMs}
                    onChange={(e) =>
                      setSplit({ ...split, maxDelayMs: e.target.value })
                    }
                  />
                </FormField>
              </div>
            )}
          </Section>

          <Section
            id="readReceipt"
            hidden={watcher}
            icon={CheckCheck}
            title={t("editor.readReceipt", "Read receipts")}
            description={t(
              "editor.readReceiptHint",
              "Sets when the customer sees the blue ticks on the messages they sent on WhatsApp.",
            )}
          >
            <FormField
              label={t("editor.readReceiptMode", "Mark messages as read")}
              description={
                {
                  on_read: t(
                    "editor.readReceiptOnReadHint",
                    "The ticks turn blue before the reply, even when the agent ends up not answering.",
                  ),
                  on_typing: t(
                    "editor.readReceiptOnTypingHint",
                    'The ticks turn blue right before "typing" shows or, without it, right before the first message. If the agent does not answer, the messages stay unread.',
                  ),
                  never: t(
                    "editor.readReceiptNeverHint",
                    'The agent marks nothing as read. Your team\'s replies in Chatwoot are not affected. On the official WhatsApp API, "typing" also marks messages as read, so it is not shown with this option.',
                  ),
                }[readReceipt.mode]
              }
            >
              <Select
                value={readReceipt.mode}
                onChange={(e) =>
                  setReadReceipt({ mode: e.target.value as ReadReceiptMode })
                }
              >
                <option value="on_read">
                  {t(
                    "editor.readReceiptOnRead",
                    "When the agent reads the message (default)",
                  )}
                </option>
                <option value="on_typing">
                  {t(
                    "editor.readReceiptOnTyping",
                    "When the agent starts typing",
                  )}
                </option>
                <option value="never">
                  {t("editor.readReceiptNever", "Never")}
                </option>
              </Select>
            </FormField>
          </Section>

          <Section
            id="signature"
            hidden={watcher}
            icon={PenLine}
            title={t("editor.signature", "Signature")}
            description={t(
              "editor.signatureHint",
              "A line you write once, added to the agent's messages. Asked for in the prompt instead, it comes out differently every time and never on a handoff.",
            )}
            help={t(
              "editor.signatureHelp",
              "The signature goes on the agent's reply and on a handoff's farewell, never on a private note or an audio reply. A long reply arrives as more than one message: above it the signature is a badge, and a badge belongs on every one; below it is a farewell, and a farewell is said once.\n\nWrite Markdown and Chatwoot converts it per channel on the way out: **bold** reaches WhatsApp as *bold* and e-mail as bold text. A link keeps its label on e-mail and loses it on WhatsApp, where only the address goes, so write the address bare if the agent answers there.\n\nOnce this is set, the prompt should say nothing about signing. A prompt that still asks for a closing produces a second, slightly different one that no check can catch.",
            )}
          >
            <SwitchField
              checked={signature.enabled}
              // Through the pair, not a second copy of the rule here: what the toggle does to the
              // text is a decision (seed an empty box, never touch a kept one) and it belongs where
              // a test can reach it.
              onCheckedChange={(v) => {
                const next = signatureOnToggle(
                  signature,
                  v,
                  signatureSeed.current,
                );
                signatureSeed.current = next.seed;
                setSignature(next.form);
              }}
              label={t(
                "editor.signatureEnabled",
                "Add a signature to the agent's messages",
              )}
            />
            {signature.enabled && (
              <>
                <FormField
                  label={t("editor.signatureText", "Signature")}
                  description={t(
                    "editor.signatureTextHint",
                    "Takes the same {{variables}} as the system prompt, and Markdown for **bold** and _italic_, which Chatwoot converts per channel.",
                  )}
                >
                  <HighlightedPromptEditor
                    ref={signatureRef}
                    rows={3}
                    maxLength={SIGNATURE_MAX}
                    onSelect={readSignatureSelection}
                    value={signature.text}
                    onChange={(v) =>
                      setSignature({
                        ...signature,
                        text: clipText(v, SIGNATURE_MAX),
                      })
                    }
                    aria-label={t("editor.signatureText", "Signature")}
                    conditionTags={signatureConditions.tags}
                    aria-describedby={
                      signatureConditions.issue
                        ? signatureConditionIssueId
                        : undefined
                    }
                  />
                  {signatureConditions.issue && (
                    <ConditionIssueLine
                      id={signatureConditionIssueId}
                      issue={signatureConditions.issue}
                    />
                  )}
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    <span className="text-text-muted text-xs">
                      {t("editor.signatureVarsHint", "Insert a variable:")}
                      {/* INLINE, not a tooltip on the disabled button. A native `title` is unreachable
                      by keyboard (a disabled button takes no focus) and by touch, so the one state
                      that needs explaining would explain itself only to a mouse. This is outcome 2
                      in docs/ui.md: the app can tell the limit now applies, so it says so, at that
                      moment, and goes away again on its own. */}
                      {signatureVarsBlocked && (
                        <span className="text-warning ml-1">
                          {t(
                            "editor.signatureVarNoRoom",
                            "Not enough room left before the limit.",
                          )}
                        </span>
                      )}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {PROMPT_CONTEXT_VARS.map((v) => {
                        const fits = `{{${v}}}`.length <= signatureRoom;
                        return (
                          <button
                            key={v}
                            type="button"
                            disabled={!fits}
                            onClick={() => insertSignatureVar(v)}
                            className="border-border bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:hover:bg-bg-tertiary disabled:hover:text-text-secondary rounded border px-1.5 py-0.5 font-mono text-xs disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {`{{${v}}}`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </FormField>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    label={t("editor.signaturePosition", "Position")}
                    description={t(
                      "editor.signaturePositionHint",
                      "Where it goes in the message.",
                    )}
                  >
                    <Select
                      value={signature.position}
                      onChange={(e) =>
                        setSignature({
                          ...signature,
                          position: e.target.value as "top" | "bottom",
                        })
                      }
                    >
                      <option value="top">
                        {t("editor.signatureTop", "Above the message")}
                      </option>
                      <option value="bottom">
                        {t("editor.signatureBottom", "Below the message")}
                      </option>
                    </Select>
                  </FormField>
                  <FormField
                    label={t("editor.signatureFrequency", "Which messages")}
                    description={t(
                      "editor.signatureFrequencyHint",
                      "A reply can arrive as more than one message. This says whether the signature repeats on each of them.",
                    )}
                  >
                    <Select
                      value={signature.frequency}
                      onChange={(e) =>
                        setSignature({
                          ...signature,
                          frequency: e.target.value as "all" | "once",
                        })
                      }
                    >
                      <option value="all">
                        {t("editor.signatureFreqAll", "On every message")}
                      </option>
                      {/* THE LABEL FOLLOWS THE POSITION, because "one of them" is not an answer on
                      its own: with the signature above the message it is the FIRST, below it the
                      LAST, and an operator reading "only once" has to guess which. Changing the
                      position rewrites this label and leaves the SELECTION alone — the two fields
                      are independent, and a badge only on the opening balloon is a real choice. */}
                      <option value="once">
                        {signature.position === "top"
                          ? t(
                              "editor.signatureFreqFirst",
                              "Only on the first message",
                            )
                          : t(
                              "editor.signatureFreqLast",
                              "Only on the last message",
                            )}
                      </option>
                    </Select>
                  </FormField>
                  <FormField
                    label={t("editor.signatureSeparator", "Separator")}
                    description={t(
                      "editor.signatureSeparatorHint",
                      "What sits between the message and the signature.",
                    )}
                  >
                    <Select
                      value={signature.separator}
                      onChange={(e) =>
                        setSignature({
                          ...signature,
                          separator: e.target.value as "blank" | "--",
                        })
                      }
                    >
                      <option value="blank">
                        {t("editor.signatureSepBlank", "A blank line")}
                      </option>
                      <option value="--">
                        {t("editor.signatureSepDashes", "A blank line and --")}
                      </option>
                    </Select>
                  </FormField>
                </div>
                <FormField
                  label={t("editor.signaturePreview", "Preview")}
                  // NOTE: The second sentence only when there is a second balloon, naming the setting that put
                  // it there: two stacked boxes under "an example reply" otherwise read as a duplicated preview.
                  // The split section's label is interpolated, so renaming it keeps this sentence accurate.
                  description={[
                    t(
                      "editor.signaturePreviewHint",
                      "An example reply, as the customer receives it. Your agent and company names are the real ones; the contact details are examples.",
                    ),
                    ...(split.enabled
                      ? [
                          t(
                            "editor.signaturePreviewSplitHint",
                            "The reply arrives as more than one message because “{{section}}” is on.",
                            {
                              section: t(
                                "editor.split",
                                "Reply in multiple messages",
                              ),
                            },
                          ),
                        ]
                      : []),
                  ].join(" ")}
                >
                  {/* ONE bubble with the separator drawn inside it, not a single Markdown string.
                  Rendering the whole thing at once made `blank` and `--` look almost alike: a blank
                  line between two paragraphs came out as Markdown's own paragraph gap, which is
                  smaller than a line and reads as ordinary spacing rather than as the choice the
                  operator just made. Splitting at the separator is also what the bytes are. */}
                  <div className="flex flex-col gap-2">
                    {signaturePreviewParts(
                      signature,
                      t,
                      signatureVars,
                      signaturePreviewOpts,
                      split.enabled,
                    ).map((parts, msgIndex, msgs) => (
                      <div
                        key={parts.join("\u0000")}
                        className="flex flex-col gap-1"
                      >
                        {/* Numbered only when there is more than one, since "message 1 of 1" is noise. Under
                            `once` the number also answers WHICH balloon carries the signature. */}
                        {msgs.length > 1 && (
                          <span className="text-text-muted text-xs">
                            {t(
                              "editor.signaturePreviewMessageN",
                              "Message {{n}} of {{total}}",
                              { n: msgIndex + 1, total: msgs.length },
                            )}
                          </span>
                        )}
                        <div className="border-border bg-bg-tertiary rounded-lg border px-3 py-2">
                          {parts.map((part, i) => (
                            <div key={part}>
                              {i > 0 &&
                                (signature.separator === "--" ? (
                                  <div className="text-text-secondary py-1 font-mono text-sm">
                                    {/* Not translatable: these are the bytes the separator puts on
                                    the wire, the same two `DELIMITERS` writes. */}
                                    {"--"}
                                  </div>
                                ) : (
                                  <div className="h-5" aria-hidden="true" />
                                ))}
                              <Markdown>{part}</Markdown>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </FormField>
              </>
            )}
          </Section>

          <Section
            id="attributeContext"
            icon={ListChecks}
            title={t("editor.attributeContext", "Data in context")}
            help={t(
              "editor.attributeContextHelp",
              'This selection defines which current Chatwoot attribute values the agent receives whenever it replies.\n\nChoose only the data needed for the conversation. The agent uses these values to track what has been collected and what is still missing.\n\nWithout the "Set attribute" tool, the agent can read these values but cannot change them.',
            )}
          >
            <AttributeContextPickers
              agentId={agentId}
              attributeContext={attributeContext}
              setAttributeContext={setAttributeContext}
            />
            <ContactFieldsPicker
              contactFields={contactFields}
              setContactFields={setContactFields}
            />
          </Section>

          <Section
            id="otherInboxes"
            hidden={watcher}
            icon={Inbox}
            title={t(
              "editor.otherInboxes.title",
              "Other inboxes of the contact",
            )}
            help={t(
              "editor.otherInboxes.help",
              "When the team merges two Chatwoot contacts, the same person can have conversations in more than one inbox. With this on, every reply also carries that person's conversations in the inboxes picked here: whole when short, as a summary when long.\n\nThe summary is written in the background with the memory summary's model and is billed like it. While it is not ready, the agent only sees that the conversation exists.\n\nPick only inboxes this agent may see. Private notes are never read.",
            )}
          >
            <OtherInboxesFields
              value={otherInboxes}
              onChange={setOtherInboxes}
            />
          </Section>

          <Section
            id="contactAuth"
            icon={ShieldCheck}
            title={t("editor.contactAuth", "Who this agent serves")}
            help={
              watcher
                ? t(
                    "editor.contactAuthWatcherHelp",
                    "Decides which conversations this agent observes, so a conversation it refuses costs no analysis. Nothing is sent to the customer and no note is written.\n\nThe conditions, and the external endpoint when it is on, are checked before an observation is scheduled: on every new message and when a conversation is resolved.",
                  )
                : t(
                    "editor.contactAuthHelp",
                    "Decides, before the agent answers, whether this conversation is one it serves. Every message is checked again, and the check does not run in the Playground.\n\nConditions decide here, from what Chatwoot already holds (the conversation type, a label, a list, an attribute), before the other checks, so a conversation the agent does not serve gets no away message or redirect first.\n\nAn external endpoint decides from your own system, by the phone number, email and identifier Chatwoot holds for the contact, after the other checks: alone, or about what the conditions let through.",
                  )
            }
          >
            <SwitchField
              checked={contactAuth.enabled}
              onCheckedChange={(v) =>
                setContactAuth({ ...contactAuth, enabled: v })
              }
              label={
                watcher
                  ? t(
                      "editor.contactAuthWatcherEnabled",
                      "Only observe the conversations a rule lets through",
                    )
                  : t(
                      "editor.contactAuthEnabled",
                      "Only answer authorized contacts",
                    )
              }
            />
            {!contactAuth.enabled && (
              <p className="text-text-muted text-xs">
                {watcher
                  ? t(
                      "editor.contactAuthOffWatcher",
                      "Off: this agent observes every conversation on its inboxes.",
                    )
                  : t(
                      "editor.contactAuthOff",
                      "Off: this agent answers every contact on its inboxes.",
                    )}
              </p>
            )}
            {contactAuth.enabled && (
              <>
                <FormField
                  group
                  label={
                    watcher
                      ? t(
                          "editor.contactAuthRuleEffectWatcher",
                          "This agent observes",
                        )
                      : t("editor.contactAuthRuleEffect", "This agent serves")
                  }
                >
                  <ChoiceCards
                    value={
                      contactAuth.ruleEffect === "exclude" ? "exclude" : "serve"
                    }
                    onChange={(v) =>
                      setContactAuth({ ...contactAuth, ruleEffect: v })
                    }
                    aria-label={
                      watcher
                        ? t(
                            "editor.contactAuthRuleEffectWatcher",
                            "This agent observes",
                          )
                        : t("editor.contactAuthRuleEffect", "This agent serves")
                    }
                    className="sm:grid-cols-2"
                    options={[
                      {
                        value: "serve",
                        icon: UserCheck,
                        title: t(
                          "editor.contactAuthRuleEffectServeTitle",
                          "Only who meets the conditions",
                        ),
                        hint: t(
                          "editor.contactAuthRuleEffectServeHint",
                          "Everyone else is refused.",
                        ),
                      },
                      {
                        value: "exclude",
                        icon: UserMinus,
                        title: t(
                          "editor.contactAuthRuleEffectExcludeTitle",
                          "Everyone, except who meets the conditions",
                        ),
                        hint: t(
                          "editor.contactAuthRuleEffectExcludeHint",
                          "To leave a few contacts out, like the team's own numbers.",
                        ),
                      },
                    ]}
                  />
                </FormField>
                <FormField
                  group
                  label={t("editor.contactAuthConditions", "Conditions")}
                  help={t(
                    "editor.contactAuthConditionsHelp",
                    "Decided here, from what Chatwoot already holds for the contact and the conversation (the conversation type, a label, a list of phones or identifiers, an attribute), with no service to host and no cost.\n\nThey can name who the agent serves, or who it stays out of (for example the team's own numbers). Checked on every message, so an edit takes effect on the next one.",
                  )}
                >
                  <ContactAuthConditionList
                    form={contactAuth}
                    onChange={(next) =>
                      setContactAuth({ ...contactAuth, ...next })
                    }
                    showErrors={contactAuthRuleBad}
                  />
                </FormField>
                {watcher && contactAuthUsesRule && (
                  <p className="text-text-muted text-xs">
                    {t(
                      "editor.contactAuthWatcherRule",
                      "On a monitoring agent, the rule decides which conversations it observes. A conversation the rule refuses is not observed, and nothing is sent or noted.",
                    )}
                  </p>
                )}
                {contactAuthEmpty && (
                  <p className="text-error text-xs">
                    {t(
                      "editor.contactAuthEmpty",
                      "Add at least one condition or turn on the external endpoint, or turn the gate off.",
                    )}
                  </p>
                )}
                <SwitchField
                  checked={contactAuth.endpointEnabled}
                  onCheckedChange={(v) =>
                    setContactAuth({
                      ...contactAuth,
                      endpointEnabled: v,
                    })
                  }
                  label={t(
                    "editor.contactAuthEndpoint",
                    "Ask an external endpoint",
                  )}
                  help={
                    contactAuthUsesRule
                      ? t(
                          "editor.contactAuthEndpointAfterHelp",
                          "Asked after the conditions, only about what they let through: what they refuse is refused without calling it. The endpoint has the final word, from your own system (a CRM, a customer list), by the phone, email and identifier Chatwoot holds for the contact.",
                        )
                      : t(
                          "editor.contactAuthEndpointAloneHelp",
                          "With no conditions, the endpoint decides alone, from your own system (a CRM, a customer list), by the phone, email and identifier Chatwoot holds for the contact. It is asked after the other checks, and a failure refuses.",
                        )
                  }
                />
                {watcher && contactAuthAsksEndpoint && (
                  <p className="text-text-muted text-xs">
                    {t(
                      "editor.contactAuthWatcherEndpoint",
                      "On a monitoring agent, the endpoint's answer only decides which conversations this agent observes. It is asked once before each observation is scheduled, and a denial or a failure leaves the conversation unobserved, with nothing sent or noted.",
                    )}
                  </p>
                )}
                {contactAuthAsksEndpoint && (
                  <>
                    <FormField
                      label={t("editor.contactAuthUrl", "Authorization URL")}
                      description={t(
                        "editor.contactAuthUrlHint",
                        'Receives a POST with the identity in a JSON body (contact, conversation, message) and answers { "authorized": true | false }.',
                      )}
                      error={
                        contactAuthUrlInvalid
                          ? t(
                              "editor.contactAuthUrlInvalid",
                              "Required: a valid http(s) URL, with any credential in the vault rather than in the URL.",
                            )
                          : null
                      }
                    >
                      <Input
                        value={contactAuth.url}
                        onChange={(e) =>
                          setContactAuth({
                            ...contactAuth,
                            url: e.target.value,
                          })
                        }
                        placeholder="https://api.example.com/contacts/authorize"
                      />
                    </FormField>
                    <FormField
                      label={t("editor.contactAuthCredential", "Credential")}
                      error={refusals.contactAuthCredential}
                      group
                      description={t(
                        "editor.contactAuthCredentialHint",
                        "Optional. Sent the way the credential's type declares (Bearer, header or query parameter).",
                      )}
                    >
                      <CredentialPicker
                        value={contactAuth.credentialRef}
                        onChange={(v) =>
                          setContactAuth({ ...contactAuth, credentialRef: v })
                        }
                        compatibleTypes={[
                          "bearer_token",
                          "header",
                          "query",
                          "basic_auth",
                          "oauth_client_credentials",
                        ]}
                        defaultCreateType="bearer_token"
                        ariaLabel={t(
                          "editor.contactAuthCredential",
                          "Credential",
                        )}
                      />
                    </FormField>
                    <FormField
                      label={t("editor.contactAuthTimeout", "Timeout (ms)")}
                      description={
                        watcher
                          ? t(
                              "editor.contactAuthWatcherTimeoutHint",
                              "1,000-10,000. Past it the check counts as failed and the conversation is not observed.",
                            )
                          : t(
                              "editor.contactAuthTimeoutHint",
                              "1,000-10,000. Past it the check counts as failed and the agent stays silent.",
                            )
                      }
                    >
                      <NumberInput
                        range={CONTACT_AUTH_RANGES.timeoutMs}
                        value={contactAuth.timeoutMs}
                        onChange={(e) =>
                          setContactAuth({
                            ...contactAuth,
                            timeoutMs: e.target.value,
                          })
                        }
                      />
                    </FormField>
                    <div className="flex flex-col gap-1.5">
                      <SwitchField
                        checked={contactAuth.includeMessageText}
                        onCheckedChange={(v) =>
                          setContactAuth({
                            ...contactAuth,
                            includeMessageText: v,
                          })
                        }
                        label={t(
                          "editor.contactAuthIncludeText",
                          "Send the customer's message text",
                        )}
                        help={t(
                          "editor.contactAuthIncludeTextHelp",
                          "This option sends the customer's message with the Contact authorization check.\n\nThis lets the check accept a code sent in that message.\n\nThe text remains separate from the contact's identity and never appears in Logs.",
                        )}
                      />
                    </div>
                    <FormField
                      label={t(
                        "editor.contactAuthMode",
                        "How often the endpoint is asked",
                      )}
                      help={t(
                        "editor.contactAuthModeHelp",
                        'Sets how often the external system checks whether the contact is authorized.\n\n"Every message" is the default and applies a revocation on the contact\'s next message.\n\n"Reuse" keeps checking until the first approval, then stores it for the selected period. During that time, a revocation in the external system has no effect.',
                      )}
                    >
                      <Select
                        value={contactAuth.mode}
                        onChange={(e) =>
                          setContactAuth({
                            ...contactAuth,
                            mode: e.target.value,
                          })
                        }
                      >
                        <option value="perMessage">
                          {t(
                            "editor.contactAuthModePerMessage",
                            "On every message (recommended)",
                          )}
                        </option>
                        <option value="once">
                          {t(
                            "editor.contactAuthModeOnce",
                            "Once per contact, then reuse the answer",
                          )}
                        </option>
                      </Select>
                    </FormField>
                    {contactAuth.mode === "once" && (
                      <FormField
                        label={t(
                          "editor.contactAuthGrantTtl",
                          "Reuse the answer for (s)",
                        )}
                        help={t(
                          "editor.contactAuthGrantTtlHelp",
                          "Sets how long an approval may be reused, from 60 to 2,592,000 seconds, or 30 days.\n\nDenials are never stored. An approval stops applying when the contact's phone number, email, or identifier changes.\n\nChanging the period, address, or credential does not delete stored approvals. To stop reusing them, choose to check every message.",
                        )}
                      >
                        <NumberInput
                          range={CONTACT_AUTH_RANGES.grantTtlSeconds}
                          optional
                          value={contactAuth.grantTtlSeconds}
                          onChange={(e) =>
                            setContactAuth({
                              ...contactAuth,
                              grantTtlSeconds: e.target.value,
                            })
                          }
                        />
                      </FormField>
                    )}
                  </>
                )}
                {!watcher && (
                  <>
                    <FormField
                      label={t(
                        "editor.contactAuthNoticeCooldown",
                        "Notice cooldown (s)",
                      )}
                      description={t(
                        "editor.contactAuthNoticeCooldownHint",
                        "This only spaces the deny message and the private note for the same conversation; it never spaces the check itself. 0-3,600; 0 notifies on every refused message.",
                      )}
                    >
                      <NumberInput
                        range={CONTACT_AUTH_RANGES.noticeCooldownSeconds}
                        optional
                        value={contactAuth.noticeCooldownSeconds}
                        onChange={(e) =>
                          setContactAuth({
                            ...contactAuth,
                            noticeCooldownSeconds: e.target.value,
                          })
                        }
                      />
                    </FormField>
                    <FormField
                      label={t(
                        "editor.contactAuthDenyMessage",
                        "Message to a denied contact",
                      )}
                      error={refusals.contactAuthDenyMessage}
                      description={t(
                        "editor.contactAuthDenyMessageHint",
                        "Sent when the check denies the contact, at most once per notice cooldown. Leave empty to send nothing.",
                      )}
                    >
                      <Textarea
                        value={contactAuth.denyMessage}
                        onChange={(e) =>
                          setContactAuth({
                            ...contactAuth,
                            denyMessage: e.target.value,
                          })
                        }
                        rows={2}
                        maxLength={TEMPLATE_MESSAGE_MAX}
                        placeholder={t(
                          "editor.contactAuthDenyMessagePlaceholder",
                          "This channel serves registered customers only.",
                        )}
                      />
                    </FormField>
                    <SwitchField
                      checked={contactAuth.handoffEnabled}
                      onCheckedChange={(v) =>
                        setContactAuth({ ...contactAuth, handoffEnabled: v })
                      }
                      label={t(
                        "editor.contactAuthHandoff",
                        "Open refused conversations for humans",
                      )}
                    />
                    {contactAuth.handoffEnabled && (
                      <ContactAuthTeamSelect
                        agentId={agentId}
                        value={contactAuth.handoffTeamId}
                        instanceId={contactAuth.handoffTeamInstanceId}
                        onChange={(v, instanceId) =>
                          setContactAuth({
                            ...contactAuth,
                            handoffTeamId: v,
                            // Cleared with the team: a recorded account with no team pins nothing, and
                            // a stale one would outlive the choice it belonged to.
                            handoffTeamInstanceId: v ? instanceId : "",
                          })
                        }
                      />
                    )}
                    <SwitchField
                      checked={contactAuth.operatorNoteEnabled}
                      onCheckedChange={(v) =>
                        setContactAuth({
                          ...contactAuth,
                          operatorNoteEnabled: v,
                        })
                      }
                      label={t(
                        "editor.contactAuthOperatorNote",
                        "Write a private note when a contact is refused",
                      )}
                      help={t(
                        "editor.contactAuthOperatorNoteHelp",
                        "Turn it off when most conversations are refused on purpose, so each one does not get a note. A check that fails, or a contact with nothing to check, always gets a note, since those need fixing.",
                      )}
                    />
                    {contactAuthQuietRefusal && (
                      <p className="text-text-muted text-xs">
                        {t(
                          "editor.contactAuthQuietRefusal",
                          "Quiet refusal: conversations this agent does not serve go to the human queue with no message to the customer and no note. This is the setup for an agent that should act on only part of an inbox.",
                        )}
                      </p>
                    )}
                  </>
                )}
              </>
            )}
          </Section>

          <Section
            id="takeover"
            hidden={watcher}
            icon={UserRoundCheck}
            title={t("editor.takeover", "When a person answers")}
            help={t(
              "editor.takeoverHelp",
              "A colleague replying to the customer in a conversation the agent is handling, from the Chatwoot composer or from the phone paired to this WhatsApp number, moves the conversation to the human queue and the agent stops answering it. Chatwoot does not do this on its own: without this, the conversation stays with the agent and it answers over the person on the next customer message. To hand a conversation back, use the Return to AI action on the Conversations page.",
            )}
          >
            <SwitchField
              checked={takeover.onHumanReply}
              onCheckedChange={(v) => setTakeover({ onHumanReply: v })}
              label={t(
                "editor.takeoverOnHumanReply",
                "Stop answering when a person replies to the customer",
              )}
            />
          </Section>

          <Section
            id="conversationNotes"
            hidden={watcher}
            icon={StickyNote}
            title={t("editor.conversationNotes", "Notes in the conversation")}
            help={t(
              "editor.conversationNotesHelp",
              "Notes and messages the agent leaves in the Chatwoot conversation for your team. The customer never sees them, and the agent does not read them back on later turns.",
            )}
          >
            <NoteFormatField
              label={t(
                "editor.conversationNotesToolsUsed",
                "Tools used in each turn",
              )}
              help={t(
                "editor.conversationNotesToolsUsedHelp",
                "One message per turn that used a tool, with the tool names only. What each tool was given and returned stays out, since it can carry the customer's data; the Logs page shows it.",
              )}
              value={conversationNotes.toolsUsed}
              onChange={(v) =>
                setConversationNotes({ ...conversationNotes, toolsUsed: v })
              }
            />
            <NoteFormatField
              label={t(
                "editor.conversationNotesErrors",
                "Errors in the middle of a turn",
              )}
              help={t(
                "editor.conversationNotesErrorsHelp",
                "When a tool fails, only the fallback model answers or a guardrail holds the reply, and the turn still ends, one message per turn says what failed, a short reason and whether the turn recovered, with a link to the turn on the Logs page. The same failure is not repeated.",
              )}
              value={conversationNotes.errors}
              onChange={(v) =>
                setConversationNotes({ ...conversationNotes, errors: v })
              }
            />
          </Section>

          <Section
            id="limits"
            icon={Gauge}
            title={t("editor.limits", "Execution limits")}
            description={t(
              "editor.limitsHint",
              "Cap how much work the agent does in a turn, and how often it answers one conversation.",
            )}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                label={t("editor.limitsMaxToolCalls", "Max tool calls / turn")}
                description={t(
                  "editor.limitsMaxToolCallsHint",
                  "After this many tool uses the agent is forced to reply with what it has (no error). 1-50.",
                )}
              >
                <NumberInput
                  range={LIMITS_RANGES.maxToolCalls}
                  value={limits.maxToolCalls}
                  onChange={(e) =>
                    setLimits({ ...limits, maxToolCalls: e.target.value })
                  }
                />
              </FormField>
              {/* The part of every call this ceiling does not govern, next to the number it sizes. */}
              <div>
                <FormField
                  label={t(
                    "editor.limitsMaxHistoryTokens",
                    "History ceiling (tokens)",
                  )}
                  description={t(
                    "editor.limitsMaxHistoryTokensHint",
                    "Empty means no ceiling. Between 2,000 and 1,000,000.",
                  )}
                  // NOTE: Not the same for a watcher: an observation rebuilds the conversation from Chatwoot
                  // each tick, so the ceiling never trims one, but `runCompaction` hands this same ceiling to
                  // the summariser, bounding the transcript the watcher's memory reads. The help says which applies.
                  help={
                    watcher
                      ? t(
                          "editor.limitsMaxHistoryTokensHelpObserving",
                          "An observation does not carry this contact's history: each tick rebuilds the conversation from the channel, so this ceiling never trims one.\n\nWhat it does bound is this agent's memory: when an attendance closes, the transcript handed to the summariser is cut to fit.\n\nThe count is in tokens, about 4 characters of text each, and an estimate: it runs low on tool-heavy threads and leaves out the instructions and the tool definitions.",
                        )
                      : t(
                          "editor.limitsMaxHistoryTokensHelp",
                          "The agent sends this contact's whole history on every turn. The more a customer talks, the slower and costlier their answers get.\n\nThe ceiling cuts that off: once it is reached, the oldest attendances stop travelling. The conversation being answered never does.\n\nThe count is in tokens, about 4 characters of text each, and an estimate: it runs low on tool-heavy threads and leaves out the instructions and the tool definitions. Set it under the budget you actually have.",
                        )
                  }
                >
                  <NumberInput
                    range={LIMITS_RANGES.maxHistoryTokens}
                    optional
                    placeholder={t("editor.limitsNoCeiling", "No ceiling")}
                    value={limits.maxHistoryTokens}
                    onChange={(e) =>
                      setLimits({ ...limits, maxHistoryTokens: e.target.value })
                    }
                  />
                </FormField>
                <CallFloorLine floor={callFloor} draftPrompt={draftPrompt} />
              </div>
              {!watcher && (
                <FormField
                  label={t(
                    "editor.limitsMaxTurnsPerHour",
                    "Max replies / conversation / hour",
                  )}
                  description={t(
                    "editor.limitsMaxTurnsPerHourHint",
                    "Past this, the conversation goes to your team with a note. Empty means no limit. 1-1000.",
                  )}
                  help={t(
                    "editor.limitsMaxTurnsPerHourHelp",
                    "Counts the agent's replies in one conversation over the last hour, follow-ups included. A reply split into several messages counts once, and private notes do not count.\n\nWhen the other side is another bot or an automatic e-mail reply, the two answer each other without end, and every message is billed. A person rarely gets past a few dozen replies in an hour.\n\nPast the limit the agent stops, opens the conversation for your team and leaves a note saying why. Giving it back to the agent starts the count from zero.",
                  )}
                >
                  <NumberInput
                    range={LIMITS_RANGES.maxTurnsPerHour}
                    optional
                    placeholder={t("editor.limitsNoLimit", "No limit")}
                    value={limits.maxTurnsPerHour}
                    onChange={(e) =>
                      setLimits({ ...limits, maxTurnsPerHour: e.target.value })
                    }
                  />
                </FormField>
              )}
              {!watcher && (
                <FormField
                  label={t(
                    "editor.limitsMaxProactivePerDay",
                    "Max proactive / conversation / 24h",
                  )}
                  description={t(
                    "editor.limitsMaxProactivePerDayHint",
                    "Past this, follow-ups and integration events stop reaching that customer for the day. Empty means no limit. 1-1000.",
                  )}
                  help={t(
                    "editor.limitsMaxProactivePerDayHelp",
                    "Counts the messages the agent starts on its own in one conversation over the last 24 hours: follow-up steps, appointment reminders, integration events and templates. Replies to the customer and private notes do not count.\n\nAn integration that keeps firing events can otherwise message the same customer every few minutes, and each message is billed.\n\nPast the limit the message is not sent and the Logs say why. The conversation stays with the agent, which still answers when the customer writes.",
                  )}
                >
                  <NumberInput
                    range={LIMITS_RANGES.maxProactivePerDay}
                    optional
                    placeholder={t("editor.limitsNoLimit", "No limit")}
                    value={limits.maxProactivePerDay}
                    onChange={(e) =>
                      setLimits({
                        ...limits,
                        maxProactivePerDay: e.target.value,
                      })
                    }
                  />
                </FormField>
              )}
            </div>
            {/* Last on the tab's operational settings: almost no agent should turn it on. */}
            {!watcher && (
              <div className="mt-4 flex flex-col gap-1.5">
                <SwitchField
                  checked={limits.allowJsonReply}
                  onCheckedChange={(v) =>
                    setLimits({ ...limits, allowJsonReply: v })
                  }
                  label={t(
                    "editor.limitsAllowJsonReply",
                    "Allow replies with JSON",
                  )}
                  help={t(
                    "editor.limitsAllowJsonReplyHelp",
                    "A reply with JSON is almost always a mistake: the model wrote out a tool call instead of making it, and the customer would read the raw data. The Logs record every reply held back. Turn it on only if this agent really needs to send JSON to the customer.",
                  )}
                />
                <p className="text-text-muted text-xs">
                  {t(
                    "editor.limitsAllowJsonReplyHint",
                    "Off, the agent does not send the customer a reply with JSON. When it can, it tries again in plain text, and if that fails, nothing is sent.",
                  )}
                </p>
              </div>
            )}
          </Section>

          <Section
            id="memory"
            hidden={chatModelUnused}
            icon={Brain}
            title={t("editor.memory", "Memory")}
            help={t(
              "editor.memoryHelp",
              "Memory keeps this contact's conversations on this channel available to the agent for future replies.\n\nWhen an attendance ends, the agent replaces its messages with a summary of key details, agreements, and open issues. The current attendance stays complete.\n\nExact wording is lost, so turn this off if the agent must quote past conversations. Every closed attendance is summarized, including those handled by your team, but only after the customer receives a reply.",
            )}
          >
            <SwitchField
              checked={memory.compactionEnabled}
              onCheckedChange={(v) =>
                setMemory((prev) => ({ ...prev, compactionEnabled: v }))
              }
              label={t(
                "editor.memoryCompaction",
                "Summarize attendances that have ended",
              )}
            />
            {summaryModelInUse && (
              <div className="flex flex-col gap-3">
                <p className="flex items-center gap-1.5 text-sm font-medium">
                  {t("editor.memoryModel", "Summary model")}
                  <HelpPopover
                    content={t(
                      "editor.memoryModelHelp",
                      "Leave this on the agent's model unless you've compared alternatives.\n\nThe summary isn't read once: it becomes what the agent knows about that contact from then on, and is never rewritten.\n\nThis is the wrong place to cut costs: on one vendor's cheapest model, the customer's name was lost in one attendance in five.",
                    )}
                    label={t("editor.memoryModel", "Summary model")}
                  />
                </p>
                {otherInboxes.enabled && (
                  <p className="text-text-secondary text-xs">
                    {t(
                      "editor.memoryModelOtherInboxes",
                      "Also writes the summaries of this contact's conversations in other inboxes.",
                    )}
                  </p>
                )}
                <ModelOverrideFields
                  value={{
                    provider: memory.provider,
                    model: memory.model,
                    credentialRef: memory.credentialRef,
                    baseURL: memory.baseURL,
                  }}
                  onChange={(update) =>
                    setMemory((prev) => ({
                      ...prev,
                      ...update({
                        provider: prev.provider,
                        model: prev.model,
                        credentialRef: prev.credentialRef,
                        baseURL: prev.baseURL,
                      }),
                    }))
                  }
                  parent={agentModel}
                  credBaseUrl={memoryCredBaseUrl}
                  credentialError={refusals.memoryCredential ?? undefined}
                  sameAsLabel={t(
                    "editor.memorySameAsAgent",
                    "Same as the agent",
                  )}
                  credentialHint={t(
                    "editor.memoryCredentialHint",
                    "Required when summaries use another provider; without its own key, the attendance is not summarized.",
                  )}
                  baseURLHint={t(
                    "editor.memoryBaseURLHint",
                    "Required for OpenAI-compatible endpoints, unless the credential already carries one.",
                  )}
                />
              </div>
            )}
            <SwitchField
              checked={memory.historyDatesEnabled}
              onCheckedChange={(v) =>
                setMemory((prev) => ({ ...prev, historyDatesEnabled: v }))
              }
              label={t(
                "editor.memoryHistoryDates",
                "Show the agent when each message was sent",
              )}
              help={t(
                "editor.memoryHistoryDatesHelp",
                "Each message from the customer or your team reaches the agent with the date and time it was sent, in the agent's timezone.\n\nWithout it, a customer who comes back a week later is answered as if the whole conversation were happening now: an expired deadline is taken up again, an old answer is repeated.\n\nThe agent's own replies are not dated, and messages from before this setting existed stay undated.",
              )}
            />
          </Section>

          <Section
            id="modelFallback"
            hidden={chatModelUnused}
            icon={LifeBuoy}
            title={t("editor.modelFallback", "Fallback provider")}
            help={t(
              "editor.modelFallbackHelp",
              "Where a turn goes when the agent's own provider cannot take it: rate-limited, overloaded, or not answering. Only those. A key the provider rejected, a model id it does not know, or a request it refused are NOT failed over, because the second provider would answer them fine and you would never find out the first one is broken \u2014 you would just be billed by both. Leave it empty and nothing changes: a turn that fails today keeps failing the same way.",
            )}
          >
            <FormField
              label={t("editor.provider", "Provider")}
              description={t(
                "editor.modelFallbackProviderHint",
                "Pick a different vendor than the agent's whenever you can. The same vendor rate-limits your account as a whole, so a second model there is usually down for the same reason at the same moment.",
              )}
            >
              <Select
                value={modelFallback.provider}
                onChange={(e) =>
                  setModelFallback((prev) => ({
                    ...prev,
                    // NOTE: the timeout goes with the fallback, and survives a switch of provider.
                    ...(e.target.value ? {} : { timeoutSeconds: "" }),
                    ...overrideProviderChanged(
                      {
                        provider: prev.provider,
                        model: prev.model,
                        credentialRef: prev.credentialRef,
                        baseURL: prev.baseURL,
                      },
                      e.target.value,
                    ),
                  }))
                }
              >
                <option value="">
                  {t("editor.modelFallbackNone", "No fallback")}
                </option>
                {MODEL_PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {providerLabel(p, t)}
                  </option>
                ))}
              </Select>
            </FormField>
            {!!modelFallback.provider && (
              <div className="flex flex-col gap-3">
                <FormField
                  error={refusals.modelFallbackCredential}
                  label={t("editor.credential", "API key")}
                  description={t(
                    "editor.modelFallbackCredentialHint",
                    "Required when the fallback uses another provider; without its own key, it cannot handle the request.",
                  )}
                  group
                >
                  <CredentialPicker
                    value={modelFallback.credentialRef}
                    onChange={(v) =>
                      setModelFallback((prev) => ({
                        ...prev,
                        ...overridePicked(
                          {
                            provider: prev.provider,
                            model: prev.model,
                            credentialRef: prev.credentialRef,
                            baseURL: prev.baseURL,
                          },
                          "credentialRef",
                          v,
                          agentModelProvider,
                        ),
                      }))
                    }
                    required={fallbackNeedsOwnCredential}
                    compatibleTypes={credentialCompat.model(
                      fallbackEffectiveProvider,
                    )}
                    defaultCreateType={
                      credentialCompat.model(fallbackEffectiveProvider)[0]
                    }
                    ariaLabel={t("editor.credential", "API key")}
                  />
                </FormField>
                <FormField
                  label={t("editor.model", "Model")}
                  // The same predicate the save gate reads, so the red field and the disabled button
                  // cannot drift apart: a provider with no model stores cleanly, comes back as "No
                  // fallback", and builds nothing.
                  error={
                    fallbackModelMissing
                      ? t(
                          "editor.modelFallbackModelRequired",
                          "Pick a model, or the fallback is saved and never runs.",
                        )
                      : null
                  }
                  group
                >
                  <ModelPicker
                    value={modelFallback.model}
                    onChange={(v) =>
                      setModelFallback((prev) => ({
                        ...prev,
                        ...overridePicked(
                          {
                            provider: prev.provider,
                            model: prev.model,
                            credentialRef: prev.credentialRef,
                            baseURL: prev.baseURL,
                          },
                          "model",
                          v,
                          agentModelProvider,
                        ),
                      }))
                    }
                    provider={fallbackEffectiveProvider}
                    credentialRef={fallbackSource.credentialRef || undefined}
                    baseURL={fallbackSource.baseURL || undefined}
                  />
                </FormField>
                {(fallbackEffectiveProvider === "openai-compatible" ||
                  !!modelFallbackCredBaseUrl ||
                  !!modelFallback.baseURL.trim()) && (
                  <FormField
                    label={t("editor.baseURL", "Base URL")}
                    description={
                      modelFallbackCredBaseUrl
                        ? t(
                            "editor.baseURLFromCredential",
                            "Defined by the selected credential.",
                          )
                        : t(
                            "editor.modelFallbackBaseURLHint",
                            "Required for OpenAI-compatible endpoints, unless the credential already carries one.",
                          )
                    }
                    error={
                      fallbackBaseUrlUnsupported
                        ? t(
                            "editor.baseURLNotSentByProvider",
                            "This provider does not send a base URL: the request would go to its own endpoint instead. Pick a credential without one, or use an OpenAI-compatible provider.",
                          )
                        : fallbackBaseUrlInvalid && modelFallback.baseURL.trim()
                          ? t(
                              "common.invalidUrl",
                              "Must be a valid http(s) URL.",
                            )
                          : null
                    }
                  >
                    <Input
                      value={modelFallbackCredBaseUrl ?? modelFallback.baseURL}
                      onChange={(e) =>
                        setModelFallback((prev) => ({
                          ...prev,
                          baseURL: e.target.value,
                        }))
                      }
                      disabled={!!modelFallbackCredBaseUrl}
                      placeholder="https://..."
                    />
                  </FormField>
                )}
                <FallbackTimeoutField
                  value={modelFallback.timeoutSeconds}
                  onChange={(v) =>
                    setModelFallback((prev) => ({ ...prev, timeoutSeconds: v }))
                  }
                  defaultSeconds={MODEL_FALLBACK_TIMEOUT_DEFAULT_MS / 1000}
                  range={MODEL_FALLBACK_RANGES.timeoutSeconds}
                />
              </div>
            )}
          </Section>

          <Section
            id="observability"
            icon={ScrollText}
            title={t("editor.observability", "Logs")}
            help={t(
              "editor.observabilityHelp",
              'By default, Logs show only the shape of data sent to and returned by tools, such as { cpf: "string(11)" }, without customer values.\n\nTurning this on records the actual values, so you can identify which record the agent accessed. Those values are also included in exports.\n\nThe data remains for the full Logs retention period. Turn this on while investigating an issue, then turn it off.',
            )}
          >
            {debugModesOn && (
              <div className="border-warning bg-warning-soft text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                <AlertTriangle
                  className="text-warning mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {t(
                    "editor.observabilityDebugOn",
                    "Recording more than the default right now:",
                  )}{" "}
                  {debugModesOn.join(" · ")}
                </span>
              </div>
            )}
            <SwitchField
              checked={observability.logToolValues}
              onCheckedChange={(v) =>
                setObservability((o) => ({ ...o, logToolValues: v }))
              }
              label={t(
                "editor.observabilityLogToolValues",
                "Log the values sent to tools",
              )}
            />
            <SwitchField
              // Derived, not read off the form: `fullDetail` was computed when the config was read,
              // and the one thing it describes turns itself off. A switch frozen at that answer
              // stays checked past its own deadline and shows a hint naming a moment that has gone,
              // and re-arming then takes two clicks because the first only sets it to what it
              // already claims to be.
              checked={isFullDetailWindowOpen(
                observability.fullDetailUntil,
                judgedAt,
              )}
              onCheckedChange={(v) =>
                setObservability((o) => ({
                  ...o,
                  fullDetail: v,
                  // NOTE: The stored value IS the end of the window, so turning the switch on picks an
                  // instant, capped by the schema, and the window stops on its own: a forgotten switch
                  // costs at most one day of full-size rows. Chosen on the SERVER's clock, which enforces
                  // it, so a wrong browser clock cannot arm a window of another length or one already over.
                  fullDetailUntil: v
                    ? new Date(serverNow() + FULL_DETAIL_ARM_HOURS * 3_600_000)
                    : null,
                }))
              }
              label={t(
                "editor.observabilityFullDetail",
                "Store log detail in full (expires on its own)",
              )}
              help={t("editor.observabilityFullDetailHelp", {
                defaultValue:
                  "Log lines limit each stored string to 2,000 characters, which can hide the end of a long system prompt.\n\nTurn this on to keep them whole for {{hours}}h. The 2,000-character limit returns automatically.",
                hours: FULL_DETAIL_ARM_HOURS,
              })}
            />
            {/* State, not help: the sentence exists only while the window is open, which is exactly
                when the operator needs to know when it closes. What the switch DOES is behind the `?`
                on its label (docs/ui.md, Where help goes). */}
            <p className="text-text-secondary text-xs">
              {/* Which sentence depends on whether this deadline is the SAVED one: only the unsaved
                  one waits on a click. A saved window saying "Save to apply" would contradict the
                  warning above, which speaks for the server. */}
              {isFullDetailWindowOpen(observability.fullDetailUntil, judgedAt)
                ? formUntilMs === savedUntilMs
                  ? t("editor.observabilityFullDetailUntil", {
                      defaultValue: "On until {{when}}.",
                      when:
                        observability.fullDetailUntil?.toLocaleString(
                          i18n.language,
                        ) ?? "",
                    })
                  : t("editor.observabilityFullDetailUntilUnsaved", {
                      defaultValue: "On until {{when}} once you save.",
                      when:
                        observability.fullDetailUntil?.toLocaleString(
                          i18n.language,
                        ) ?? "",
                    })
                : null}
            </p>
            <SwitchField
              checked={observability.fullDetailRetentionDays !== null}
              onCheckedChange={(v) =>
                setObservability((o) => ({
                  ...o,
                  fullDetailRetentionDays: v
                    ? FULL_DETAIL_RETENTION_DEFAULT_DAYS
                    : null,
                }))
              }
              label={t(
                "editor.observabilityRetention",
                "Keep each turn's full detail",
              )}
              help={t(
                "editor.observabilityRetentionHelp",
                "Log lines cut each tool result and the system prompt at 2,000 characters. Turn this on to also keep them whole for the days you choose, so a complaint that arrives days later can be checked against what the agent actually received. They show on the conversation page.\n\nTool results are kept only while “Log the values sent to tools” is on. Identical results are stored once, and the detail is deleted on its own when the days run out.",
              )}
            />
            {observability.fullDetailRetentionDays !== null && (
              <FormField
                label={t("editor.observabilityRetentionDays", "Days to keep")}
                description={
                  fullDetailUsage
                    ? t("editor.observabilityRetentionDaysHint", {
                        defaultValue:
                          "{{min}}-{{max}}. Never longer than the Logs retention ({{log}} days).",
                        min: OBSERVABILITY_RANGES.fullDetailRetentionDays.min,
                        max: OBSERVABILITY_RANGES.fullDetailRetentionDays.max,
                        log: fullDetailUsage.logRetentionDays,
                      })
                    : t("editor.observabilityRetentionDaysRange", {
                        defaultValue: "{{min}}-{{max}}.",
                        min: OBSERVABILITY_RANGES.fullDetailRetentionDays.min,
                        max: OBSERVABILITY_RANGES.fullDetailRetentionDays.max,
                      })
                }
              >
                <NumberInput
                  range={OBSERVABILITY_RANGES.fullDetailRetentionDays}
                  value={retentionDraft}
                  onChange={(e) => {
                    setRetentionDraft(e.target.value);
                    const n = Number(e.target.value);
                    if (
                      e.target.value.trim() !== "" &&
                      inRange(n, OBSERVABILITY_RANGES.fullDetailRetentionDays)
                    )
                      setObservability((o) => ({
                        ...o,
                        fullDetailRetentionDays: n,
                      }));
                  }}
                  className="w-24 text-sm"
                />
              </FormField>
            )}
            {/* State, not help: what the SAVED setting is using now, which is how a retention meant
                to stay on is watched (docs/ui.md, Where help goes). */}
            {fullDetailUsage &&
              (savedObservability.fullDetailRetentionDays !== null ||
                fullDetailUsage.lines > 0) && (
                <p className="text-text-secondary text-xs">
                  {savedObservability.fullDetailRetentionDays !== null
                    ? t("editor.observabilityRetentionUsage", {
                        defaultValue:
                          "Keeping {{days}} days. In use: {{size}} for {{count}} log lines.",
                        days:
                          fullDetailUsage.effectiveDays ??
                          savedObservability.fullDetailRetentionDays,
                        size: formatters(i18n.language).bytes(
                          fullDetailUsage.bytes,
                        ),
                        count: fullDetailUsage.lines,
                      })
                    : t("editor.observabilityRetentionUsageOff", {
                        defaultValue:
                          "Off. Still in use until it expires: {{size}} for {{count}} log lines.",
                        size: formatters(i18n.language).bytes(
                          fullDetailUsage.bytes,
                        ),
                        count: fullDetailUsage.lines,
                      })}
                </p>
              )}
          </Section>

          <Section
            id="proactive"
            hidden={watcher}
            icon={Megaphone}
            title={t("editor.proactiveSection", "Proactive messages")}
            description={t(
              "editor.proactiveSectionHint",
              "Reach out first when a conversation goes silent. On WhatsApp, a message sent outside the 24h window needs an approved template (HSM).",
            )}
          >
            {/* When to reach out */}
            <div className="flex flex-col gap-4">
              <div>
                <h4 className="text-text-secondary text-sm font-medium">
                  {t("editor.followUp", "Follow-up")}
                </h4>
                <p className="text-text-muted text-xs">
                  {t(
                    "editor.followUpSectionHint",
                    "Proactively re-engage conversations that go silent after the agent's last message.",
                  )}
                </p>
              </div>
              {redirectSuppressesFollowUp && (
                <div className="border-border bg-bg-tertiary text-text-secondary flex items-start gap-2 rounded-md border px-3 py-2 text-xs">
                  <ArrowRightLeft
                    className="text-accent mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {t(
                      "editor.followUpRedirectSuppressed",
                      "Redirect is on, so this Follow-up does not run for the WhatsApp entry inbox or the website chat inbox. Redirect handles those contacts; Follow-up still runs on other channels.",
                    )}
                  </span>
                </div>
              )}
              <SwitchField
                checked={followUp.enabled}
                onCheckedChange={(v) =>
                  setFollowUp({ ...followUp, enabled: v })
                }
                label={t(
                  "editor.followUpEnabled",
                  "Send a follow-up when the conversation goes silent",
                )}
              />
              {followUp.enabled && (
                <>
                  {followUpScheduleField(
                    t(
                      "editor.followUpScheduleHint",
                      "Applies to the whole sequence. Steps only fire inside this schedule.",
                    ),
                  )}
                  {followUpModelField(
                    t(
                      "editor.followUpModelHelp",
                      "The model that writes the follow-ups. By default it is the agent's own model. If the model set here cannot run, no follow-up is sent.",
                    ),
                  )}
                  <FollowUpStepsEditor
                    stepRefusals={refusals.followUpSteps}
                    agentId={agentId}
                    followUp={followUp}
                    setFollowUp={setFollowUp}
                  />
                  <div className="flex flex-col gap-1.5">
                    <SwitchField
                      checked={followUp.pauseWhileAppointment}
                      onCheckedChange={(v) =>
                        setFollowUp({
                          ...followUp,
                          pauseWhileAppointment: v,
                        })
                      }
                      label={t(
                        "editor.followUpPauseAppointment",
                        "Pause while the customer has an upcoming appointment",
                      )}
                    />
                    <p className="text-text-muted text-xs">
                      {t(
                        "editor.followUpPauseAppointmentHint",
                        "When the customer has a booked appointment (a scheduled reminder), hold the follow-up until it passes or is cancelled. The appointment reminders take over.",
                      )}
                    </p>
                  </div>
                </>
              )}
            </div>

            {/* How it is delivered: WhatsApp's 24h window governs every proactive send */}
            <div className="border-border flex flex-col gap-4 border-t pt-4">
              <div>
                <h4 className="text-text-secondary text-sm font-medium">
                  {t("editor.svcWindow", "WhatsApp 24h window")}
                </h4>
                <p className="text-text-muted text-xs">
                  {t(
                    "editor.svcWindowHint",
                    "WhatsApp only allows free-form messages within 24h of the customer's last message. Outside it, proactive messages need an approved template (HSM).",
                  )}
                </p>
              </div>
              <SwitchField
                checked={serviceWindow.enabled}
                onCheckedChange={(v) =>
                  setServiceWindow({ ...serviceWindow, enabled: v })
                }
                label={t(
                  "editor.svcWindowEnabled",
                  "Enforce the 24h window for proactive messages",
                )}
              />
              {serviceWindow.enabled && (
                <>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                      label={t("editor.svcWindowHours", "Window (hours)")}
                    >
                      <NumberInput
                        range={SERVICE_WINDOW_RANGES.windowHours}
                        value={serviceWindow.windowHours}
                        onChange={(e) =>
                          setServiceWindow({
                            ...serviceWindow,
                            windowHours: e.target.value,
                          })
                        }
                      />
                    </FormField>
                  </div>
                  <ServiceWindowTemplates
                    agentId={agentId}
                    value={serviceWindow}
                    onChange={setServiceWindow}
                  />
                </>
              )}
            </div>
          </Section>

          <Section
            id="snoozedFollowUp"
            hidden={watcher}
            icon={BellRing}
            title={t("editor.snoozedFollowUp", "Snoozed follow-up")}
            description={t(
              "editor.snoozedFollowUpSectionHint",
              "Remind the customer on a person's behalf when a conversation they snoozed until the next reply gets no answer, then close it.",
            )}
            help={t(
              "editor.snoozedFollowUpHelp",
              "A person on the team asks the customer for something, such as an order number or a document, and snoozes the conversation in Chatwoot until the next reply. If the customer never answers, nothing else reminds them or closes it.\n\nEach step is a reminder the agent writes on that person's behalf, with no tools; the last step can add labels and resolve. The customer answering ends the reminders.\n\nSteps fire inside the follow-up's allowed schedule. To pick the pace in one click, create a Chatwoot macro that snoozes and adds a cadence's label.",
            )}
          >
            <SnoozedFollowUpEditor
              agentId={agentId}
              snoozedFollowUp={snoozedFollowUp}
              setSnoozedFollowUp={setSnoozedFollowUp}
              issues={snoozedIssues}
              stepRefusals={refusals.snoozedFollowUpSteps}
              sharedFields={
                <>
                  {followUpScheduleField(
                    t(
                      "editor.snoozedFollowUpScheduleHint",
                      "Shared with the follow-up above. Reminders only fire inside this schedule.",
                    ),
                  )}
                  {followUpModelField(
                    t(
                      "editor.snoozedFollowUpModelHelp",
                      "The model that writes the reminders. By default it is the agent's own model. If the model set here cannot run, no reminder is sent.",
                    ),
                    t(
                      "editor.snoozedFollowUpModelShared",
                      "The same model as the follow-up above.",
                    ),
                  )}
                </>
              }
            />
          </Section>
        </div>
      </div>

      <TabActionBar
        dirty={dirty}
        saving={saving}
        onSave={onSave}
        onDiscard={onDiscard}
        saveDisabled={
          // NOTE: Only what a DRAWN section can explain and fix. These read the STORED bag as well as
          // the form, so a watcher's leftover bad TTS normalizer or authorization URL would kill Save
          // on a tab where no field says why. Answer-only validators are asked only where their fields are.
          sttBaseUrlInvalid ||
          visionBaseUrlInvalid ||
          // NOTE: Memory and the fallback are asked wherever their fields are, a watcher on the
          // language model included; a watcher on questions and rules does not draw them.
          (!chatModelUnused &&
            (memoryBaseUrlInvalid ||
              memoryBaseUrlUnsupported ||
              fallbackBaseUrlInvalid ||
              fallbackBaseUrlUnsupported ||
              fallbackModelMissing)) ||
          // NOTE: Asked only where the section is drawn and switched on (see its declaration).
          snoozedFollowUpInvalid ||
          followUpModelBlocksSave ||
          otherInboxesBlocksSave(otherInboxes, mode) ||
          // NOTE: A watcher draws the gate's conditions and its endpoint's fields, so a rule or a url
          // it cannot use is said there.
          contactAuthRuleBad ||
          contactAuthEmpty ||
          contactAuthUrlInvalid ||
          (!watcher && (normalizeBaseUrlInvalid || normalizeBaseUrlUnsupported))
        }
        onOpenPlayground={onOpenPlayground}
      />
    </div>
  );
}

// One kind of conversation note: the same three formats and the same words about them for every kind,
// after what that kind says.
function NoteFormatField({
  label,
  help,
  value,
  onChange,
}: {
  label: string;
  help: string;
  value: ConversationNoteFormat;
  onChange: (v: ConversationNoteFormat) => void;
}) {
  const { t } = useTranslation();
  return (
    <FormField
      label={label}
      help={`${help}\n\n${t(
        "editor.conversationNoteFormatHelp",
        "An activity message is a gray line in the timeline that notifies nobody. A private note stands out to whoever handles the conversation. The customer sees neither.",
      )}\n\n${t(
        "editor.conversationNoteFormatActivityContact",
        "In the current Chatwoot version, an activity message shows as sent by the contact, and in a follow-up it also updates the contact's last activity.",
      )}`}
    >
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value as ConversationNoteFormat)}
      >
        <option value="off">
          {t("editor.conversationNoteFormatOff", "Do not show")}
        </option>
        <option value="activity">
          {t(
            "editor.conversationNoteFormatActivity",
            "Activity message (discreet, notifies nobody)",
          )}
        </option>
        <option value="note">
          {t(
            "editor.conversationNoteFormatNote",
            "Private note (stands out to the team)",
          )}
        </option>
      </Select>
    </FormField>
  );
}
