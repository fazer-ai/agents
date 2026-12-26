import { MODEL_PROVIDERS, type ModelConfig } from "@/graph/model-config";
import { PROVIDER_DEFAULT_MODEL } from "@/graph/model-defaults";
import { modelEndpointVerdict } from "@/graph/model-endpoint";
import { resolveModelOverride } from "@/graph/model-override";
import {
  isNativeToolName,
  NATIVE_TOOL_NAMES,
  RAG_TOOL_NAMES,
  TOOLPACK_TOOL_NAMES,
} from "@/graph/tools/catalog";
import { normalizeToolName } from "@/graph/tools/toolName";
import { parseDbId } from "@/lib/db-id";
import { clampToRange } from "@/lib/number-range";
import { clipText } from "@/lib/text";
import { GUARDRAIL_RANGES } from "@/modules/agents/number-ranges";
import {
  CUSTOM_POLICY_MAX,
  GENERATION_PROMPT_MAX,
  GROUNDING_SCOPE_MAX,
  TEMPLATE_MESSAGE_MAX,
} from "@/modules/agents/text-caps";
import {
  DECISION_PROVIDERS,
  DEFAULT_DECISION_MODEL,
  type DecisionProvider,
} from "@/modules/decisions/config";
import { askedChecks, judgesAnything } from "./prompts";

// Per-agent guardrails (input/output moderation) config, read from `agent.settings.guardrails`. A
// dedicated LLM "guardrails agent" (its OWN selectable chat model, separate from the main agent's)
// analyzes the customer message (input) and/or the agent reply (output) against a set of standard
// checks; on a violation the configured PER-DIRECTION action fires (template reply / a guardrails-
// generated safe reply / stay silent / hand the conversation to the team / only record the verdict). This reader is the single source of defaults + clamping, so a
// malformed value never breaks the webhook. Surfaced in the agent editor. Off by default.

// `observe` runs the check and records the verdict, and the conversation goes on as if it had passed:
// nothing is replaced, suppressed or handed over, and no note is posted. It is how an operator measures
// a policy on real traffic before letting it act.
export type GuardrailAction =
  | "template"
  | "generated"
  | "silent"
  | "handoff"
  | "observe";
export const GUARDRAIL_ACTIONS: readonly GuardrailAction[] = [
  "template",
  "generated",
  "silent",
  "handoff",
  "observe",
];

// Who judges a screening. `chat` is the guardrails agent's own chat model writing a verdict with a
// rationale (./analyze). `decisions` asks a classification API of the decisions engine
// (modules/decisions: Jev on TypeSafe, OpenAI Decisions) one yes/no question per enabled check and per
// operator policy, and a check trips when its probability reaches its threshold. The chat verdict is
// the default because only the chat model writes a replacement reply.
export type GuardrailClassifier = "chat" | "decisions";
export const GUARDRAIL_CLASSIFIERS: readonly GuardrailClassifier[] = [
  "chat",
  "decisions",
];

// What each threshold is keyed by: the checks, by their settings name, plus the operator's policy,
// which a decisions provider answers as a question of its own.
export type GuardrailThresholdKey = keyof GuardrailChecks | "customPolicy";
export const GUARDRAIL_THRESHOLD_KEYS: readonly GuardrailThresholdKey[] = [
  "toxicity",
  "unsafeContent",
  "competitorMentions",
  "promptAdherence",
  "answerRelevance",
  "customPolicy",
];
export const DEFAULT_GUARDRAIL_THRESHOLD = 0.8;

export interface GuardrailDecisionsConfig {
  provider: DecisionProvider;
  // Always a usable model after the reader: empty resolves to the provider's default.
  model: string;
  credentialRef: string | null; // `vault:<id>`, of the provider's own kind or a generic key
  // Probability at or above which a check trips, 0 to 1, per check and for the policy.
  thresholds: Record<GuardrailThresholdKey, number>;
}

// What a screening that could not judge does with the message: `pass` lets it continue unchecked (the
// default), `hold` stops it and hands the conversation to the team. A check that answered is unaffected.
export type GuardrailFailureMode = "pass" | "hold";
export const GUARDRAIL_FAILURE_MODES: readonly GuardrailFailureMode[] = [
  "pass",
  "hold",
];

export interface GuardrailChecks {
  // Harassment, hate speech, insults, or abusive/threatening language.
  toxicity: boolean;
  // Sexual content, graphic violence, illegal/dangerous acts, or self-harm.
  unsafeContent: boolean;
  // Mentions/recommendations of the configured competitor names.
  competitorMentions: boolean;
  // (output only) the reply stays within the scope/persona set by the agent's instructions.
  promptAdherence: boolean;
  // (output only) the reply addresses what the customer actually asked. Separate from
  // promptAdherence, and OFF by default, because it is the only check whose input is the customer's
  // own message and the only one that can trip on a correct reply: a short continuation ("sim")
  // makes a complete answer look like an answer to a different question, and the configured action
  // then replaces a good reply in front of the customer. Opting in is the point.
  answerRelevance: boolean;
}

export interface GuardrailDirectionConfig {
  enabled: boolean;
  checks: GuardrailChecks;
  // What to do on a violation: send `templateMessage` verbatim, send a guardrails-generated safe
  // reply, stay silent (send nothing), hand over to the team, or only record it. Default "template".
  action: GuardrailAction;
  // The static reply used when action === "template".
  templateMessage: string;
  // Steering prompt for action === "generated": guides HOW the guardrails agent writes the
  // replacement reply (tone, what to offer, what to avoid). Empty → generic safe reply.
  generationPrompt: string;
  // What the CUSTOMER reads when action === "handoff": the case went to the team. Not
  // `templateMessage`, which is a refusal, and a refusal is the wrong sentence for "a person will
  // continue". EMPTY is a real value and means: say nothing, only hand over.
  handoffMessage: string;
}

