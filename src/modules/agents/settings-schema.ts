import { z } from "zod";
import { isValidHttpUrl } from "@/client/lib/validation";
import { MODEL_PROVIDERS } from "@/graph/model-config";
import {
  CONVERSATION_PRIORITY_VALUES,
  NATIVE_TOOL_NAMES,
} from "@/graph/tools/catalog";
import { inRange, type NumberRange } from "@/lib/number-range";
import {
  CALL_RANGES,
  CARRY_ATTACHMENTS_RANGES,
  CHANNEL_REDIRECT_RANGES,
  CONTACT_AUTH_RANGES,
  DEBOUNCE_RANGES,
  DELAY_VALUE_RANGE,
  delayRange,
  GROUNDING_RANGES,
  GUARDRAIL_RANGES,
  LIMITS_RANGES,
  MODEL_FALLBACK_RANGES,
  MONITORING_RANGES,
  OBSERVABILITY_RANGES,
  SERVICE_WINDOW_RANGES,
  SPLIT_RANGES,
  TTS_SPEAKABLE_RANGES,
  TTS_TIMEOUT_RANGES,
  TTS_VOICE_RANGES,
} from "@/modules/agents/number-ranges";
// NOTE: The text caps are IMPORTED, never retyped. They go in `.describe()` and never into the schema
// itself, because they are refused by assertSettingsTextSizes on the write. A caller has to be able
// to build a valid call from tools/list without failing first (docs/mcp.md), and a number copied here
// would be a second copy that drifts.
import { RESOLVE_LABELS_MAX } from "@/modules/agents/resolve-labels";
import {
  CUSTOM_POLICY_MAX,
  GENERATION_PROMPT_MAX,
  HANDOFF_DESTINATION_DESCRIPTION_MAX,
  HANDOFF_DESTINATION_NAME_MAX,
  SNOOZED_FOLLOW_UP_MAX_CADENCES,
  SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES,
  TEMPLATE_MESSAGE_MAX,
  TOOL_INSTRUCTIONS_MAX,
} from "@/modules/agents/text-caps";
import {
  ALLOWED_LABELS_MAX,
  PROTECTED_LABELS_MAX,
  WRITABLE_ATTRIBUTES_MAX,
} from "@/modules/agents/tool-guidance";
import {
  GUARDABLE_TOOL_NAME,
  TOOL_PRECONDITION_CONDITIONS_MAX,
} from "@/modules/agents/tool-preconditions";
import { OUT_OF_HOURS_ACTIONS } from "@/modules/availability/away";
import { REDIRECT_DELAY_UNITS } from "@/modules/channel-redirect/service";
import { CONTACT_FIELDS } from "@/modules/chatwoot/contact-fields";
import { CONVERSATION_NOTE_FORMATS } from "@/modules/conversation-notes/settings";
import {
  CARRY_ATTACHMENTS_DEFAULTS,
  CARRY_FILE_TYPES,
  CARRY_MODES,
} from "@/modules/cross-inbox-case/carry-attachments-settings";
import { CROSS_INBOX_CASE_ATTRIBUTE_KEY_RE } from "@/modules/cross-inbox-case/settings";
import {
  DECISION_PROVIDERS,
  decisionsPatchSchema,
  decisionsSchema,
} from "@/modules/decisions/config";
import {
  FULL_DETAIL_MAX_HOURS,
  parseIsoInstant,
} from "@/modules/flowlog/settings";
import { FOLLOW_UP_DELAY_UNITS } from "@/modules/followups/settings";
import {
  GROUNDING_ACTIONS,
  GUARDRAIL_ACTIONS,
  GUARDRAIL_CLASSIFIERS,
  GUARDRAIL_FAILURE_MODES,
  GUARDRAIL_THRESHOLD_KEYS,
  isExternalCheckUrl,
  isTurnRuleWritableTool,
  MAX_REFERENCE_KNOWLEDGE_BASES,
  MAX_SOURCE_TOOLS,
  MAX_TURN_REVIEW_RULES,
  TURN_REVIEW_ACTIONS,
  TURN_REVIEW_FALLBACKS,
  TURN_RULE_NAME_MAX,
  TURN_RULE_NOTE_MAX,
  TURN_RULE_PATTERN_MAX,
  TURN_RULE_TOOLS_MAX,
  turnRulePatternProblem,
} from "@/modules/guardrails/settings";
import {
  HANDOFF_DESTINATIONS_MAX,
  HANDOFF_MODES,
} from "@/modules/handoff/settings";
import { NOTE_PREFIX_MAX_CHARS } from "@/modules/observe/settings";
import {
  OTHER_INBOXES_LIMITS,
  OTHER_INBOXES_MAX_INBOXES,
} from "@/modules/other-inboxes/settings";
import { READ_RECEIPT_MODES } from "@/modules/read-receipt/settings";
import { PROACTIVE_KINDS } from "@/modules/service-window/kinds";
import {
  SIGNATURE_FREQUENCIES,
  SIGNATURE_POSITIONS,
  SIGNATURE_SEPARATORS,
} from "@/modules/signature/domains";
import { STT_PROVIDER_NAMES } from "@/modules/stt/providers";
import { LANG_RE } from "@/modules/stt/settings";
import { TTS_PROVIDER_NAMES } from "@/modules/tts/providers";
import { TTS_CHECK_MODES, TTS_MODES } from "@/modules/tts/settings-shared";
import {
  ANTHROPIC_VISION_DEFAULT_MAX_TOKENS,
  VISION_MAX_OUTPUT_TOKENS_CAP,
  VISION_REASONING_EFFORTS,
} from "@/modules/vision/output-limits";
import { VISION_PROVIDER_NAMES } from "@/modules/vision/providers";
import {
  CALL_ASR_MODELS,
  CALL_BACKGROUND_SOUNDS,
  CALL_PROVIDERS,
  CALL_TOOL_SOUNDS,
  CALL_TTS_MODELS,
  CALL_TURN_EAGERNESS,
} from "@/modules/voice-call/settings";

// The argument shape of the behavior blocks. Two rules, both in docs/mcp.md: type, choice and range
// (declare what a reader throws away, and every number's range from number-ranges.ts), and what the
// schema enforces is what it publishes in `tools/list`. Blocks are LOOSE so a key added to a reader
// still reaches it.

// A registry list as a set of choices. `Object.keys` of a provider map is `string[]`, which is the
// one shape `z.enum` cannot take; the registries are module-level literals and never empty.
function oneOf(names: readonly string[]) {
  return z.enum(names as [string, ...string[]]);
}

// An entry a turn review rule may be written with (`isTurnRuleWritableTool`). Whether an operator's
// name or ref is one of the account's tools that declares when it acted is asked by the write
// (`resolveTurnRuleTools`), which also turns a name into the tool's ref.
function turnRuleToolName() {
  return z.string().superRefine((v, ctx) => {
    if (isTurnRuleWritableTool(v)) return;
    ctx.addIssue({
      code: "custom",
      message: "a product tool, or one of yours that declares when it acted",
      params: { expected: "turnRuleTool" },
    });
  });
}

// Every credential field on every block: a vault entry NAME, or a `vault:<id>` ref when two entries
// share a name. Never a secret — the MCP boundary resolves it before anything is stored.
const credentialRef = () =>
  z
    .string()
    .nullable()
    .optional()
    .describe("vault entry NAME or vault:<id>; null clears it");

const baseURL = () =>
  z
    .string()
    .nullable()
    .optional()
    .describe("compatible / self-hosted endpoint; null = the provider's own");

const modelId = () =>
  z.string().optional().describe("empty = the provider's default");

// A Chatwoot-side id. `posInt`/`inboxRef` keep a positive integer and DISCARD everything else, so a
// 0 or a 1.5 stores as null: the pinned target the caller asked for, silently cleared. null stays,
// because that is how the field is cleared on purpose.
const chatwootId = () => z.number().int().positive().nullable().optional();

// Blank is what the reader throws away (it trims to null), so it is refused here rather than stored
// as a silent no-op. A pattern, since `minLength` misses `"   "`. Not used for
// `followUps[].instructions`, whose stored default is `""`.
const nonBlank = (message: string) => z.string().regex(/\S/, message);

const toolNote = () => nonBlank("must not be blank; use null to clear it");

// A configurable number, refused outside its range. The range is the reader's own
// constant, so the schema, the reader and the console field cannot drift apart again; the JSON Schema
// MCP clients read carries it as `minimum`/`maximum`. tests/modules/number-ranges.test.ts fails on a
// settings number declared without one.
export const ranged = (r: NumberRange) =>
  (r.int ? z.number().int() : z.number()).min(r.min).max(r.max);

