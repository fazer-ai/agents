import {
  CUSTOM_POLICY_MAX,
  GENERATION_PROMPT_MAX,
  GROUNDING_SCOPE_MAX,
  TEMPLATE_MESSAGE_MAX,
} from "@/modules/agents/text-caps";
import {
  type GroundingKeyEndpoints,
  type GuardrailDirectionConfig,
  type GuardrailsConfig,
  groundingHasSources,
  groundingOnChatEndpoint,
  groundingOnChatKey,
  readGuardrailsConfig,
  readStoredTurnRules,
  resolveGuardrailsChatModel,
  turnReviewJudgeForWrite,
  turnReviewJudges,
  turnRulePatternProblem,
} from "@/modules/guardrails/settings";
import { overrideResolution } from "./modelOverrideForm";

// Whether the tab draws the guardrails chat model's fields (provider, key, model): the chat
// classifier screens on them, and turn review's model reviewer runs on them whichever classifier
// screens (its rules need no model). The one predicate the tab renders by and the editor routes a
// refusal of that key by.
export function guardrailsChatModelShown(
  g: GuardrailsConfig,
  endpoints: GroundingKeyEndpoints = {},
): boolean {
  return (
    g.enabled &&
    (g.classifier !== "decisions" ||
      turnReviewJudges(g) ||
      // Factual grounding runs on these fields too when it inherits them: set to "Same as the
      // guardrails", or on a model of its own on the same provider with no key of its own, which
      // inherits the endpoint even when the parent is keyless and so hands down no key.
      (g.factualGrounding.enabled &&
        (g.factualGrounding.provider === null ||
          groundingOnChatKey(g, endpoints) ||
          groundingOnChatEndpoint(g))))
  );
}

// Whether a rule in the form is one the server would refuse whatever its engine: a missing name
// or note, or a pattern that is empty or too long. A pattern THIS browser cannot compile is not
// one: the server's engine runs the rules and decides on the save, and the field only warns.
const turnRuleIncomplete = (
  r: GuardrailsConfig["turnReview"]["rules"][number],
): boolean => {
  const problem = turnRulePatternProblem(r.pattern);
  return (
    !r.name.trim() || !r.note.trim() || (!!problem && problem !== "invalid")
  );
};

export function turnRulesIncomplete(
  rules: GuardrailsConfig["turnReview"]["rules"],
): boolean {
  return rules.some(turnRuleIncomplete);
}

type TurnRules = GuardrailsConfig["turnReview"]["rules"];

// The last whole version of each rule, by its place in the list: what a rule goes back to when an
// edit that left it incomplete is hidden. Kept by the tab as the form changes (`rememberTurnRules`).
export type LastWholeTurnRules = (TurnRules[number] | undefined)[];

// A rule nobody can vouch for once its fields leave the screen: incomplete, or with a pattern this
// browser cannot compile. On screen that pattern is the server's to judge, and the save says so
// under the field. Hidden, a refusal would hold every save with nothing to fix.
// A pattern equal to the last whole version's is vouched for already (the server stored it, or
// this browser compiled it), so an edit to the rule's other fields stands.
const turnRuleUnsure = (
  r: TurnRules[number],
  whole: TurnRules[number] | undefined,
): boolean =>
  turnRuleIncomplete(r) ||
  (turnRulePatternProblem(r.pattern) === "invalid" &&
    r.pattern !== whole?.pattern);

// The rules as loaded from the server, each its own last whole version: what the server stored it
// accepted, also a pattern this browser cannot compile.
export function storedWholeTurnRules(rules: TurnRules): LastWholeTurnRules {
  return rules.map((r) => (turnRuleIncomplete(r) ? undefined : r));
}

export function rememberTurnRules(
  last: LastWholeTurnRules,
  rules: TurnRules,
): LastWholeTurnRules {
  return rules.map((r, i) => (turnRuleUnsure(r, last[i]) ? last[i] : r));
}

// The form as it stands once the rules' fields leave the screen (turn review or guardrails switched
// off): the save still sends the whole block, so a rule left incomplete or with a pattern the
// browser cannot vouch for, which nobody can see or fix any more and the server would refuse with
// the save of every tab, goes back to its last whole version. A rule that never had one (added
// and not finished) is taken out. A stored rule left as loaded is its own last whole version.
// `server`: the rules whose pattern the server refused on the last save (`refused`, by place) go
// back to the version it holds (`stored`), whatever this browser thinks of the draft: its engine
// is not the one that runs the rules. One the server never held is taken out.
export function withoutIncompleteTurnRules(
  g: GuardrailsConfig,
  last: LastWholeTurnRules = [],
  server: { stored: LastWholeTurnRules; refused: readonly boolean[] } = {
    stored: [],
    refused: [],
  },
): GuardrailsConfig {
  if (
    !g.turnReview.rules.some(
      (r, i) => server.refused[i] || turnRuleUnsure(r, last[i]),
    )
  )
    return g;
  return {
    ...g,
    turnReview: {
      ...g.turnReview,
      rules: g.turnReview.rules.flatMap((r, i) => {
        if (server.refused[i]) {
          const held = server.stored[i];
          return held ? [held] : [];
        }
        if (!turnRuleUnsure(r, last[i])) return [r];
        const whole = last[i];
        return whole ? [whole] : [];
      }),
    },
  };
}