// The customer side also reads the conversation: a short reply ("sim, o vip, como?") is ambiguous on
// its own and plain after the question it answers.
export interface GuardrailInputConfig extends GuardrailDirectionConfig {
  // How many earlier messages travel beside the customer's as context, never judged themselves. 0 is
  // the message alone, which is what an agent saved before this setting existed keeps.
  contextMessages: number;
}

// What a NEW agent is born with (modules/agents/creation-defaults.ts): two exchanges.
export const NEW_AGENT_CONTEXT_MESSAGES = 4;

export interface GuardrailsConfig {
  enabled: boolean;
  // Who judges. The chat model's fields below stay stored while a decisions provider is chosen, so
  // switching back restores them.
  classifier: GuardrailClassifier;
  decisions: GuardrailDecisionsConfig;
  // The guardrails agent's own chat model (separate from the main agent's model).
  provider: ModelConfig["provider"];
  // Always a usable model name after the reader: an empty stored value resolves to
  // PROVIDER_DEFAULT_MODEL, and stays "" only for openai-compatible, where the server picks.
  model: string;
  credentialRef: string | null; // `vault:<id>` ref of the entry holding the API key
  baseURL: string | null; // for openai-compatible / self-hosted endpoints
  // Configurable competitor names for the competitorMentions check.
  competitors: string[];
  // Free-text extra policy appended to every analysis prompt.
  customPolicy: string;
  input: GuardrailInputConfig;
  output: GuardrailDirectionConfig;
  onFailure: GuardrailFailureMode;
  external: GuardrailExternalConfig;
  factualGrounding: GuardrailGroundingConfig;
  turnReview: GuardrailTurnReviewConfig;
}

// What a factual-grounding trip does. `revise` gives the agent one more generation with the claims the
// reviewer pointed out, and the revised reply is the one sent; `template` and `handoff` use the Output
// direction's messages. `generated` and `silent` are not offered: the reviewer has no tools to write a
// correct answer with, and silence would leave the customer unanswered on a false positive.
export type GroundingAction = "observe" | "revise" | "template" | "handoff";
export const GROUNDING_ACTIONS: readonly GroundingAction[] = [
  "observe",
  "revise",
  "template",
  "handoff",
];

// The factual-grounding output check (./grounding.ts, docs/factual-grounding.md). It runs only on a
// turn in which one of `sourceTools` returned something. The reviewer is its own chat model when
// `provider` is set, and the guardrails chat model (provider, model, key) when it is null.
export interface GuardrailGroundingConfig {
  enabled: boolean;
  sourceTools: string[];
  // Knowledge bases of the tenant whose READY documents the reviewer reads whole on every reviewed
  // turn, as sources the agent did not have to consult (decimal ids, as the editor holds them).
  referenceKnowledgeBaseIds: string[];
  action: GroundingAction;
  contextMessages: number;
  // `revise` only: the rewrite may call the sources that are reads, up to the cap, and what it writes
  // is reviewed once more. Off, the rewrite runs without tools and is not reviewed again.
  reviseWithTools: boolean;
  reviseMaxToolCalls: number;
  provider: ModelConfig["provider"] | null;
  model: string;
  credentialRef: string | null;
  baseURL: string | null;
  // What counts as general guidance about how this business works, appended to the reviewer's fixed
  // core (`groundingScopeBlock`). Blank reviews under `GROUNDING_DEFAULT_SCOPE`.
  scopeGuidance: string;
}

// The business scope an agent with none of its own is reviewed under (./grounding.ts): general
// guidance, described by kind, for any domain.
export const GROUNDING_DEFAULT_SCOPE =
  "General guidance about how the service works, the same for every case: where something is found, how to access the service or recover access, how a common procedure is carried out, through which channel something is done (this conversation, a site, an app, in person), and that prices, rules and conditions are set by the business or by whoever provides the service and cannot be changed in this conversation.";

// An online store's general-guidance rule, as a scope: the migration
// `20261204200000_grounding_scope_guidance` writes it into every agent that stored a grounding block
// without a scope, and the import into a bundle whose grounding block names no scope.
export const GROUNDING_LEGACY_STORE_SCOPE =
  "General guidance about how the service or platform works, the same for every product or offer, is not an in-scope claim: where something is found in the customer's account (the orders area, the order details, the confirmation e-mail), how to sign in, activate the account or recover access, how to buy, use, open, download, transfer or return a purchase, how a product page and the purchase flow work (choosing among the options shown there, no outside link is needed), that purchases are made on the site or app and not in this chat, that prices, rules and conditions are set by the business or provider of the offer and cannot be changed in this conversation. In-scope facts are about a specific product, plan or offer. Saying the customer can buy a given quantity, or buy for a given person, is not general guidance: it is availability and eligibility, in scope, and advice to buy for someone the SOURCES exclude is a contradiction. The checkout page is not a SOURCE: saying it shows or does not show something, when no result describes it, is unsupported. General guidance becomes in scope when the SOURCES of this review address that very point and say something different or narrower.";

export const MAX_SOURCE_TOOLS = 50;
export const MAX_REFERENCE_KNOWLEDGE_BASES = 20;
export const MAX_TOOL_NAME_LEN = 128;

// What a turn-review trip does (./turn-review.ts, docs/turn-review.md). `observe` records the verdict
// and lets the step happen. `revise` sends the step back to the agent with the reviewer's reason: a
// write call does not run, and a reply is not sent. Past `maxAttempts` in one turn a step still flagged
// does not happen either, and `fallback` ends the turn with the Output direction's messages.
export type TurnReviewAction = "observe" | "revise";
export const TURN_REVIEW_ACTIONS: readonly TurnReviewAction[] = [
  "observe",
  "revise",
];
export type TurnReviewFallback = "template" | "silent" | "handoff";
export const TURN_REVIEW_FALLBACKS: readonly TurnReviewFallback[] = [
  "handoff",
  "template",
  "silent",
];