// A delay's value, whose ceiling follows its unit (30 days in any unit). Refused at the value's own
// path, and `pairedWith` names the unit, so the boundary asks it when the write changed either half.
// Every way out of the range carries it, not just the unit's ceiling: a stored 1.5 with only its
// unit changed is a new delay, and the value's own fraction issue alone would keep it as legacy.
function refineDelay(
  bag: Record<string, unknown>,
  ctx: z.RefinementCtx,
  value: string,
  unit: string,
): void {
  const v = bag[value];
  if (typeof v !== "number") return;
  const r = delayRange(bag[unit]);
  if (inRange(v, r)) return;
  const at = { input: v, path: [value], params: { pairedWith: unit } };
  if (v > r.max) {
    ctx.addIssue({
      ...at,
      code: "too_big",
      origin: "number",
      maximum: r.max,
      inclusive: true,
      message: `at most ${r.max} ${String(bag[unit] ?? "minutes")}`,
    });
  } else if (v < r.min) {
    ctx.addIssue({
      ...at,
      code: "too_small",
      origin: "number",
      minimum: r.min,
      inclusive: true,
      message: `at least ${r.min}`,
    });
  } else {
    ctx.addIssue({
      ...at,
      code: "invalid_type",
      expected: "int",
      message: "a whole number",
    });
  }
}
const delayValue = () => ranged(DELAY_VALUE_RANGE).optional();

const debounce = z.looseObject({
  enabled: z.boolean().optional(),
  windowSeconds: ranged(DEBOUNCE_RANGES.windowSeconds)
    .optional()
    .describe("after the LAST inbound message"),
  maxMessagesPerBurst: ranged(DEBOUNCE_RANGES.maxMessagesPerBurst).optional(),
  maxWindowSeconds: ranged(DEBOUNCE_RANGES.maxWindowSeconds)
    .optional()
    .describe("from the START of the burst; read as at least the window"),
});

const stt = z.looseObject({
  enabled: z.boolean().optional(),
  provider: oneOf(STT_PROVIDER_NAMES).optional(),
  model: modelId(),
  language: z
    .string()
    .regex(LANG_RE)
    .optional()
    .describe('ISO-639-1, e.g. "pt" or "pt-BR"'),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
});

// WhatsApp calls (modules/voice-call/settings). The engine is the provider's, on the customer's key.
const calls = z.looseObject({
  provider: oneOf(CALL_PROVIDERS).optional(),
  credentialRef: credentialRef().describe(
    "provider key that can run agents; none = no answer",
  ),
  voice: z.string().optional().describe("provider voice id; empty = default"),
  llm: z.string().optional().describe("model the provider runs"),
  ttsModel: oneOf(CALL_TTS_MODELS).optional(),
  asrModel: oneOf(CALL_ASR_MODELS).optional(),
  speed: ranged(CALL_RANGES.speed).optional(),
  openingDelayMs: ranged(CALL_RANGES.openingDelayMs)
    .optional()
    .describe("placed call's wait for hello, ms"),
  turnEagerness: oneOf(CALL_TURN_EAGERNESS).optional(),
  backgroundSound: oneOf(CALL_BACKGROUND_SOUNDS)
    .nullable()
    .optional()
    .describe("ambience under the speech; null = none"),
  backgroundVolume: ranged(CALL_RANGES.backgroundVolume)
    .optional()
    .describe("relative to the speech"),
  toolSound: oneOf(CALL_TOOL_SOUNDS)
    .nullable()
    .optional()
    .describe("plays while a tool runs; null = silence"),
  silenceEndCallSecs: ranged(CALL_RANGES.silenceEndCallSecs)
    .nullable()
    .optional()
    .describe("silence that ends the call, s; null = never"),
  maxDurationSecs: ranged(CALL_RANGES.maxDurationSecs).optional(),
  keywords: z
    .array(z.string())
    .optional()
    .describe("terms the transcription expects; up to 50"),
  providerAgentId: z
    .string()
    .nullable()
    .optional()
    .describe("server-owned; a write is ignored"),
});

const tts = z.looseObject({
  mode: oneOf(TTS_MODES)
    .optional()
    .describe("mirror = audio when the customer sent audio"),
  provider: oneOf(TTS_PROVIDER_NAMES).optional(),
  model: modelId(),
  voice: z
    .string()
    .optional()
    .describe("empty = the default; ElevenLabs requires one"),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
  normalize: z
    .boolean()
    .optional()
    .describe("rewrite the reply for natural speech first"),
  // The rewrite runs on a CHAT model, so this is a model provider and not one of the synthesis
  // providers above. An unregistered name is not refused anywhere downstream: resolveNormalizeModel
  // returns `provider_unknown` at READ time and the rewrite silently never runs.
  normalizeProvider: oneOf(MODEL_PROVIDERS)
    .nullable()
    .optional()
    .describe("the rewrite's model PROVIDER; null inherits the agent's"),
  normalizeModel: z.string().nullable().optional(),
  normalizeCredentialRef: credentialRef(),
  normalizeBaseURL: baseURL(),
  fallbackTimeoutMs: ranged(TTS_TIMEOUT_RANGES.fallbackTimeoutMs)
    .nullable()
    .optional()
    .describe("per attempt, only with a fallback, ms; null = 60000"),
  // The fallback voice, tried once before the reply goes as text. It exists once the provider is
  // named; null removes it.
  fallbackProvider: oneOf(TTS_PROVIDER_NAMES)
    .nullable()
    .optional()
    .describe("tried on a timeout or 5xx/429; null = none"),
  fallbackModel: modelId(),
  fallbackVoice: z.string().optional(),
  fallbackCredentialRef: credentialRef(),
  fallbackBaseURL: baseURL(),
  stability: ranged(TTS_VOICE_RANGES.stability)
    .nullable()
    .optional()
    .describe("null = the voice's own"),
  similarityBoost: ranged(TTS_VOICE_RANGES.similarityBoost)
    .nullable()
    .optional(),
  style: ranged(TTS_VOICE_RANGES.style).nullable().optional(),
  speed: ranged(TTS_VOICE_RANGES.speed).nullable().optional(),
  speakerBoost: z.boolean().nullable().optional(),
  checkMode: oneOf(TTS_CHECK_MODES)
    .nullable()
    .optional()
    .describe("null = the instance default"),
  // With `textInstead` on, a reply past one of these goes as TEXT instead of a voice
  // note. Absent = the default, null = that criterion off; the reader clamps, so a number outside the
  // band is read at its end.
  textInstead: z
    .boolean()
    .optional()
    .describe("send a reply past a textOver* limit as text; default false"),
  textOverChars: ranged(TTS_SPEAKABLE_RANGES.textOverChars)
    .nullable()
    .optional()
    .describe("text above this many chars (default 450); null = off"),
  textOverListItems: ranged(TTS_SPEAKABLE_RANGES.textOverListItems)
    .nullable()
    .optional()
    .describe("text from this many list items (default 3); null = off"),
  textOverNumbers: ranged(TTS_SPEAKABLE_RANGES.textOverNumbers)
    .nullable()
    .optional()
    .describe(
      "text from this many prices or 4+ digit numbers (default 3); null = off",
    ),
  // What the model is told about a spoken reply. Both switches default to false.
  spokenNotice: z
    .boolean()
    .optional()
    .describe("tell the model when its reply will be spoken; default false"),
  spokenNoticeText: toolNote()
    .nullable()
    .optional()
    .describe("null = the default notice"),
  textChoice: z
    .boolean()
    .optional()
    .describe("offer the reply_as_text tool; default false"),
  textChoiceNote: toolNote()
    .nullable()
    .optional()
    .describe("note appended to reply_as_text"),
});

const vision = z.looseObject({
  enabled: z.boolean().optional(),
  provider: oneOf(VISION_PROVIDER_NAMES).optional(),
  model: modelId(),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
  // Nullable because the reader honours null as "the default prompt" and the console sends exactly that
  // on every Behavior save; a value the reader honours must parse.
  extractionPrompt: z
    .string()
    .nullable()
    .optional()
    .describe("what the vision model is asked to extract"),
  // Null is the provider's default; a number is refused outside 1..cap.
  maxOutputTokens: z
    .number()
    .int()
    .positive()
    .max(VISION_MAX_OUTPUT_TOKENS_CAP)
    .nullable()
    .optional()
    .describe(`anthropic default ${ANTHROPIC_VISION_DEFAULT_MAX_TOKENS}`),
  reasoningEffort: oneOf(VISION_REASONING_EFFORTS).nullable().optional(),
});

const split = z.looseObject({
  enabled: z.boolean().optional(),
  maxChars: ranged(SPLIT_RANGES.maxChars).optional().describe("balloon size"),
  typingWpm: ranged(SPLIT_RANGES.typingWpm).optional(),
  minDelayMs: ranged(SPLIT_RANGES.minDelayMs).optional(),
  maxDelayMs: ranged(SPLIT_RANGES.maxDelayMs).optional(),
  maxChunks: ranged(SPLIT_RANGES.maxChunks).optional(),
});

const readReceipt = z.looseObject({
  mode: z
    .enum(READ_RECEIPT_MODES)
    .optional()
    .describe("when WhatsApp messages turn read; default on_read"),
});

const signature = z.looseObject({
  enabled: z
    .boolean()
    .optional()
    .describe("off by default; off keeps the text"),
  text: z.string().optional().describe("the operator's closing line"),
  position: z.enum(SIGNATURE_POSITIONS).optional().describe("default top"),
  frequency: z
    .enum(SIGNATURE_FREQUENCIES)
    .optional()
    .describe("which messages of a split reply; default from position"),
  separator: z
    .enum(SIGNATURE_SEPARATORS)
    .optional()
    .describe("blank = 2 newlines; -- adds a -- line. Chatwoot's own bytes"),
});

