import type { BehaviorTab } from "@/client/pages/agents/BehaviorTab";
import { EMPTY_CONTACT_AUTH_RULE_FORM } from "@/client/pages/agents/contactAuthRuleForm";
import { readOtherInboxesState } from "@/client/pages/agents/OtherInboxesFields";
import { observationToForm } from "@/client/pages/agents/observationFormState";
import { SERVICE_WINDOW_FORM_DEFAULTS } from "@/client/pages/agents/ServiceWindowTemplates";
import { readTtsFormState } from "@/client/pages/agents/ttsFormState";

// One filled-in prop bag for the Behavior tab, for the tests that have to RENDER it.
//
// ANNOTATED, NOT CAST: `as unknown as React.ComponentProps<typeof BehaviorTab>` would absorb a
// missing required prop, invisible to tsc, surfacing as `TypeError: undefined is not an object`
// inside `render` in whichever file renders the tab. The intersection keeps the missing-key check.
//
// The `Record<string, unknown>` half makes it a SUPERSET: the editions' trees can carry different
// props, and a bag written against one tree would throw on render in the other.
export type BehaviorTabProps = React.ComponentProps<typeof BehaviorTab> &
  Record<string, unknown>;

export function behaviorTabProps(
  over: Partial<BehaviorTabProps> = {},
): BehaviorTabProps {
  const noop = () => {};
  const props: BehaviorTabProps = {
    // Nothing refused: a refusal landing on a field is its own subject, and a caller that wants
    // one passes its own bag.
    refusals: {
      sttCredential: null,
      ttsCredential: null,
      ttsNormalizeCredential: null,
      ttsFallbackCredential: null,
      visionCredential: null,
      visionExtractionPrompt: null,
      ttsSpokenNoticeText: null,
      ttsTextChoiceNote: null,
      contactAuthCredential: null,
      contactAuthDenyMessage: null,
      memoryCredential: null,
      modelFallbackCredential: null,
      followUpModelCredential: null,
      awayMessage: null,
      followUpSteps: [],
      snoozedFollowUpSteps: [],
    },
    agentId: "1",
    agentName: "Recepção",
    companyName: "Clínica Moreira",
    hours: [],
    businessHoursId: "",
    setBusinessHoursId: noop,
    awayEnabled: false,
    setAwayEnabled: noop,
    awayMessage: "",
    outOfHours: { action: "answer_at_opening", unconfirmed: false },
    setOutOfHours: noop,
    setAwayMessage: noop,
    followUpHoursId: "",
    setFollowUpHoursId: noop,
    debounce: {
      enabled: false,
      windowSeconds: "8",
      maxMessagesPerBurst: "10",
      maxWindowSeconds: "60",
    },
    setDebounce: noop,
    stt: {
      enabled: false,
      provider: "openai",
      model: "",
      language: "pt",
      credentialRef: "",
      baseURL: "",
    },
    setStt: noop,
    sttCredBaseUrl: null,
    contactAuth: {
      enabled: false,
      ...EMPTY_CONTACT_AUTH_RULE_FORM,
      url: "",
      credentialRef: "",
      timeoutMs: "5000",
      noticeCooldownSeconds: "60",
      includeMessageText: false,
      denyMessage: "",
      mode: "perMessage",
      grantTtlSeconds: "86400",
      handoffEnabled: false,
      handoffTeamId: "",
      handoffTeamInstanceId: "",
      endpointEnabled: false,
      operatorNoteEnabled: true,
    },
    setContactAuth: noop,
    tts: readTtsFormState(undefined),
    setTts: noop,
    agentModelProvider: "openai",
    agentModelName: "gpt-4o",
    agentModelCredentialRef: "",
    agentModelBaseUrl: "",
    callFloor: null,
    draftPrompt: "",
    ttsNormalizeCredBaseUrl: null,
    split: {
      enabled: false,
      maxChars: "300",
      typingWpm: "200",
      maxDelayMs: "0",
    },
    setSplit: noop,
    signature: {
      enabled: false,
      text: "",
      position: "top" as const,
      frequency: "all" as const,
      separator: "blank" as const,
    },
    setSignature: () => {},
    signatureSeed: { current: null },
    vision: {
      enabled: true,
      provider: "openai",
      model: "",
      credentialRef: "",
      baseURL: "",
      extractionPrompt: "Leia.",
      maxOutputTokens: null,
      reasoningEffort: null,
    },
    setVision: noop,
    visionCredBaseUrl: null,
    limits: {
      maxToolCalls: "10",
      maxHistoryTokens: "",
      retrySilence: true,
      maxTurnsPerHour: "60",
      maxProactivePerDay: "10",
      allowJsonReply: false,
    },
    setLimits: noop,
    memory: {
      compactionEnabled: false,
      historyDatesEnabled: true,
      provider: "",
      model: "",
      credentialRef: "",
      baseURL: "",
    },
    setMemory: noop,
    mode: "production",
    observation: observationToForm({}),
    setObservation: noop,
    observationAttempted: false,
    memoryCredBaseUrl: null,
    modelFallback: {
      provider: "",
      model: "",
      credentialRef: "",
      baseURL: "",
      timeoutSeconds: "",
    },
    setModelFallback: noop,
    modelFallbackCredBaseUrl: null,
    observability: {
      logToolValues: false,
      fullDetail: false,
      fullDetailUntil: null,
      fullDetailRetentionDays: null,
    },
    savedObservability: {
      logToolValues: false,
      fullDetail: false,
      fullDetailUntil: null,
      fullDetailRetentionDays: null,
    },
    langfuseSendContent: false,
    setObservability: noop,
    takeover: { onHumanReply: true },
    otherInboxes: readOtherInboxesState({}),
    setOtherInboxes: () => {},
    setTakeover: () => {},
    conversationNotes: { toolsUsed: "off", errors: "off" },
    readReceipt: { mode: "on_read" },
    setConversationNotes: () => {},
    setReadReceipt: () => {},
    attributeContext: { conversation: [], contact: [], task: [] },
    contactFields: { context: [], writable: [] },
    setContactFields: () => {},
    setAttributeContext: noop,
    serviceWindow: { ...SERVICE_WINDOW_FORM_DEFAULTS, enabled: false },
    setServiceWindow: noop,
    followUp: { enabled: false, steps: [], pauseWhileAppointment: false },
    setFollowUp: noop,
    snoozedFollowUp: { enabled: false, signature: false, cadences: [] },
    setSnoozedFollowUp: noop,
    followUpModel: { provider: "", model: "", credentialRef: "", baseURL: "" },
    setFollowUpModel: noop,
    followUpModelCredBaseUrl: null,
    redirectSuppressesFollowUp: false,
    onScheduleSaved: noop,
    // Edited: Save is enabled only on an edited tab (agents#1365), and a tab rendered on its own is
    // here to ask what blocks a save, so it stands for one with an edit.
    dirty: true,
    saving: false,
    onSave: noop,
    onDiscard: noop,
    onOpenPlayground: noop,
  };
  return { ...props, ...over };
}