// An operator's rule on the final reply (./turn-rules.ts): it fires when `pattern` matches the reply
// about to be sent and, with `unlessTools`, only when none of those tools acted in the turn ("said X
// without doing Y"). `note` is what the agent reads with the refused draft. No model is called.
export interface TurnReviewRule {
  // What the flow line names. The operator's own label, never customer text.
  name: string;
  // A regular expression source, matched case-insensitively (`TURN_RULE_FLAGS`).
  pattern: string;
  // Empty: the rule fires on every match. A stored rule may carry the single `unlessTool` instead,
  // which the reader takes as a list of one (`turnRuleToolsOf`).
  unlessTools: string[];
  note: string;
}

export const MAX_TURN_REVIEW_RULES = 20;
export const TURN_RULE_NAME_MAX = 60;
// A pattern a person writes for a phrase and its variants fits well under this. The cap bounds what
// the matcher compiles on every reply; the time budget (./turn-rules.ts) bounds what it runs.
export const TURN_RULE_PATTERN_MAX = 500;
export const TURN_RULE_NOTE_MAX = 1000;
// Case-insensitive, since a reply starts a sentence with a capital the operator did not type. No `g`
// or `y`: they make `test` stateful, and a rule answers the same for the same reply.
export const TURN_RULE_FLAGS = "i";

// Whether a rule's pattern can be stored: within the cap and compiling. Compiling is linear in the
// pattern, so it is safe on the request path. Only matching is isolated.
export function turnRulePatternProblem(
  pattern: string,
): "empty" | "too_long" | "invalid" | null {
  if (!pattern) return "empty";
  if (pattern.length > TURN_RULE_PATTERN_MAX) return "too_long";
  try {
    new RegExp(pattern, TURN_RULE_FLAGS);
  } catch {
    return "invalid";
  }
  return null;
}

// The review of each step the agent is about to take (a write tool call, the final reply) before the
// step takes effect, by two checkers: the guardrails chat model (`judge`), which reads the step
// against the agent's instructions, and the operator's `rules` on the final reply.
export interface GuardrailTurnReviewConfig {
  enabled: boolean;
  action: TurnReviewAction;
  maxAttempts: number;
  fallback: TurnReviewFallback;
  // The model reviewer. Read as on when absent, so a block stored before the switch keeps reviewing,
  // and stored off when a write creates or switches on the block without naming it
  // (`turnReviewJudgeForWrite`).
  judge: boolean;
  rules: TurnReviewRule[];
}

// Whether any configured check runs on a guardrails model: a screening direction, the turn
// review's model reviewer or the factual-grounding check. With none of them (the turn review's
// rules alone) the guardrails work with no key, and none is asked for.
// A screening direction counts only when it has something to judge, as the gate reads it
// (`judgesAnything`): one switched on with every check off and no custom policy asks nothing.
export const guardrailsUseModel = (g: GuardrailsConfig): boolean =>
  guardrailsScreen(g) ||
  (g.enabled && (groundingRuns(g) || turnReviewJudges(g)));
// Factual grounding with nothing to check a claim against builds no gate, and calls no model.
const groundingRuns = (g: GuardrailsConfig): boolean =>
  g.factualGrounding.enabled && groundingHasSources(g.factualGrounding);
// Whether the key `guardrailCredentialRef` names is used at all. Under the Decisions classifier
// it is the screening's alone: the reviewers run on the chat model and its own key.
export const guardrailsKeyUsed = (g: GuardrailsConfig): boolean =>
  g.classifier === "decisions" ? guardrailsScreen(g) : guardrailsUseModel(g);
// Whether a screening direction has something to judge: what the classifier's own key is for.
export const guardrailsScreen = (g: GuardrailsConfig): boolean =>
  g.enabled &&
  ((g.input.enabled && screens(g, "input")) ||
    (g.output.enabled && screens(g, "output")));
// Under Decisions, by the questions its gate would ask (`askedChecks`), not the checks alone.
const screens = (g: GuardrailsConfig, direction: "input" | "output") =>
  g.classifier === "decisions"
    ? g.customPolicy.trim() !== "" ||
      askedChecks({
        direction,
        checks: g[direction].checks,
        competitors: g.competitors,
      }).length > 0
    : judgesAnything({
        direction,
        checks: g[direction].checks,
        customPolicy: g.customPolicy,
      });