export const templateChoice = z.looseObject({
  name: z
    .string()
    .refine((s) => s.trim() !== "", "blank")
    .describe("approved HSM name"),
  language: z.string().optional().describe('default "pt_BR"'),
  category: z.string().optional().describe('default "UTILITY"'),
  params: z.array(z.string()).optional().describe("body {{1}}.. in order"),
  headerParams: z.array(z.string()).optional().describe("text header {{1}}"),
  buttonParams: z
    .array(z.string())
    .optional()
    .describe("per button: dynamic URL suffix, else empty"),
  content: z.string().nullable().optional(),
});

const serviceWindow = z.looseObject({
  enabled: z.boolean().optional(),
  windowHours: ranged(SERVICE_WINDOW_RANGES.windowHours).optional(),
  templateName: z
    .string()
    .nullable()
    .optional()
    .describe("default HSM outside the window; null = a note"),
  templateLanguage: z.string().optional().describe('e.g. "pt_BR"'),
  templateCategory: z.string().optional().describe('e.g. "UTILITY"'),
  templateParams: z
    .array(z.string())
    .optional()
    .describe(
      "positional body params; {{nome_contato}} interpolates, {{var|text}} when empty",
    ),
  templateHeaderParams: z.array(z.string()).optional(),
  templateButtonParams: z.array(z.string()).optional(),
  templateContent: z
    .string()
    .nullable()
    .optional()
    .describe("dashboard-facing only; the send uses the params"),
  // NOTE: Both maps validated by `assertSettingsServiceWindow`, where the key is known: a schema per
  // kind would repeat the choice six times in every MCP listing.
  templates: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      `${PROACTIVE_KINDS.join("|")} → {name,language,params,headerParams,buttonParams}; reminders add {{data_agendamento}} {{hora_agendamento}} {{dia_semana_agendamento}} {{agenda}}`,
    ),
  reminderTemplates: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("offset hours → same"),
});

const grounding = z.looseObject({
  maxDistance: z
    .number()
    .positive()
    .max(GROUNDING_RANGES.maxDistance.max)
    .nullable()
    .optional()
    .describe("cosine ceiling for a knowledge hit; null = no filter"),
});

const followUpStepFields = {
  delayValue: delayValue().describe("30 days at most, in any unit"),
  delayUnit: oneOf(FOLLOW_UP_DELAY_UNITS).optional(),
  instructions: z
    .string()
    .optional()
    .describe("what THIS step's nudge should say"),
  assignLabels: z
    .array(z.string())
    .optional()
    .describe("merged into the conversation's labels, never replacing"),
  resolve: z.boolean().optional().describe("honored on the LAST step only"),
  ignoreAppointmentPause: z
    .boolean()
    .optional()
    .describe(
      "let THIS step fire while a booking stands; no-op unless followUp.pauseWhileAppointment is on",
    ),
};
const STEP_TEMPLATE_DOC =
  "HSM THIS step sends outside the 24h window, ahead of serviceWindow.templates; null = none";
// The arguments take the step's template loosely, as `serviceWindow.templates` does: the
// choice's schema twice per listing (both ladders) would cost every MCP listing; the write boundary
// asks the full choice of the merged block.
const followUpStepShape = z.looseObject({
  ...followUpStepFields,
  template: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe(
      "own HSM outside the 24h window, a serviceWindow.templates choice",
    ),
});
const followUpStep = z
  .looseObject({
    ...followUpStepFields,
    template: templateChoice.nullable().optional().describe(STEP_TEMPLATE_DOC),
  })
  .superRefine((v, ctx) => refineDelay(v, ctx, "delayValue", "delayUnit"));

// Built from a step schema so the MCP arguments can take the steps unrefined (see
// BEHAVIOR_PATCH_ARGS_SHAPE) while the write boundary asks the refined ones.
const followUpOf = <S extends z.ZodType>(step: S) =>
  z.looseObject({
    enabled: z.boolean().optional(),
    pauseWhileAppointment: z
      .boolean()
      .optional()
      .describe("hold while a reminder is scheduled; default true"),
    steps: z
      .array(step)
      .optional()
      .describe("replaced as a unit, not merged; first 10 kept"),
  });

const snoozedFollowUpOf = <S extends z.ZodType>(step: S) => {
  const cadence = z.looseObject({
    label: z.string().nullable().optional().describe("null = default cadence"),
    steps: z.array(step).optional(),
  });

  return z.looseObject({
    enabled: z.boolean().optional(),
    cadences: z
      .array(cadence)
      .optional()
      .describe(
        `replaced whole; first label match wins; first ${SNOOZED_FOLLOW_UP_MAX_CADENCES} kept (default + ${SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES} labeled)`,
      ),
    signature: z.boolean().optional(),
  });
};
const followUp = followUpOf(followUpStep);
const snoozedFollowUp = snoozedFollowUpOf(followUpStep);

const handoffDestination = z.looseObject({
  kind: z.enum(["agent", "team"]),
  id: z.number().int().positive().max(2_147_483_647),
  name: nonBlank("must not be blank").describe(
    `the name the model picks. Max ${HANDOFF_DESTINATION_NAME_MAX} chars`,
  ),
  description: toolNote()
    .nullable()
    .optional()
    .describe(
      `when to send here, shown to the model. Max ${HANDOFF_DESTINATION_DESCRIPTION_MAX} chars`,
    ),
  isDefault: z.boolean().optional(),
});

// A name leads the model's pick to one target, so names repeat in no case, and neither do targets.
// Asked of the raw block, also when an item fails its own shape (BLOCK_REFINEMENTS), and each issue
// says what an edit has to change for it to count (`wholeBlock`, see closedValueIssues): an item
// without its target is judged as the item, a repeat or a second default as the whole list (the item
// that repeats may be the one left untouched), and a list without its account as the block.
function refineHandoffDestinations(
  block: Record<string, unknown>,
  ctx: z.RefinementCtx,
): void {
  const list = block.destinations;
  if (!Array.isArray(list)) return;
  if (list.length > 0 && typeof block.destinationsInstanceId !== "number")
    ctx.addIssue({
      code: "custom",
      path: ["destinationsInstanceId"],
      message: "the account the destinations were picked in is required",
      params: { wholeBlock: 1, expected: "required" },
    });
  const targets = new Set<string>();
  const names = new Set<string>();
  let defaults = 0;
  list.forEach((raw, i) => {
    const d = (raw && typeof raw === "object" ? raw : {}) as Record<
      string,
      unknown
    >;
    for (const key of ["kind", "id", "name"] as const) {
      const ok =
        key === "kind"
          ? d.kind === "agent" || d.kind === "team"
          : key === "id"
            ? typeof d.id === "number" && Number.isInteger(d.id) && d.id > 0
            : typeof d.name === "string" && /\S/.test(d.name);
      if (!ok)
        ctx.addIssue({
          code: "custom",
          path: ["destinations", i, key],
          message: `${key} is required`,
          params: { wholeBlock: 1, expected: "required" },
        });
    }
    const whole = { wholeBlock: 2 };
    const target = `${String(d.kind)}:${String(d.id)}`;
    if (targets.has(target))
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "id"],
        message: "this target is already on the list",
        params: whole,
      });
    targets.add(target);
    const name =
      typeof d.name === "string" ? d.name.trim().toLowerCase() : null;
    if (name && names.has(name))
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "name"],
        message: "another destination has this name",
        params: whole,
      });
    if (name) names.add(name);
    if (d.isDefault === true && ++defaults > 1)
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "isDefault"],
        message: "only one destination can be the default",
        params: whole,
      });
  });
}

const handoff = z.looseObject({
  mode: oneOf(HANDOFF_MODES)
    .optional()
    .describe(
      "route = Chatwoot's own assignment; agent_choice = the model names a target",
    ),
  targetAgentId: chatwootId().describe(
    "Chatwoot agent id, for pinned; wins over the team",
  ),
  targetTeamId: chatwootId().describe("Chatwoot team id"),
  targetInstanceId: chatwootId().describe(
    "the ChatwootInstance the pinned target came from",
  ),
  instructions: toolNote()
    .nullable()
    .optional()
    .describe(
      "appended to the handoff_to_human tool description; null clears it",
    ),
  destinationsInstanceId: chatwootId().describe(
    "the ChatwootInstance the destinations came from; required with them",
  ),
  destinations: z
    .array(handoffDestination)
    .max(HANDOFF_DESTINATIONS_MAX)
    .optional()
    .describe(
      "agent_choice only: the only targets the model may pick; off the list or none goes to the one isDefault item (else Chatwoot routing). Empty = the live list",
    ),
});

const takeover = z.looseObject({
  onHumanReply: z
    .boolean()
    .optional()
    .describe(
      "a person answering the customer (composer or paired phone) ends the agent's attendance; default TRUE",
    ),
});

const conversationNotes = z.looseObject({
  toolsUsed: z.enum(CONVERSATION_NOTE_FORMATS).optional(),
  errors: z.enum(CONVERSATION_NOTE_FORMATS).optional(),
});