// Whether the playground's "Run guardrails" toggle is usable, by the runtime's own requirements
// (modules/guardrails/gate): a chat model that runs by `resolveGuardrailsChatModel`, or the Decisions
// classifier's credential. Under `hold` a check that cannot run still holds every turn, and the
// turn-review rules, an external check and a grounding reviewer on its own key all act, so each
// needs the switch. A direction switched off is "not-run" at no cost. `credBaseUrls` are the
// endpoints the vault holds on the guardrails and the reviewer's credentials, as at runtime.
export function playgroundGuardrailsUsable(
  g: GuardrailsConfig,
  credBaseUrls: GroundingCredBaseUrls = NO_CRED_BASE_URLS,
): boolean {
  // The editor has the credential's ref, not its key: a configured ref stands for a key, as it
  // does everywhere the editor judges a configuration before the turn resolves it.
  const chatRuns = resolveGuardrailsChatModel(
    g,
    g.credentialRef ?? "",
    credBaseUrls.guardrails,
  ).runnable;
  return (
    g.enabled &&
    ((g.classifier === "decisions" ? !!g.decisions.credentialRef : chatRuns) ||
      g.onFailure === "hold" ||
      !!g.external.url ||
      (turnReviewJudges(g) && chatRuns) ||
      (g.turnReview.enabled && g.turnReview.rules.length > 0) ||
      (g.factualGrounding.enabled &&
        groundingHasSources(g.factualGrounding) &&
        groundingReviewerCalls(g, credBaseUrls)))
  );
}

// Whether the reviewer can call out: its override of the guardrails chat model resolves, with a key
// to run on (its own, the guardrails one at the same destination) or none needed (a keyless
// OpenAI-compatible endpoint). The same resolution the runtime makes.
export interface GroundingCredBaseUrls {
  guardrails: string | null;
  grounding: string | null;
}

const NO_CRED_BASE_URLS: GroundingCredBaseUrls = {
  guardrails: null,
  grounding: null,
};

function groundingReviewerCalls(
  g: GuardrailsConfig,
  credBaseUrls: GroundingCredBaseUrls,
): boolean {
  const fg = g.factualGrounding;
  const r = overrideResolution(
    {
      provider: fg.provider ?? "",
      model: fg.model,
      credentialRef: fg.credentialRef ?? "",
      baseURL: fg.baseURL ?? "",
    },
    {
      provider: g.provider,
      credentialRef: g.credentialRef ?? "",
      baseURL: credBaseUrls.guardrails ?? g.baseURL ?? "",
    },
    credBaseUrls.grounding,
  );
  if (!r.runnable) return false;
  // Inheriting the guardrails key needs one, unless that model is a keyless OpenAI-compatible
  // endpoint (resolveGroundingReviewer).
  return r.credential === "agent"
    ? !!g.credentialRef || r.provider === "openai-compatible"
    : true;
}

// The agent editor's view of the stored `guardrails` block: the runtime reader, with the capped
// prose put back the way it is stored. The reader clips over-cap prose (a legacy or REST row) for
// the analysis prompt; hydrating the editor with the clipped text would show a clean counter while
// every save is refused on that field. Only values actually over the cap are restored: below it the
// reader's text is kept, since the raw value wholesale would un-trim every ordinary field.
function raw(stored: unknown, read: string, max: number): string {
  return typeof stored === "string" && stored.length > max ? stored : read;
}

function direction<D extends GuardrailDirectionConfig>(
  stored: unknown,
  read: D,
): D {
  const bag =
    stored && typeof stored === "object"
      ? (stored as Record<string, unknown>)
      : {};
  return {
    ...read,
    templateMessage: raw(
      bag.templateMessage,
      read.templateMessage,
      TEMPLATE_MESSAGE_MAX,
    ),
    generationPrompt: raw(
      bag.generationPrompt,
      read.generationPrompt,
      GENERATION_PROMPT_MAX,
    ),
    handoffMessage: raw(
      bag.handoffMessage,
      read.handoffMessage,
      TEMPLATE_MESSAGE_MAX,
    ),
  };
}

const SWITCHED_ON = { guardrails: { turnReview: { enabled: true } } };

export function readGuardrailsFormState(settings: unknown): GuardrailsConfig {
  const read = readGuardrailsConfig(settings);
  // NOTE: drawn as the server would store it if the person switched the review on and saved: off for a
  // block not stored on, so switching it on here starts from the rules alone, as any other write does.
  read.turnReview.judge =
    turnReviewJudgeForWrite(SWITCHED_ON, settings) ?? read.turnReview.judge;
  const block =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).guardrails
      : undefined;
  if (!block || typeof block !== "object") return read;
  const bag = block as Record<string, unknown>;
  const review = bag.turnReview;
  return {
    ...read,
    turnReview: {
      ...read.turnReview,
      rules: readStoredTurnRules(
        review && typeof review === "object"
          ? (review as Record<string, unknown>).rules
          : undefined,
      ),
    },
    customPolicy: raw(bag.customPolicy, read.customPolicy, CUSTOM_POLICY_MAX),
    factualGrounding: {
      ...read.factualGrounding,
      scopeGuidance: raw(
        (bag.factualGrounding as Record<string, unknown> | undefined)
          ?.scopeGuidance,
        read.factualGrounding.scopeGuidance,
        GROUNDING_SCOPE_MAX,
      ),
    },
    input: direction(bag.input, read.input),
    output: direction(bag.output, read.output),
  };
}

// The server's refusals of rule patterns, held by ROW and not by place: `ids` names each row of
// the draft, in order, and `refused` keeps what the server said of a row and the pattern it said
// it of. Kept beside the draft, by whoever owns it, so it outlives the tab that draws the rules.
export interface TurnRuleRefusals {
  seq: number;
  ids: number[];
  refused: Map<number, { pattern: string; message: string }>;
}
export const noTurnRuleRefusals = (): TurnRuleRefusals => ({
  seq: 0,
  ids: [],
  refused: new Map(),
});