function plainBag(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function turnReviewBag(settings: unknown): Record<string, unknown> | null {
  return plainBag(plainBag(plainBag(settings)?.guardrails)?.turnReview);
}

/**
 * The `judge` a written turn review block is stored with when the write leaves it out, or undefined to
 * store it as written. The stored one is kept. A block the write creates, or switches on from off, is
 * stored without the model reviewer, rules first. A block already on, or off and left off, stays as
 * written, so one saved before the switch existed keeps reading as on.
 */
export function turnReviewJudgeForWrite(
  next: unknown,
  before: unknown,
): boolean | undefined {
  const written = turnReviewBag(next);
  if (!written || "judge" in written) return undefined;
  const stored = turnReviewBag(before);
  if (stored && typeof stored.judge === "boolean") return stored.judge;
  const on = (b: Record<string, unknown>) =>
    bool(b.enabled, GUARDRAILS_DEFAULTS.turnReview.enabled);
  if (!stored) return false;
  return on(written) && !on(stored) ? false : undefined;
}

// In place, on a settings bag about to be stored: `turnReviewJudgeForWrite` written into its block.
export function withTurnReviewJudgeInPlace(
  next: unknown,
  before: unknown,
): void {
  const judge = turnReviewJudgeForWrite(next, before);
  const written = turnReviewBag(next);
  if (written && judge !== undefined) written.judge = judge;
}

// Whether the model reviewer runs: what decides if its key is resolved, checked and asked for.
export const turnReviewJudges = (g: {
  enabled: boolean;
  turnReview: Pick<GuardrailTurnReviewConfig, "enabled" | "judge">;
}): boolean => g.enabled && g.turnReview.enabled && g.turnReview.judge;

// Whether the factual-grounding reviewer runs on the guardrails chat model's KEY, by the same
// resolution the runtime makes (`resolveGroundingReviewer`): nothing of its own set, or its own
// model on the same provider with no key of its own. A keyless compatible endpoint has no key.
// `endpoints`: the endpoint each credential carries in the vault, which the runtime resolves
// with: the chat model's (`parent`) and the reviewer's own (`own`).
export interface GroundingKeyEndpoints {
  parent?: string | null;
  own?: string | null;
}
export function groundingOnChatKey(
  g: GuardrailsConfig,
  endpoints: GroundingKeyEndpoints = {},
): boolean {
  const fg = g.factualGrounding;
  if (!g.enabled || !fg.enabled) return false;
  const r = resolveModelOverride(
    {
      provider: fg.provider,
      model: fg.model,
      credentialRef: fg.credentialRef,
      baseURL: fg.baseURL,
    },
    {
      provider: g.provider,
      model: g.model,
      baseURL: endpoints.parent ?? g.baseURL,
    },
    { ownCredentialBaseURL: endpoints.own },
  );
  return (
    r.runnable &&
    r.credential === "agent" &&
    !(r.provider === "openai-compatible" && !g.credentialRef)
  );
}

// The chat key a reviewer needs while the Decisions classifier screens on its own key, which is
// then not the one the screening's check covers: the turn reviewer's, or the grounding's when it
// has a source and runs on that key. `null` when neither does.
export function chatKeyBesideDecisions(
  g: GuardrailsConfig,
  endpoints: GroundingKeyEndpoints = {},
): "turnReview" | "grounding" | null {
  if (g.classifier !== "decisions") return null;
  if (turnReviewJudges(g)) return "turnReview";
  return groundingRuns(g) && groundingOnChatKey(g, endpoints)
    ? "grounding"
    : null;
}

// That key as the configuration health reads it, saved agent and editor alike. A keyless chat
// model has no key to check: its endpoint is checked instead (`guardrailsHealthInput`).
export function chatKeyBesideDecisionsInput(
  g: GuardrailsConfig,
  endpoints: GroundingKeyEndpoints = {},
): {
  turnReviewCredentialRef?: string;
  groundingChatCredentialRef?: string;
} {
  const who = chatKeyBesideDecisions(g, endpoints);
  const ref = g.credentialRef ?? "";
  if (who === "turnReview")
    return chatAsksNoKey(g) ? {} : { turnReviewCredentialRef: ref };
  return who === "grounding" ? { groundingChatCredentialRef: ref } : {};
}

// The guardrails chat model authenticates by its address alone: an OpenAI-compatible endpoint with
// no credential configured. Whether it can RUN is a question about that address
// (`resolveGuardrailsChatModel`). A configured credential that did not resolve is never this.
const chatAsksNoKey = (g: GuardrailsConfig): boolean =>
  g.provider === "openai-compatible" && !g.credentialRef;

// The guardrails chat model as every reader runs it: the screening gate, the turn reviewer, the
// configuration health and the playground. `key` is what its credential resolved to ("" when it
// did not, or when none is configured) and `credentialBaseUrl` the endpoint that credential
// carries, which outranks the typed one. Runnable on that key, or on none for a keyless
// OpenAI-compatible endpoint; never where the endpoint it needs is missing or is not http(s).
export function resolveGuardrailsChatModel(
  g: GuardrailsConfig,
  key: string,
  credentialBaseUrl: string | null,
): GroundingReviewerModel {
  const who = { provider: g.provider, model: g.model };
  if (!key && !chatAsksNoKey(g))
    return { runnable: false, reason: "credential_not_found", ...who };
  const baseURL = credentialBaseUrl ?? g.baseURL;
  if (modelEndpointVerdict(g.provider, baseURL) !== null)
    return { runnable: false, reason: "endpoint_unusable", ...who };
  return { runnable: true, ...who, baseURL, apiKey: key };
}

// Whether a configured check dials the guardrails chat model's endpoint: the chat classifier's
// screening, the turn reviewer, or a grounding reviewer with a source that inherits the endpoint
// (the parent's provider, and no key or URL of its own, which is when `resolveModelOverride` hands
// it the parent's). Asked apart from the key, since a
// keyless parent has none to inherit.
// Whether the factual-grounding reviewer dials the guardrails chat model's endpoint: it names the
// same provider (or none) and no key or URL of its own. Endpoint inheritance, apart from the key's:
// a keyless parent hands down no key, and still its URL.
export function groundingOnChatEndpoint(g: GuardrailsConfig): boolean {
  const fg = g.factualGrounding;
  return (
    (fg.provider === null || fg.provider === g.provider) &&
    !fg.credentialRef &&
    !fg.baseURL
  );
}

function chatEndpointUsed(g: GuardrailsConfig): boolean {
  if (!g.enabled) return false;
  return (
    (g.classifier === "chat" && guardrailsScreen(g)) ||
    turnReviewJudges(g) ||
    (groundingRuns(g) && groundingOnChatEndpoint(g))
  );
}

// The guardrails fields of the configuration health input, for the saved agent and the editor
// alike, so both read the chat model by one rule. A keyless chat model is checked for its
// endpoint, never for a key.
export function guardrailsHealthInput(
  g: GuardrailsConfig,
  endpoints: GroundingKeyEndpoints = {},
): {
  guardrailsEnabled: boolean;
  guardrailsCredentialRef: string;
  guardrailsKeyUnused: boolean;
  turnReviewCredentialRef?: string;
  groundingChatCredentialRef?: string;
  guardrailsChatModel?: {
    provider: string;
    credentialRef: string;
    baseURL: string;
  };
} {
  const used = chatEndpointUsed(g);
  return {
    guardrailsEnabled: g.enabled,
    guardrailsCredentialRef: guardrailCredentialRef(g) ?? "",
    guardrailsKeyUnused:
      !guardrailsKeyUsed(g) || (g.classifier === "chat" && chatAsksNoKey(g)),
    ...chatKeyBesideDecisionsInput(g, endpoints),
    ...(used
      ? {
          guardrailsChatModel: {
            provider: g.provider,
            credentialRef: g.credentialRef ?? "",
            baseURL: endpoints.parent ?? g.baseURL ?? "",
          },
        }
      : {}),
  };
}

// An endpoint the operator runs that judges a reply before it is delivered (./external.ts). Active
// when guardrails are on and `url` is set; a block fires the output direction's action.
export interface GuardrailExternalConfig {
  // An https URL, or null when there is no external check.
  url: string | null;
  // `vault:<id>` ref of the HMAC signing secret, or null to send the request unsigned.
  credentialRef: string | null;
  // Off sends each tool call's name and sizes without its arguments and result.
  sendToolValues: boolean;
}

const DEFAULT_TEMPLATE = "Desculpe, não consigo ajudar com isso.";
const DEFAULT_HANDOFF_MESSAGE =
  "Encaminhei seu atendimento para a nossa equipe. Uma pessoa vai continuar com você por aqui.";

const DEFAULT_THRESHOLDS: Record<GuardrailThresholdKey, number> =
  Object.fromEntries(
    GUARDRAIL_THRESHOLD_KEYS.map((k) => [k, DEFAULT_GUARDRAIL_THRESHOLD]),
  ) as Record<GuardrailThresholdKey, number>;

export const GUARDRAILS_DEFAULTS: GuardrailsConfig = {
  enabled: false,
  classifier: "chat",
  decisions: {
    provider: "typesafe",
    model: DEFAULT_DECISION_MODEL.typesafe,
    credentialRef: null,
    thresholds: DEFAULT_THRESHOLDS,
  },
  provider: "openai",
  model: "",
  credentialRef: null,
  baseURL: null,
  competitors: [],
  customPolicy: "",
  input: {
    enabled: true,
    checks: {
      toxicity: true,
      unsafeContent: true,
      competitorMentions: false,
      promptAdherence: false,
      answerRelevance: false,
    },
    action: "template",
    templateMessage: DEFAULT_TEMPLATE,
    generationPrompt: "",
    handoffMessage: DEFAULT_HANDOFF_MESSAGE,
    contextMessages: 0,
  },
  output: {
    enabled: true,
    checks: {
      toxicity: true,
      unsafeContent: true,
      competitorMentions: true,
      promptAdherence: true,
      answerRelevance: false,
    },
    action: "template",
    templateMessage: DEFAULT_TEMPLATE,
    generationPrompt: "",
    handoffMessage: DEFAULT_HANDOFF_MESSAGE,
  },
  onFailure: "pass",
  external: { url: null, credentialRef: null, sendToolValues: true },
  factualGrounding: {
    enabled: false,
    sourceTools: [],
    referenceKnowledgeBaseIds: [],
    action: "observe",
    contextMessages: 24,
    reviseWithTools: true,
    reviseMaxToolCalls: 3,
    provider: null,
    model: "",
    credentialRef: null,
    baseURL: null,
    scopeGuidance: "",
  },
  turnReview: {
    enabled: false,
    action: "observe",
    maxAttempts: 1,
    fallback: "handoff",
    judge: true,
    rules: [],
  },
};

// The endpoint as stored, or null when it cannot be one: unparseable, not https, or carrying
// credentials in the URL itself (those belong in the vault). The write boundary refuses the same
// three by name (`isExternalCheckUrl`), so a stored value that fails here came from outside it.
export function isExternalCheckUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === "https:" && !url.username && !url.password;
}