const limits = z.looseObject({
  maxToolCalls: ranged(LIMITS_RANGES.maxToolCalls)
    .optional()
    .describe("tool executions in ONE turn"),
  maxHistoryTokens: z
    .union([z.literal(0), ranged(LIMITS_RANGES.maxHistoryTokens)])
    .nullable()
    .optional()
    .describe("null/0/absent = OFF"),
  retrySilence: z
    .boolean()
    .optional()
    .describe("retry a silent reply turn once; default TRUE"),
  maxTurnsPerHour: ranged(LIMITS_RANGES.maxTurnsPerHour)
    .optional()
    .describe("per conversation per hour; 0 = off"),
  maxProactivePerDay: ranged(LIMITS_RANGES.maxProactivePerDay)
    .optional()
    .describe("per conversation per 24h; 0 = off"),
  allowJsonReply: z
    .boolean()
    .optional()
    .describe("deliver a reply carrying JSON; default FALSE"),
});

const availability = z.looseObject({
  enabled: z.boolean().optional(),
  awayMessage: z
    .string()
    .optional()
    .describe(
      "what the CUSTOMER gets outside the schedule, once per local day; {proximo_atendimento}/{next_open} interpolate the next opening",
    ),
  outOfHoursAction: z
    .enum(OUT_OF_HOURS_ACTIONS)
    .optional()
    .describe(
      "what a message received while closed gets: the agent's answer at the opening, the conversation opened for the team on arrival, or only the operator's note; naming it confirms it",
    ),
  outOfHoursUnconfirmed: z
    .boolean()
    .optional()
    .describe(
      "read: the upgrade chose the action and nobody confirmed it; send it back to keep it so",
    ),
});

// The local rule, asked before `url` (which is then called only under `askEndpointAfterRule`). One
// flat union: a nested one publishes an `anyOf` wrapper per level and refuses the same values.
// `effect` is declared on every top-level shape because the MCP argument parse drops a key the shape does not name, and a dropped `exclude` would store the opposite rule.
const contactAuthRuleEffect = z.enum(["serve", "exclude"]).optional();
const contactAuthConditions = [
  z.object({
    kind: z.literal("allowlist"),
    phones: z.array(z.string()).optional(),
    identifiers: z.array(z.string()).optional(),
    effect: contactAuthRuleEffect,
  }),
  z.object({
    kind: z.literal("attribute"),
    scope: z.enum(["conversation", "contact"]),
    key: nonBlank("must not be blank"),
    equals: nonBlank("must not be blank").optional(),
    effect: contactAuthRuleEffect,
  }),
  z.object({
    kind: z.literal("conversation_type"),
    type: z.enum(["group", "individual"]),
    effect: contactAuthRuleEffect,
  }),
  z.object({
    kind: z.literal("label"),
    label: nonBlank("must not be blank"),
    effect: contactAuthRuleEffect,
  }),
] as const;

const contactAuthRule = z
  .union([
    ...contactAuthConditions,
    z.object({
      kind: z.enum(["all", "any"]),
      // NOTE: each condition is one of the shapes above; only the kind is declared here, so the
      // published schema does not carry the union twice. The write boundary parses the rest.
      conditions: z.array(
        z.looseObject({
          kind: z.enum([
            "allowlist",
            "attribute",
            "conversation_type",
            "label",
          ]),
        }),
      ),
      effect: contactAuthRuleEffect,
    }),
    z.null(),
  ])
  .optional()
  .describe(
    "allowlist 1-500 entries; all/any 1-10 conditions, one level; effect exclude inverts the rule; null clears",
  );

// The descriptions carry only what a caller cannot read off the shape: clamps, refusals, and what
// null or 0 means. The gate's semantics are in docs/contact-auth.md.
const contactAuth = z.looseObject({
  enabled: z.boolean().optional(),
  rule: contactAuthRule,
  askEndpointAfterRule: z.boolean().optional(),
  url: z
    .string()
    .nullable()
    .optional()
    .describe("fixed origin, no placeholders"),
  credentialRef: credentialRef(),
  timeoutMs: ranged(CONTACT_AUTH_RANGES.timeoutMs).optional(),
  noticeCooldownSeconds: ranged(CONTACT_AUTH_RANGES.noticeCooldownSeconds)
    .optional()
    .describe("notices only; 0 = every refusal"),
  includeMessageText: z.boolean().optional(),
  denyMessage: z.string().nullable().optional().describe("null = say nothing"),
  handoffEnabled: z.boolean().optional(),
  operatorNoteEnabled: z.boolean().optional(),
  mode: z
    .enum(["perMessage", "once"])
    .optional()
    .describe("once = keep a contact's first allow"),
  grantTtlSeconds: ranged(CONTACT_AUTH_RANGES.grantTtlSeconds).optional(),
  handoffTeamId: chatwootId(),
  handoffTeamInstanceId: chatwootId().describe(
    "our ChatwootInstance id the team is from",
  ),
});

const channelRedirectShape = z.looseObject({
  enabled: z.boolean().optional(),
  entryInboxId: chatwootId().describe(
    "the WhatsApp chatwootInboxId leads arrive on",
  ),
  widgetInboxId: chatwootId().describe(
    "the widget chatwootInboxId; set via the console",
  ),
  redirectMessage: z.string().optional().describe("must carry {link}"),
  resendDelayValue: delayValue(),
  resendDelayUnit: oneOf(REDIRECT_DELAY_UNITS).optional(),
  maxResends: ranged(CHANNEL_REDIRECT_RANGES.maxResends).optional(),
  openWidget: z.boolean().optional(),
  cloneWaMessage: z
    .boolean()
    .optional()
    .describe("replay it as the first widget message"),
  chatFollowupEnabled: z.boolean().optional(),
  chatFollowupDelayValue: delayValue(),
  chatFollowupDelayUnit: oneOf(REDIRECT_DELAY_UNITS).optional(),
  chatFollowupInstructions: z.string().optional(),
  waFollowupEnabled: z.boolean().optional(),
  waFollowupDelayValue: delayValue(),
  waFollowupDelayUnit: oneOf(REDIRECT_DELAY_UNITS).optional(),
  waFollowupMessage: z.string().optional().describe("must carry {link}"),
  closingEnabled: z.boolean().optional(),
  closingDelayValue: delayValue(),
  closingDelayUnit: oneOf(REDIRECT_DELAY_UNITS).optional(),
  closingMessage: z
    .string()
    .optional()
    .describe("fixed, posted on BOTH channels"),
});
const REDIRECT_DELAY_PAIRS: [value: string, unit: string][] = [
  ["resendDelayValue", "resendDelayUnit"],
  ["chatFollowupDelayValue", "chatFollowupDelayUnit"],
  ["waFollowupDelayValue", "waFollowupDelayUnit"],
  ["closingDelayValue", "closingDelayUnit"],
];
const channelRedirect = channelRedirectShape.superRefine((v, ctx) => {
  for (const [value, unit] of REDIRECT_DELAY_PAIRS)
    refineDelay(v, ctx, value, unit);
});

// The Chatwoot attribute KEYS injected into the prompt, per scope. The keys themselves are the
// tenant's own, so they stay free strings; what is fixed is the three scopes.
const attributeKeys = () =>
  z.array(z.string()).optional().describe("first 20 kept; empty disables");

const attributeContext = z.looseObject({
  conversation: attributeKeys(),
  contact: attributeKeys(),
  task: attributeKeys(),
});

// The contact's standard Chatwoot fields: a closed set, so an unknown name is refused rather than
// stored and dropped by the reader.
const contactFields = z.looseObject({
  context: z.array(oneOf(CONTACT_FIELDS)).optional(),
  writable: z
    .array(oneOf(CONTACT_FIELDS))
    .optional()
    .describe("⊆ context, else refused; empty = no update_contact"),
});

const otherInboxInt = (b: { min: number; max: number }) =>
  z.number().int().min(b.min).max(b.max).optional();

const otherInboxes = z.looseObject({
  enabled: z.boolean().optional(),
  inboxes: z
    .array(
      z.object({
        instanceId: z.number().int().positive(),
        inboxId: z.number().int().positive(),
      }),
    )
    .max(OTHER_INBOXES_MAX_INBOXES)
    .optional()
    .describe("chatwootInboxId + our instance id; empty = none read"),
  maxConversations: otherInboxInt(OTHER_INBOXES_LIMITS.maxConversations),
  lookbackDays: otherInboxInt(OTHER_INBOXES_LIMITS.lookbackDays),
  fullTranscriptMaxChars: otherInboxInt(
    OTHER_INBOXES_LIMITS.fullTranscriptMaxChars,
  ),
});

const crossInboxCase = z.looseObject({
  targetInboxId: chatwootId().describe(
    "chatwootInboxId the case opens in; unset = tool not offered",
  ),
  targetInstanceId: chatwootId().describe("our instance id of that inbox"),
  originLabel: z.string().nullable().optional(),
  caseLabels: z.array(z.string()).optional().describe("first 20 kept"),
  subjectTemplate: z
    .string()
    .nullable()
    .optional()
    .describe("email subject; {{resumo}} = model's summary"),
  openingTemplate: z
    .string()
    .nullable()
    .optional()
    .describe("{{mensagem}} = model's part"),
  noteTemplate: z
    .string()
    .nullable()
    .optional()
    .describe("{{assunto}} {{motivo}} {{link_origem}}"),
  // Checked with `refine`, not `regex`: a pattern would enter the published JSON Schema and its
  // ceiling, and the refusal message already names the rule to whoever sends a bad key.
  caseAttributeKey: z
    .string()
    .trim()
    .refine(
      (k) => k === "" || CROSS_INBOX_CASE_ATTRIBUTE_KEY_RE.test(k),
      "caseAttributeKey must be lowercase snake_case (a-z, 0-9, _), starting with a letter, up to 64 characters",
    )
    .optional()
    .describe("default case_conversation_id"),
  mergeContacts: z
    .boolean()
    .optional()
    .describe("merge into the contact holding the typed email; default false"),
  resolveOrigin: z
    .boolean()
    .optional()
    .describe("close the origin after the reply once the case is open"),
  carryAttachments: z
    .looseObject({
      mode: z
        .enum(CARRY_MODES)
        .optional()
        .describe(
          "off (default); attendance = the origin's current attendance; conversation = all of it",
        ),
      fileTypes: z
        .array(z.string())
        .optional()
        .describe(
          `of ${CARRY_FILE_TYPES.join(", ")}; others dropped; default image, file`,
        ),
      maxFiles: ranged(CARRY_ATTACHMENTS_RANGES.maxFiles)
        .optional()
        .describe(`newest win; default ${CARRY_ATTACHMENTS_DEFAULTS.maxFiles}`),
    })
    .optional()
    .describe("the customer's files copied into the case as one private note"),
});

// The labels the agent's own close writes, merged into the conversation's set right
// before resolve_conversation changes the status, so anything keyed on them at resolve time (a CSAT
// survey rule, a folder) sees them whether or not the model called set_labels.
const resolveConversation = z
  .looseObject({
    assignLabels: z
      .array(z.string())
      .optional()
      .describe(
        `merged in before the close; one in setLabels.protected is refused. First ${RESOLVE_LABELS_MAX} kept`,
      ),
  })
  .describe("labels resolve_conversation writes itself");

const sendImage = z.looseObject({
  allowedHosts: z
    .array(z.string())
    .optional()
    .describe(
      'one hostname per entry ("*." covers a domain and its subdomains); empty refuses every send_image call',
    ),
});

const observability = z.looseObject({
  logToolValues: z
    .boolean()
    .optional()
    .describe("tool arguments as VALUES instead of shapes"),
  // NOTE: `z.string()`, not `z.iso.datetime()`. The typed form publishes a 430-character regex into
  // every listing of this tool, which is a third of a block's whole budget spent restating a format
  // the description states in four words. The check is the same either way — it runs in the refine
  // below, which publishes nothing — and what a caller loses is the machine-readable `format`, not
  // the constraint.
  fullDetailUntil: z
    .string()
    .nullable()
    .optional()
    .refine((v) => {
      if (v == null) return true;
      // Through the READER's own parser, so a caller is refused by the same rule the runtime will
      // apply — an offset-bearing ISO instant, never `Date.parse`'s wider vocabulary. Refusing here
      // is the courtesy half: the reader refuses it either way, but silently, as the mode simply
      // never arming.
      const t = parseIsoInstant(v);
      return (
        t !== null &&
        t.getTime() <= Date.now() + FULL_DETAIL_MAX_HOURS * 3_600_000
      );
    }, `an ISO instant with an offset, at most ${FULL_DETAIL_MAX_HOURS}h ahead`)
    .describe(
      `ISO instant the log debug mode ends, at most ${FULL_DETAIL_MAX_HOURS}h ahead; until then this agent's log detail is stored whole instead of cut at 2000 chars`,
    ),
  fullDetailRetentionDays: ranged(OBSERVABILITY_RANGES.fullDetailRetentionDays)
    .nullable()
    .optional()
    .describe(
      "days each turn's full tool results and prompt are kept (null = off)",
    ),
});

const memory = z.looseObject({
  compaction: z
    .looseObject({
      enabled: z
        .boolean()
        .optional()
        .describe("summarize a closed attendance; default TRUE"),
      // The summariser's OWN model, and dead in exactly the way tts's rewrite is: resolveModelOverride
      // decides at READ time, so a half-named override is stored without complaint and the attendance
      // is simply never summarised. All four absent (the default) runs it on the agent's model.
      provider: oneOf(MODEL_PROVIDERS)
        .nullable()
        .optional()
        .describe("the summary's model PROVIDER; null inherits the agent's"),
      model: z.string().nullable().optional(),
      credentialRef: credentialRef(),
      baseURL: baseURL(),
    })
    .optional(),
  historyDates: z
    .looseObject({
      enabled: z
        .boolean()
        .optional()
        .describe(
          "date each sent message in the model's history; default TRUE",
        ),
    })
    .optional(),
});

const knowledge = z.looseObject({
  // The model that reviews the agent's knowledge suggestions before they reach the queue, as an
  // override of the agent's. Resolved at READ time like memory.compaction: a half-named override is
  // stored without complaint and the review falls back to queueing the proposal unreviewed. All
  // four absent (the default) reviews on the agent's model.
  suggestionReview: z
    .looseObject({
      provider: oneOf(MODEL_PROVIDERS)
        .nullable()
        .optional()
        .describe("reviewer model PROVIDER; null inherits the agent's"),
      model: z.string().nullable().optional(),
      credentialRef: credentialRef(),
      baseURL: baseURL(),
    })
    .optional(),
});

// The customer_choice judge's model, as an override of the agent's (`resolveModelOverride`). All four
// absent judges on the agent's model; one that cannot run refuses every guarded call.
const choiceCheck = z.looseObject({
  provider: oneOf(MODEL_PROVIDERS).nullable().optional(),
  model: z.string().nullable().optional(),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
});

// The model the follow-up turns run on (both ladders, `followUp` and `snoozedFollowUp`), as an
// override of the agent's (`resolveModelOverride`). All four absent runs them on the agent's model;
// one that cannot run leaves the step unsent and retried, never on the agent's key.
const followUpModel = z.looseObject({
  provider: oneOf(MODEL_PROVIDERS).nullable().optional(),
  model: z.string().nullable().optional(),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
});

const modelFallback = z.looseObject({
  // Where the turn goes when the agent's own provider cannot take it (`resolveModelOverride`). Unlike
  // its siblings, absent does NOT mean the agent's model (that is the provider that just failed): a
  // fallback exists only when BOTH a provider and a model are named.
  provider: oneOf(MODEL_PROVIDERS)
    .nullable()
    .optional()
    .describe("the fallback's model PROVIDER; absent = no fallback"),
  model: z
    .string()
    .nullable()
    .optional()
    .describe("the fallback's model id; absent = no fallback"),
  credentialRef: credentialRef(),
  baseURL: baseURL(),
  timeoutMs: ranged(MODEL_FALLBACK_RANGES.timeoutMs)
    .nullable()
    .optional()
    .describe("per attempt, both models, ms; null = 45000"),
});

// The 18 behavior blocks of `agent_settings_set`, each a partial patch over the stored block.
// tests/modules/agent-settings-mcp-parity.test.ts probes the readers so no block is left out.

// The two directions publish different fields: `promptAdherence` and `answerRelevance` only mean
// something about a REPLY (`activeChecks` drops them for `input`), as in the console.
const sharedChecks = {
  toxicity: z.boolean().optional(),
  unsafeContent: z.boolean().optional(),
  competitorMentions: z
    .boolean()
    .optional()
    .describe("matches the names in guardrails.competitors"),
};

// The reply checks are REFUSED under `input` (a loose object would accept them as a silent no-op),
// and dropped from the read projection in modules/mcp/write.ts so a read-then-write round trip holds.
// `z.never().optional()` publishes as `{"not": {}}`, where a zod `.check()` would be invisible.
const inputChecks = z.looseObject({
  ...sharedChecks,
  promptAdherence: z.never().optional(),
  answerRelevance: z.never().optional(),
});

const outputChecks = z.looseObject({
  ...sharedChecks,
  promptAdherence: z.boolean().optional(),
  answerRelevance: z
    .boolean()
    .optional()
    .describe(
      "OFF by default on purpose: it is the one check that can replace a CORRECT reply",
    ),
});

const ACTION_DESC =
  "on a violation: template = send templateMessage; generated = guardrails writes a safe reply; silent = send nothing; handoff = send handoffMessage and hand over to the team; observe = only log it";

const directionCommon = {
  enabled: z.boolean().optional(),
  templateMessage: z
    .string()
    .optional()
    .describe(`refused above ${TEMPLATE_MESSAGE_MAX} characters, not trimmed`),
  handoffMessage: z
    .string()
    .optional()
    .describe(
      `sent on handoff; empty = hand over without writing. Refused above ${TEMPLATE_MESSAGE_MAX} characters, not trimmed`,
    ),
};