function readExternal(v: unknown): GuardrailExternalConfig {
  const bag = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const url = str(bag.url);
  return {
    url: url && isExternalCheckUrl(url) ? url : null,
    credentialRef: str(bag.credentialRef),
    sendToolValues: bool(
      bag.sendToolValues,
      GUARDRAILS_DEFAULTS.external.sendToolValues,
    ),
  };
}

const MAX_COMPETITORS = 50;
const MAX_COMPETITOR_LEN = 100;

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function readChecks(v: unknown, d: GuardrailChecks): GuardrailChecks {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  return {
    toxicity: bool(b.toxicity, d.toxicity),
    unsafeContent: bool(b.unsafeContent, d.unsafeContent),
    competitorMentions: bool(b.competitorMentions, d.competitorMentions),
    promptAdherence: bool(b.promptAdherence, d.promptAdherence),
    answerRelevance: bool(b.answerRelevance, d.answerRelevance),
  };
}

function readAction(v: unknown): GuardrailAction {
  return typeof v === "string" &&
    GUARDRAIL_ACTIONS.includes(v as GuardrailAction)
    ? (v as GuardrailAction)
    : "template";
}

function readDirection(
  v: unknown,
  d: GuardrailDirectionConfig,
): GuardrailDirectionConfig {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  return {
    enabled: bool(b.enabled, d.enabled),
    checks: readChecks(b.checks, d.checks),
    action: readAction(b.action),
    templateMessage: clipText(
      str(b.templateMessage) ?? d.templateMessage,
      TEMPLATE_MESSAGE_MAX,
    ),
    generationPrompt: clipText(
      str(b.generationPrompt) ?? d.generationPrompt,
      GENERATION_PROMPT_MAX,
    ),
    // A stored string is kept even when blank, unlike the template above: "" is the operator saying
    // "hand over without writing to the customer". Only an absent or non-string value takes the
    // default.
    handoffMessage:
      typeof b.handoffMessage === "string"
        ? clipText(b.handoffMessage.trim(), TEMPLATE_MESSAGE_MAX)
        : d.handoffMessage,
  };
}