const guardrailInput = z.looseObject({
  ...directionCommon,
  // NOTE: All three actions are accepted here, as the console offers them — refusing `generated` would
  // make the same write succeed in the console and fail through MCP. What it DOES is different, and
  // that belongs in the description: the input direction never delivers a replacement
  // (`analyzeGuardrail` runs every input verdict through `withoutReplacement`, because there is no
  // assistant reply to repair), so `generated` falls back to the template message. A caller cannot
  // find that out by trying, since the write succeeds.
  action: oneOf(GUARDRAIL_ACTIONS)
    .optional()
    .describe(
      `${ACTION_DESC}. NOTE for this direction: there is no reply to rewrite, so 'generated' always falls back to templateMessage`,
    ),
  checks: inputChecks.optional(),
  // NOTE: Input analysis never generates a replacement reply (prompts.ts reads this only for `output`).
  generationPrompt: z.never().optional(),
  contextMessages: ranged(GUARDRAIL_RANGES.contextMessages)
    .optional()
    .describe(
      "earlier messages read as context, never judged; 0 = the message alone; new agents start at 4",
    ),
});

const guardrailOutput = z.looseObject({
  ...directionCommon,
  // NOTE: Refused rather than ignored: the reply is judged on its own, and a loose object would take
  // the field as a silent no-op.
  contextMessages: z.never().optional(),
  action: oneOf(GUARDRAIL_ACTIONS).optional().describe(ACTION_DESC),
  checks: outputChecks.optional(),
  generationPrompt: z
    .string()
    .optional()
    .describe(
      `steers HOW a generated reply is written; empty = generic. Refused above ${GENERATION_PROMPT_MAX} characters, not trimmed`,
    ),
});

// A threshold is refused outside 0..1 rather than clamped: GET returns what was stored, and a stored
// -0.5 would be read by the screening as 0 while the API kept showing -0.5.
const guardrailThreshold = ranged(GUARDRAIL_RANGES.threshold)
  .optional()
  .describe("probability at or above which the check trips; default 0.8");

const guardrailDecisions = z.looseObject({
  provider: oneOf(DECISION_PROVIDERS)
    .optional()
    .describe(
      "the classification API: typesafe (Jev) or openai (OpenAI Decisions)",
    ),
  model: modelId(),
  credentialRef: credentialRef(),
  thresholds: z
    .looseObject(
      Object.fromEntries(
        GUARDRAIL_THRESHOLD_KEYS.map((k) => [k, guardrailThreshold]),
      ),
    )
    .optional()
    .describe(
      "per check, plus customPolicy for the operator's policy; absent = 0.8",
    ),
});

// An endpoint that is not an http(s) URL. Empty and null pass: they clear the field. `trimmed`: the
// reader trims it, so a value that differs from the stored one only by padding is the stored one.
function refineHttpBaseUrl(
  v: string | null | undefined,
  ctx: z.core.$RefinementCtx,
) {
  if (typeof v !== "string" || isValidHttpUrl(v)) return;
  ctx.addIssue({
    code: "custom",
    message: "must be an http(s) URL",
    params: { wholeBlock: 0, expected: "httpUrl", trimmed: true },
  });
}

// One rule of the turn review (docs/turn-review.md). The pattern is refused here, on the write, when
// it does not compile or passes its cap: the reader drops such a rule, so a stored one would be a
// rule that silently never fires.
function requireTurnRuleFields(
  v: Record<string, unknown>,
  ctx: z.core.$RefinementCtx,
) {
  for (const key of ["name", "pattern", "note"] as const) {
    if (v[key] !== undefined) continue;
    ctx.addIssue({
      code: "custom",
      path: [key],
      message: `a rule needs its ${key}`,
      params: { wholeBlock: 1, expected: "required" },
    });
  }
}

// The caps of `name` and `note` are asked of the value AS SENT, before the trim: the write stores
// the bag it was given, so a cap read after trimming would let a padded value through and store it.
const turnReviewRule = z
  .looseObject({
    name: z
      .string()
      .max(TURN_RULE_NAME_MAX)
      .trim()
      .min(1)
      .optional()
      .describe("required; named in the log line"),
    pattern: z
      .string()
      .min(1)
      .max(TURN_RULE_PATTERN_MAX)
      .superRefine((v, ctx) => {
        if (turnRulePatternProblem(v) === "invalid")
          ctx.addIssue({
            code: "custom",
            message: "a regular expression that compiles",
            params: { expected: "regex" },
          });
      })
      .optional()
      .describe(
        "required; regex on the reply about to be sent, case-insensitive, refused when it does not compile",
      ),
    unlessTools: z
      .array(turnRuleToolName())
      .max(TURN_RULE_TOOLS_MAX)
      .optional()
      .describe(
        "fires only when none of these tools acted in the turn: a product tool's name, or one of the account's HTTP tools that declares when it acted (actedWhen), as http:<id> or by its name, stored as http:<id>",
      ),
    // A rule written before the list names one tool here. Still taken, and read as a list of one
    // when `unlessTools` is absent; the same names are allowed, without repeating the enum.
    unlessTool: z
      .string()
      .nullable()
      .optional()
      .superRefine((v, ctx) => {
        if (v == null || isTurnRuleWritableTool(v)) return;
        ctx.addIssue({
          code: "custom",
          message: "one of the names unlessTools accepts",
          params: { expected: "turnRuleTool" },
        });
      })
      .describe("single-tool form, ignored when unlessTools is given"),
    note: z
      .string()
      .max(TURN_RULE_NOTE_MAX)
      .trim()
      .min(1)
      .optional()
      .describe("required; told to the agent with the refused draft"),
  })
  // The three required fields, refused by absence here and not by type: the write boundary judges a
  // value by whether the write changed it, and an absent field never differs from an absent stored
  // one. `wholeBlock` asks instead whether the rule changed.
  .superRefine(requireTurnRuleFields);

const guardrails = z
  .looseObject({
    enabled: z.boolean().optional(),
    classifier: oneOf(GUARDRAIL_CLASSIFIERS)
      .optional()
      .describe(
        "who judges: chat = the guardrails model writes a verdict (default); decisions = a classification API asks each check as a yes/no question, configured under `decisions`",
      ),
    decisions: guardrailDecisions
      .optional()
      .describe(
        "the classification API used when classifier is decisions; the chat model fields stay stored for switching back",
      ),
    provider: oneOf(MODEL_PROVIDERS)
      .optional()
      .describe("the guardrails agent's OWN model provider, not the agent's"),
    model: z
      .string()
      .optional()
      .describe(
        "empty resolves to the provider default (openai-compatible keeps empty: the server picks)",
      ),
    credentialRef: z
      .string()
      .nullable()
      .optional()
      .describe("vault entry NAME (never the key itself)"),
    baseURL: z.string().nullable().optional(),
    // NOTE: Item type declared, count and length not: readCompetitors DROPS a non-string (so declaring it
    // turns a silent loss into a named refusal) but truncates the list and each name, which must keep
    // parsing.
    competitors: z.array(z.string()).optional(),
    customPolicy: z
      .string()
      .optional()
      .describe(
        `free text appended to every analysis prompt; refused above ${CUSTOM_POLICY_MAX} characters, not trimmed`,
      ),
    input: guardrailInput.optional().describe("screens the CUSTOMER message"),
    output: guardrailOutput
      .optional()
      .describe("screens the AGENT reply before it is sent"),
    external: z
      .looseObject({
        url: z
          .string()
          .refine(
            isExternalCheckUrl,
            "must be an https URL with no credentials in it",
          )
          .nullable()
          .optional()
          .describe(
            "the endpoint that judges each reply before delivery; null = no external check",
          ),
        credentialRef: credentialRef().describe(
          "vault entry NAME or vault:<id> of the HMAC signing secret; null = unsigned",
        ),
        sendToolValues: z
          .boolean()
          .optional()
          .describe(
            "false sends tool call names and sizes without arguments and results (default true)",
          ),
      })
      .optional()
      .describe(
        "an endpoint that answers allow, replace or block for each reply to a customer message; a block fires output.action, a failure follows onFailure",
      ),
    factualGrounding: z
      .looseObject({
        enabled: z.boolean().optional(),
        sourceTools: z
          .array(z.string())
          .max(MAX_SOURCE_TOOLS)
          .optional()
          .describe(
            "tools whose results are sources; runs only when one returned",
          ),
        referenceKnowledgeBaseIds: z
          .array(z.string().regex(/^[1-9][0-9]{0,17}$/))
          .max(MAX_REFERENCE_KNOWLEDGE_BASES)
          .optional(),
        action: oneOf(GROUNDING_ACTIONS)
          .optional()
          .describe("revise = one more generation told the claims"),
        contextMessages: ranged(
          GUARDRAIL_RANGES.groundingContextMessages,
        ).optional(),
        reviseWithTools: z
          .boolean()
          .optional()
          .describe(
            "revise: the rewrite may call the read-only sources (default true)",
          ),
        reviseMaxToolCalls: ranged(GUARDRAIL_RANGES.reviseMaxToolCalls)
          .optional()
          .describe("revise: at most limits.maxToolCalls (default 3)"),
        provider: oneOf(MODEL_PROVIDERS)
          .nullable()
          .optional()
          .describe("null = the guardrails model"),
        model: z.string().nullable().optional(),
        credentialRef: credentialRef(),
        baseURL: baseURL(),
        scopeGuidance: z
          .string()
          .optional()
          .describe(
            "general guidance that needs no source, after the reviewer's fixed rules (blank = default)",
          ),
      })
      .optional()
      .describe("reviews the reply against recent source results"),
    turnReview: z
      .looseObject({
        enabled: z.boolean().optional(),
        action: oneOf(TURN_REVIEW_ACTIONS)
          .optional()
          .describe("revise sends a flagged step back to the agent"),
        maxAttempts: ranged(GUARDRAIL_RANGES.turnReviewMaxAttempts).optional(),
        fallback: oneOf(TURN_REVIEW_FALLBACKS)
          .optional()
          .describe("ends the turn once maxAttempts is spent"),
        judge: z
          .boolean()
          .optional()
          .describe("model reviewer; false = rules only; new block: false"),
        rules: z
          .array(turnReviewRule)
          .max(MAX_TURN_REVIEW_RULES)
          .optional()
          .describe(
            "no-model checks of the final reply, before the reviewer, on the same action, maxAttempts and fallback",
          ),
      })
      .optional()
      .describe(
        "judges each write call and the final reply against the agent's instructions before they take effect",
      ),
    onFailure: oneOf(GUARDRAIL_FAILURE_MODES)
      .optional()
      .describe(
        "when a check cannot judge (timeout, error, missing credential): pass = the message continues unchecked (default); hold = it is stopped and the conversation goes to the team with the direction's handoffMessage. Proactive sends always pass",
      ),
  })
  .superRefine(
    (v, ctx) => {
      // A classification API answers numbers: no model writes the replacement `generated` sends.
      // Asked over the whole block (`wholeBlock`), since switching the classifier makes an unchanged
      // action wrong. The MCP patch reaches here merged, so REST and MCP refuse the same write.
      const bag = v as Record<string, unknown>;
      if (bag.classifier !== "decisions") return;
      for (const dir of ["input", "output"] as const) {
        const d = bag[dir];
        if (
          d &&
          typeof d === "object" &&
          "action" in d &&
          d.action === "generated"
        ) {
          ctx.addIssue({
            code: "custom",
            path: [dir, "action"],
            message:
              "the decisions classifier cannot write a replacement reply: choose template, silent or handoff",
            params: { wholeBlock: 2 },
          });
        }
      }
    },
    // Runs past the aborting issues too: a normalized block carries the input's reply-only checks,
    // which fail their `never` and are let through by the write boundary when typed as the reader's.
    { when: (payload) => !!payload.value && typeof payload.value === "object" },
  );

const kanban = z.looseObject({
  instructions: toolNote()
    .nullable()
    .optional()
    .describe(
      `funnel guidance appended to the kanban_move_card tool description; null clears it. The board itself follows the conversation's linked card. Refused above ${TOOL_INSTRUCTIONS_MAX} characters, not trimmed`,
    ),
  requireBasis: z
    .boolean()
    .optional()
    .describe(
      "true: kanban_move_card asks the model what the conversation says about the target step and refuses a move it marks as a question or as still pending. Helps on gpt-6-luna, costs moves on other models (docs/graph.md)",
    ),
});

// `__proto__` is refused on the RAW value, before zod's loose-object rebuild silently drops it and the
// call answers ok having done nothing (a removal that removed nothing, a rule never checked).
const refuseProtoKey = <T extends z.ZodObject>(schema: T) =>
  schema.check((ctx) => {
    const raw = ctx.value as Record<string, unknown> | null;
    if (raw && Object.hasOwn(raw, "__proto__")) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: [],
        message:
          "__proto__ is not a usable tool name: it cannot survive parsing, so the entry would be silently dropped",
      });
    }
  });

// A map keyed BY THE NATIVE CATALOG, not an open record: both readers drop any other key, so "any
// string" would accept a typo the turn then ignores (for a precondition, an unguarded tool).
const nativeToolKeys = <T extends z.ZodTypeAny>(value: T) => {
  // ONE shared instance: distinct ones serialize as a full copy per key in the published
  // schema, which the model pays for on every conversation.
  const shared = value.optional();
  return refuseProtoKey(
    z.looseObject(
      Object.fromEntries(NATIVE_TOOL_NAMES.map((n) => [n, shared])) as Record<
        (typeof NATIVE_TOOL_NAMES)[number],
        z.ZodOptional<T>
      >,
    ),
  );
};

// Keyed by any tool name, so the names are checked rather than published: a catalog of native
// properties would not refuse a typo here (the catchall takes any valid name) and only adds size.
const guardableToolKeys = <T extends z.ZodTypeAny>(value: T) =>
  z
    .object({})
    .catchall(value)
    .check((ctx) => {
      for (const [name, value] of Object.entries(ctx.value)) {
        // NOTE: a removal (`null`) passes whatever its name, so a rule stored under a name that is no
        // longer valid can still be deleted; the write boundary says whether it was there.
        if (value === null || GUARDABLE_TOOL_NAME.test(name)) continue;
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          path: [name],
          message:
            "must be a tool name: letters, digits, `_` or `-`, up to 64, not starting with `_`",
        });
      }
    });

// The `set_labels` guard: a block of its own, since it fences a tool (`settings.labels` is refused on
// write). Loose like its siblings.
const setLabels = z
  .looseObject({
    protected: z
      .array(z.string())
      .describe(
        `labels set_labels may neither add nor remove — for the ones another system owns (a switch that keeps an agent off a conversation, a testing marker). The agent SEES them and is told so. Blank, duplicate and non-string entries are dropped by the reader, and the list is capped at ${PROTECTED_LABELS_MAX}. An empty array clears the guard.`,
      )
      .optional(),
    allowed: z
      .array(z.string())
      .describe(
        `the only titles set_labels may ADD; empty = any, and a new one is created. Removal is not limited unless removal says so. At most ${ALLOWED_LABELS_MAX}`,
      )
      .optional(),
    outsideAllowed: z
      .enum(["refuse", "accept"])
      .describe(
        "a title outside `allowed`: refuse (default: not written) or accept (written, counted in the log)",
      )
      .optional(),
    removal: z
      .enum(["any", "allowed"])
      .describe(
        "what set_labels may REMOVE: any (default) or allowed (only titles in `allowed`; others stay, counted)",
      )
      .optional(),
  })
  .describe(
    "per-agent configuration for the set_labels native tool that is not a note (the note lives in toolGuidance.set_labels)",
  );

// The `set_conversation_priority` fence: the priorities it may set.
const setConversationPriority = z.looseObject({
  allowed: z
    .array(z.enum(CONVERSATION_PRIORITY_VALUES))
    .describe("the only values set_conversation_priority may set; empty = any")
    .optional(),
});

// The `set_custom_attribute` fence: the attributes it may write. The VALUE rules come from the
// account's Chatwoot definitions, not from here.
const setCustomAttribute = z
  .looseObject({
    allowed: z
      .array(
        z.object({
          scope: z.enum(["conversation", "contact", "task"]),
          key: z.string().trim().min(1),
        }),
      )
      .max(WRITABLE_ATTRIBUTES_MAX)
      .describe(
        `the only attributes set_custom_attribute may write or clear; empty = any key. A key with a Chatwoot definition is also held to it. At most ${WRITABLE_ATTRIBUTES_MAX}`,
      )
      .optional(),
  })
  .describe(
    "set_custom_attribute config that is not a note (the note is toolGuidance.set_custom_attribute)",
  );

const toolGuidance = nativeToolKeys(toolNote().nullable()).describe(
  `per-native-tool guidance appended to that tool's description; null clears one. A key outside the catalog is dropped by the reader, so only the names published here take effect. Each note is refused above ${TOOL_INSTRUCTIONS_MAX} characters, not trimmed. PRECEDENCE: handoff_to_human and kanban_move_card also have a note in their own block (handoff.instructions, kanban.instructions); a non-empty value THERE wins over this map for that tool, so the value here applies only while the grouped one is empty.`,
);

// The field descriptions live on the BLOCK: the value is serialized once per key, so a per-field
// `.describe()` would be published once per native tool.
const preconditionCondition = z.looseObject({
  kind: z.literal("attribute"),
  scope: z.enum(["conversation", "contact"]),
  // NOTE: Blank is refused by the write boundary (`parseToolPrecondition` trims to null), so the
  // schema publishes it as a pattern, which JSON Schema carries faithfully.
  key: nonBlank("must not be blank"),
  // NOTE: blank is refused rather than treated as absent, and the reader says why: dropping it
  // would turn "the attribute must equal X" into "the attribute must exist", a weaker rule than
  // the operator wrote, and weaker in silence.
  equals: nonBlank(
    "must not be blank; omit it to require only that the attribute is set",
  ).optional(),
});

// Discriminated by `kind`, so a refused field is told at its own path inside the kind it belongs to
// (the write boundary trims and names it) instead of the union being told whole.
const condition = z.discriminatedUnion("kind", [
  preconditionCondition,
  z.looseObject({ kind: z.literal("customer_choice") }),
]);