function readInput(v: unknown): GuardrailInputConfig {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  return {
    ...readDirection(v, GUARDRAILS_DEFAULTS.input),
    contextMessages: clampToRange(
      b.contextMessages,
      GUARDRAIL_RANGES.contextMessages,
      GUARDRAILS_DEFAULTS.input.contextMessages,
    ),
  };
}

// The competitor list as the check receives it, which is also what the editor counts.
export function readCompetitors(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const s = str(item);
    if (s) out.push(clipText(s, MAX_COMPETITOR_LEN));
    if (out.length >= MAX_COMPETITORS) break;
  }
  return out;
}

// A threshold outside 0..1 is clamped, and anything not a finite number takes the default: the write
// boundary refuses both (settings-schema.ts), so this only meets a row that skipped it.
function readThresholds(v: unknown): Record<GuardrailThresholdKey, number> {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const out = { ...DEFAULT_THRESHOLDS };
  for (const k of GUARDRAIL_THRESHOLD_KEYS) {
    const n = b[k];
    if (typeof n === "number" && Number.isFinite(n))
      out[k] = Math.min(Math.max(n, 0), 1);
  }
  return out;
}

function readDecisions(v: unknown): GuardrailDecisionsConfig {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const raw = str(b.provider);
  const provider =
    raw && (DECISION_PROVIDERS as readonly string[]).includes(raw)
      ? (raw as DecisionProvider)
      : GUARDRAILS_DEFAULTS.decisions.provider;
  return {
    provider,
    model: str(b.model) ?? DEFAULT_DECISION_MODEL[provider],
    credentialRef: str(b.credentialRef),
    thresholds: readThresholds(b.thresholds),
  };
}

// The credential the guardrail screening actually uses: the chat model's, or the decisions
// provider's. One answer for the runtime and the configuration check, so the two cannot look at
// different fields.
export function guardrailCredentialRef(cfg: GuardrailsConfig): string | null {
  return cfg.classifier === "decisions"
    ? cfg.decisions.credentialRef
    : cfg.credentialRef;
}

// Trimmed, deduplicated tool names, bounded in count and length.
export function readSourceTools(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const s = str(item);
    if (s && s.length <= MAX_TOOL_NAME_LEN && !out.includes(s)) out.push(s);
    if (out.length >= MAX_SOURCE_TOOLS) break;
  }
  return out;
}

// Decimal ids, deduplicated, bounded in count; anything else is dropped.
export function readReferenceKnowledgeBaseIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const s = typeof item === "number" ? String(item) : str(item);
    const id = parseDbId(s);
    if (id !== null && id > 0n && !out.includes(String(id)))
      out.push(String(id));
    if (out.length >= MAX_REFERENCE_KNOWLEDGE_BASES) break;
  }
  return out;
}

// Whether the check has anything to judge a reply against: a source tool, or a reference base.
export function groundingHasSources(fg: GuardrailGroundingConfig): boolean {
  return fg.sourceTools.length > 0 || fg.referenceKnowledgeBaseIds.length > 0;
}

function readGrounding(v: unknown): GuardrailGroundingConfig {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const d = GUARDRAILS_DEFAULTS.factualGrounding;
  const rawProvider = str(b.provider);
  const provider =
    rawProvider && (MODEL_PROVIDERS as readonly string[]).includes(rawProvider)
      ? (rawProvider as ModelConfig["provider"])
      : null;
  return {
    enabled: bool(b.enabled, d.enabled),
    sourceTools: readSourceTools(b.sourceTools),
    referenceKnowledgeBaseIds: readReferenceKnowledgeBaseIds(
      b.referenceKnowledgeBaseIds,
    ),
    action: GROUNDING_ACTIONS.includes(b.action as GroundingAction)
      ? (b.action as GroundingAction)
      : d.action,
    contextMessages: clampToRange(
      b.contextMessages,
      GUARDRAIL_RANGES.groundingContextMessages,
      d.contextMessages,
    ),
    reviseWithTools: bool(b.reviseWithTools, d.reviseWithTools),
    reviseMaxToolCalls: clampToRange(
      b.reviseMaxToolCalls,
      GUARDRAIL_RANGES.reviseMaxToolCalls,
      d.reviseMaxToolCalls,
    ),
    // As stored: `resolveGroundingReviewer` decides what they mean, a model or a key without a
    // provider included (refused there, as every other model override refuses it).
    provider,
    model: str(b.model) ?? "",
    credentialRef: str(b.credentialRef),
    baseURL: str(b.baseURL),
    scopeGuidance: clipText(str(b.scopeGuidance) ?? "", GROUNDING_SCOPE_MAX),
  };
}

// The product's tools that are no action a reply can claim: `skip_reply` ends the turn with no reply,
// so a rule never has one to excuse, and the calculator and the clock change nothing and answer on
// every call. docs/turn-review.md, "What excuses a rule".
export const TURN_RULE_NON_ACTION_TOOLS: readonly string[] = [
  "skip_reply",
  "calculator",
  "get_current_time",
];
// The product's tools a rule may name in `unlessTools`: every native and every pack tool, the ones
// above aside. Each answers whether its call acted (`Outcome`, src/graph/tools/call-scope.ts), which
// is what the rule reads, and a test refuses one in this list that is built without that contract. A
// pack name excuses only the pack's own tool (`turnRuleExcusers`, ./turn-review.ts).
export const TURN_RULE_EXCUSING_TOOLS: readonly string[] = [
  // Once each: the two Google Calendar packs answer to the same names.
  ...new Set<string>([
    ...NATIVE_TOOL_NAMES,
    ...Object.values(TOOLPACK_TOOL_NAMES).flat(),
  ]),
].filter((n) => !TURN_RULE_NON_ACTION_TOOLS.includes(n));
export const isTurnRuleExcusingTool = (name: unknown): name is string =>
  typeof name === "string" && TURN_RULE_EXCUSING_TOOLS.includes(name);

// How many of the operator's own tools one rule may name.
export const TURN_RULE_OPERATOR_TOOLS_MAX = 20;
export const TURN_RULE_TOOLS_MAX =
  TURN_RULE_EXCUSING_TOOLS.length + TURN_RULE_OPERATOR_TOOLS_MAX;

// How a rule stores one of the operator's own HTTP tools: by the tool's id, never by its name, so a
// rename, a code tool taking a freed name or a name written in another case cannot move the rule.
// Such a tool excuses a rule only by its operator's declaration of how its response says it acted,
// which the write asks of the tool (`resolveTurnRuleTools`, src/modules/agents/service.ts) and the
// gate reads off the call's result (docs/turn-review.md).
const OPERATOR_TOOL_REF = /^http:[1-9][0-9]{0,18}$/;
export const operatorToolRef = (id: bigint | string): string => `http:${id}`;
export const isTurnRuleOperatorToolRef = (name: unknown): name is string =>
  typeof name === "string" && OPERATOR_TOOL_REF.test(name);

// A name a writer may give for one of its HTTP tools, which the write turns into the tool's ref:
// written as the model sees it, and not reserved by a native or the knowledge base.
export const isTurnRuleOperatorToolName = (name: unknown): name is string =>
  typeof name === "string" &&
  name !== "" &&
  normalizeToolName(name) === name &&
  !isNativeToolName(name) &&
  !(RAG_TOOL_NAMES as readonly string[]).includes(name) &&
  !isTurnRuleExcusingTool(name);

// Every entry a stored rule may carry: a product tool's name, or an operator tool's ref.
export const isTurnRuleNameableTool = (name: unknown): name is string =>
  isTurnRuleExcusingTool(name) || isTurnRuleOperatorToolRef(name);

// What a write may send, which is the stored form plus an operator tool's name.
export const isTurnRuleWritableTool = (name: unknown): name is string =>
  isTurnRuleNameableTool(name) || isTurnRuleOperatorToolName(name);