const toolPreconditions = guardableToolKeys(
  z.union([
    condition,
    z.array(condition).min(1).max(TOOL_PRECONDITION_CONDITIONS_MAX),
    // NOTE: NULL, and it is the only way to REMOVE a rule over this surface. The merge treats each
    // tool's value as a replacement and an absent key as "leave it alone", so without a tombstone
    // there is no deletion at all — an empty object just replaces the rule with an unparseable one.
    // `toolGuidance` accepted one from the start because its value was already nullable, which is
    // exactly why the gap here survived a round: the test written for the tombstone covered the half
    // that already worked. A branch of the union rather than `.nullable()`, which publishes a nested
    // `anyOf` a client has to unwrap twice.
    z.null(),
  ]),
).describe(
  `per-tool precondition, keyed by the name the model calls (native, toolpack, HTTP, code, \`mcp__<server>__<tool>\`); \`null\` removes one. One condition, or a list of up to ${TOOL_PRECONDITION_CONDITIONS_MAX} that must ALL hold. \`key\` is the attribute that must be set on \`scope\`, \`equals\` the required value (omit for any). \`customer_choice\`: the customer said or confirmed every value of the call. Unmet, the call does not run and the model is told what is missing.`,
);

// What a monitoring agent does with what it reads. Descriptions kept short: the MCP schema ceiling
// (tests/modules/mcp-tool-descriptions.test.ts) is a ratchet, and docs/chatwoot.md has the rest.
const monitoringShape = (decisions: z.ZodType<Record<string, unknown>>) => ({
  engine: oneOf(["llm", "decisions"] as const)
    .optional()
    .describe("llm (prompt+tools, default) or decisions (docs/decisions.md)"),
  decisions: decisions
    .nullable()
    .optional()
    .describe(
      "provider openai|typesafe, model, credentialRef, questions, rules",
    ),
  analysis: oneOf(["incremental", "on_resolve", "notes_only"] as const)
    .optional()
    .describe(
      "per burst + on resolve, on resolve only, or notes only; default incremental",
    ),
  attendedBy: oneOf(["any", "human", "ai"] as const)
    .optional()
    .describe(
      "only while a person (human) or an AI agent (ai) attends; default any",
    ),
  notes: z
    .looseObject({
      trigger: oneOf(["off", "all", "prefix"] as const).optional(),
      prefix: z.string().trim().max(NOTE_PREFIX_MAX_CHARS).optional(),
    })
    .optional()
    .describe("team notes that start a turn answered by note; default off"),
  window: z
    .looseObject({
      messages: ranged(MONITORING_RANGES.windowMessages).optional(),
    })
    .optional()
    .describe("newest messages the model reads; default 20"),
  transcript: z
    .looseObject({
      messageIds: z.boolean().optional(),
      dates: z.boolean().optional(),
      senderNames: z.boolean().optional(),
    })
    .optional()
    .describe("line shows #<id>, local time, sender name; default off"),
  debounce: z
    .looseObject({
      // A negative window is refused, not read as 0: 0 is the one value that changes what the agent
      // costs (a model call per message), so it is never reached by a typo's clamp.
      windowSeconds: ranged(MONITORING_RANGES.windowSeconds).optional(),
      maxWindowSeconds: ranged(MONITORING_RANGES.maxWindowSeconds).optional(),
    })
    .optional()
    .describe(
      "burst window in seconds (0: every message, no coalescing); default 20s with a 60s ceiling from the START of the burst",
    ),
});
// The engine and its block are one choice: `decisions` without a block would skip every tick.
// `wholeBlock`, so any edit of the monitoring block re-asks it (see decisionsSchema).
function refineMonitoringEngine(
  v: {
    engine?: unknown;
    decisions?: unknown;
    notes?: unknown;
    analysis?: unknown;
  },
  ctx: z.RefinementCtx,
) {
  const notes = v.notes as { trigger?: unknown; prefix?: unknown } | undefined;
  if (
    notes?.trigger === "prefix" &&
    (typeof notes.prefix !== "string" || notes.prefix.trim() === "")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["notes", "prefix"],
      message: "the prefix trigger needs a prefix",
      // Switching the trigger to `prefix` over an empty prefix is the change that makes it invalid.
      params: { pairedWith: "trigger" },
    });
  }
  // The decisions engine answers no note, so `notes_only` would leave it with nothing that runs it.
  if (v.engine === "decisions" && v.analysis === "notes_only") {
    ctx.addIssue({
      code: "custom",
      path: ["analysis"],
      message: "the decisions engine does not run on notes alone",
      params: { wholeBlock: 1 },
    });
  }
  if (v.engine === "decisions" && (v.decisions ?? null) === null) {
    ctx.addIssue({
      code: "custom",
      path: ["engine"],
      message: "the decisions engine needs a decisions block",
      params: { wholeBlock: 1 },
    });
  }
}
// The write boundary asks the whole block; the MCP argument is a patch, merged before it is whole.
const monitoring = z
  .looseObject(monitoringShape(decisionsSchema))
  .superRefine(refineMonitoringEngine);
const monitoringPatch = z.looseObject(monitoringShape(decisionsPatchSchema));

export const BEHAVIOR_PATCH_SHAPE = {
  debounce: debounce.optional(),
  stt: stt.optional(),
  tts: tts.optional(),
  calls: calls.optional(),
  vision: vision.optional(),
  split: split.optional(),
  readReceipt: readReceipt.optional(),
  signature: signature.optional(),
  serviceWindow: serviceWindow.optional(),
  grounding: grounding.optional(),
  followUp: followUp.optional(),
  snoozedFollowUp: snoozedFollowUp.optional(),
  followUpModel: followUpModel.optional(),
  handoff: handoff.optional(),
  takeover: takeover.optional(),
  conversationNotes: conversationNotes.optional(),
  limits: limits.optional(),
  availability: availability.optional(),
  contactAuth: contactAuth.optional(),
  channelRedirect: channelRedirect.optional(),
  attributeContext: attributeContext.optional(),
  contactFields: contactFields.optional(),
  sendImage: sendImage.optional(),
  resolveConversation: resolveConversation.optional(),
  crossInboxCase: crossInboxCase.optional(),
  otherInboxes: otherInboxes.optional(),
  observability: observability.optional(),
  memory: memory.optional(),
  knowledge: knowledge.optional(),
  modelFallback: modelFallback.optional(),
  guardrails: guardrails.optional(),
  kanban: kanban.optional(),
  toolGuidance: toolGuidance.optional(),
  setLabels: setLabels.optional(),
  setCustomAttribute: setCustomAttribute.optional(),
  setConversationPriority: setConversationPriority.optional(),
  toolPreconditions: toolPreconditions.optional(),
  choiceCheck: choiceCheck.optional(),
  monitoring: monitoring.optional(),
} satisfies z.ZodRawShape;

// Each block's refinements alone (the delay pairs, the monitoring engine), for the write boundary to
// ask on their own: zod skips an object's refinement once any of its fields fails, so a legacy
// fraction elsewhere in the block would let a changed pair through unchecked. Each level is an empty
// loose object, which any object parses.
const delayPairs = (...pairs: [value: string, unit: string][]) =>
  z.looseObject({}).superRefine((v, ctx) => {
    for (const [value, unit] of pairs) refineDelay(v, ctx, value, unit);
  });
const stepDelays = z.array(delayPairs(["delayValue", "delayUnit"]));
export const BLOCK_REFINEMENTS: Record<string, z.ZodType> = {
  // The closed handoff list, asked of the raw block: an item that fails its own shape must not hide a
  // repeat or a second default, and a write is judged by what it changed (refineHandoffDestinations).
  handoff: z.looseObject({}).superRefine(refineHandoffDestinations),
  followUp: z.looseObject({ steps: stepDelays.optional() }),
  snoozedFollowUp: z.looseObject({
    cadences: z
      .array(z.looseObject({ steps: stepDelays.optional() }))
      .optional(),
  }),
  channelRedirect: delayPairs(...REDIRECT_DELAY_PAIRS),
  monitoring: z.looseObject({}).superRefine(refineMonitoringEngine),
  // A rule's required fields, asked also when another field of the rule fails: a stored tool
  // outside the closed list is tolerated unchanged, and must not hide a note the write removed.
  // The chat model's endpoint, asked of the merged block so a value stored before the check is
  // tolerated while it is sent back unchanged, by REST and MCP alike.
  guardrails: z.looseObject({
    baseURL: z.string().nullable().optional().superRefine(refineHttpBaseUrl),
    turnReview: z
      .looseObject({
        rules: z
          .array(z.looseObject({}).superRefine(requireTurnRuleFields))
          .optional(),
      })
      .optional(),
  }),
};

// What agent_settings_set takes: the patch shape with `monitoring.decisions` and the delays unrefined,
// since each refinement needs the merged block (a delay's unit may be stored while the patch names only
// its value) and JSON Schema cannot publish it. The handler asks the refined shape before the merge.
export const BEHAVIOR_PATCH_ARGS_SHAPE = {
  ...BEHAVIOR_PATCH_SHAPE,
  followUp: followUpOf(followUpStepShape).optional(),
  snoozedFollowUp: snoozedFollowUpOf(followUpStepShape).optional(),
  channelRedirect: channelRedirectShape.optional(),
  monitoring: monitoringPatch.optional(),
} satisfies z.ZodRawShape;

export type BehaviorPatchArgs = z.infer<
  z.ZodObject<typeof BEHAVIOR_PATCH_SHAPE>
>;