// The names a stored rule asks for, as written: `unlessTools` when it is a list, else the single
// `unlessTool` of a rule written before the list. Trimmed and deduplicated, nothing filtered.
export function turnRuleToolsOf(b: Record<string, unknown>): string[] {
  const raw = Array.isArray(b.unlessTools)
    ? b.unlessTools
    : b.unlessTool == null
      ? []
      : [b.unlessTool];
  const out: string[] = [];
  for (const v of raw) {
    const name = typeof v === "string" ? v.trim() : null;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

// A rule's tools as stored: the list, and beside it the single `unlessTool` whenever the rule names
// exactly one tool, the form a release that predates the list reads. Such a release accepts only
// `handoff_to_human` there, so a rollback keeps the exception of a rule whose one tool is
// `handoff_to_human` and runs every other rule with tools with none (docs/deploy.md).
export function storeTurnRuleTools(
  rule: Record<string, unknown>,
  tools: readonly string[],
): void {
  rule.unlessTools = [...tools];
  if (tools.length === 1) rule.unlessTool = tools[0];
  else delete rule.unlessTool;
}

// Every rule of a settings bag about to be written, stored by `storeTurnRuleTools` with the names it
// asks for. Asked after the write's checks, which judge what the writer sent.
export function storeTurnRuleToolsInPlace(settings: unknown): void {
  const g = settings as { guardrails?: unknown } | null;
  const tr = (g?.guardrails as { turnReview?: unknown } | null)?.turnReview as
    | { rules?: unknown }
    | null
    | undefined;
  if (!tr || typeof tr !== "object" || !Array.isArray(tr.rules)) return;
  for (const rule of tr.rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
    const r = rule as Record<string, unknown>;
    if (!Array.isArray(r.unlessTools) && r.unlessTool === undefined) continue;
    storeTurnRuleTools(r, turnRuleToolsOf(r));
  }
}

// Whether the reader takes this stored rule. The import asks, to drop whole the ones it does not.
export function turnRuleUsable(v: unknown): boolean {
  return readTurnRule(v) !== null;
}

// A stored rule the matcher can run, or null: a rule missing its name or note, or whose pattern would
// be refused on a write, is dropped, since the bag is free-form and a bad row must not stop a turn.
function readTurnRule(v: unknown, compiled = true): TurnReviewRule | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const b = v as Record<string, unknown>;
  const name = str(b.name);
  const note = str(b.note);
  const pattern = typeof b.pattern === "string" ? b.pattern : "";
  if (!name || name.length > TURN_RULE_NAME_MAX) return null;
  if (!note || note.length > TURN_RULE_NOTE_MAX) return null;
  const problem = turnRulePatternProblem(pattern);
  if (problem && (compiled || problem !== "invalid")) return null;
  // A stored entry no rule may carry is no exception: the rule stays and that entry is dropped, which
  // is the closed way to fail. An operator tool's ref stays: the gate takes it only from a call whose
  // result carries that tool's declaration that it acted.
  return {
    name,
    pattern,
    unlessTools: turnRuleToolsOf(b)
      .filter(isTurnRuleNameableTool)
      .filter((_, i) => i < TURN_RULE_TOOLS_MAX),
    note,
  };
}

// The stored rules as the editor shows them: a pattern is not asked to compile HERE. The engine
// that runs the rules is the server's, and a browser that refuses a pattern the server accepts
// would otherwise drop a working rule from the form, and from the next save with it.
export function readStoredTurnRules(v: unknown): TurnReviewRule[] {
  return readTurnRules(v, false);
}

function readTurnRules(v: unknown, compiled = true): TurnReviewRule[] {
  if (!Array.isArray(v)) return [];
  const out: TurnReviewRule[] = [];
  for (const raw of v) {
    const rule = readTurnRule(raw, compiled);
    if (rule) out.push(rule);
    if (out.length >= MAX_TURN_REVIEW_RULES) break;
  }
  return out;
}

function readTurnReview(v: unknown): GuardrailTurnReviewConfig {
  const b = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const d = GUARDRAILS_DEFAULTS.turnReview;
  return {
    enabled: bool(b.enabled, d.enabled),
    action: TURN_REVIEW_ACTIONS.includes(b.action as TurnReviewAction)
      ? (b.action as TurnReviewAction)
      : d.action,
    maxAttempts: clampToRange(
      b.maxAttempts,
      GUARDRAIL_RANGES.turnReviewMaxAttempts,
      d.maxAttempts,
    ),
    fallback: TURN_REVIEW_FALLBACKS.includes(b.fallback as TurnReviewFallback)
      ? (b.fallback as TurnReviewFallback)
      : d.fallback,
    judge: bool(b.judge, d.judge),
    rules: readTurnRules(b.rules),
  };
}

// The keys the reviewer may run on: its own credential's, and the guardrails chat model's (the model
// it inherits from). "" when a credential is not configured or did not resolve.
export interface GroundingReviewerKeys {
  ownKey: string;
  ownBaseUrl: string | null;
  parentKey: string;
  parentBaseUrl: string | null;
}

export type GroundingReviewerModel =
  | {
      runnable: true;
      provider: ModelConfig["provider"];
      model: string;
      baseURL: string | null;
      apiKey: string;
    }
  | {
      runnable: false;
      // `resolveModelOverride`'s refusal, or `credential_not_found` for a key that did not resolve.
      reason: string;
      provider: string;
      model: string;
    };

// The chat model that reviews a turn for grounding, as an override of the guardrails chat model
// (`resolveModelOverride`), exactly as the suggestion reviewer and the choice judge are of the
// agent's: nothing set inherits it whole, its own fields are inherited one by one while the
// destination is the same, a model or key without a provider is refused, and a keyless
// `openai-compatible` endpoint runs on no key at all, never on the guardrails one.
export function resolveGroundingReviewer(
  cfg: GuardrailsConfig,
  keys: GroundingReviewerKeys,
): GroundingReviewerModel {
  const fg = cfg.factualGrounding;
  const r = resolveModelOverride(
    {
      provider: fg.provider,
      model: fg.model,
      credentialRef: fg.credentialRef,
      baseURL: fg.baseURL,
    },
    {
      provider: cfg.provider,
      model: cfg.model,
      baseURL: keys.parentBaseUrl ?? cfg.baseURL,
    },
    { ownCredentialBaseURL: keys.ownBaseUrl },
  );
  if (!r.runnable)
    return {
      runnable: false,
      reason: r.reason ?? "unknown",
      provider: r.provider,
      model: r.model,
    };
  const apiKey =
    r.credential === "own"
      ? keys.ownKey
      : r.credential === "agent"
        ? keys.parentKey
        : "";
  // A key is missing only when a credential was configured and did not resolve. A guardrails model on
  // a keyless OpenAI-compatible endpoint has no key to inherit, and the reviewer that inherits it
  // runs keyless too, as the guardrails model does.
  const keylessParent =
    r.credential === "agent" &&
    !cfg.credentialRef &&
    r.provider === "openai-compatible";
  if (r.credential !== "none" && !apiKey && !keylessParent)
    return {
      runnable: false,
      reason: "credential_not_found",
      provider: r.provider,
      model: r.model,
    };
  return {
    runnable: true,
    provider: r.provider as ModelConfig["provider"],
    model: r.model,
    baseURL: r.baseURL,
    apiKey,
  };
}

export function readGuardrailsConfig(settings: unknown): GuardrailsConfig {
  const s =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).guardrails
      : undefined;
  if (!s || typeof s !== "object") return structuredClone(GUARDRAILS_DEFAULTS);
  const bag = s as Record<string, unknown>;
  const rawProvider = str(bag.provider);
  const provider =
    rawProvider && (MODEL_PROVIDERS as readonly string[]).includes(rawProvider)
      ? (rawProvider as ModelConfig["provider"])
      : GUARDRAILS_DEFAULTS.provider;
  return {
    enabled: bool(bag.enabled, GUARDRAILS_DEFAULTS.enabled),
    classifier: bag.classifier === "decisions" ? "decisions" : "chat",
    decisions: readDecisions(bag.decisions),
    provider,
    // NOTE: an empty model (saved when the operator enables guardrails without opening the provider
    // select) resolves to the provider default the editor displays; sent verbatim, the provider would
    // refuse it and the fail-open guardrail would screen nothing. Unlike the agent's own model (refused
    // empty at save), this is a supporting choice with a shown default, and a save-time refusal would
    // leave every already-saved empty value broken.
    model: str(bag.model) ?? PROVIDER_DEFAULT_MODEL[provider] ?? "",
    credentialRef: str(bag.credentialRef),
    baseURL: str(bag.baseURL),
    competitors: readCompetitors(bag.competitors),
    customPolicy: clipText(str(bag.customPolicy) ?? "", CUSTOM_POLICY_MAX),
    input: readInput(bag.input),
    output: readDirection(bag.output, GUARDRAILS_DEFAULTS.output),
    onFailure: bag.onFailure === "hold" ? "hold" : "pass",
    external: readExternal(bag.external),
    factualGrounding: readGrounding(bag.factualGrounding),
    turnReview: readTurnReview(bag.turnReview),
  };
}
