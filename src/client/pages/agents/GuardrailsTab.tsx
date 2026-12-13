import {
  FileSearch,
  ListChecks,
  MessageCircle,
  Plus,
  Send,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Webhook,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ComboBox,
  type ComboItem,
  CredentialPicker,
  FormField,
  Input,
  ModelPicker,
  NumberInput,
  Select,
  SwitchField,
  Textarea,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { credentialCompat } from "@/client/lib/credentialCompat";
import { nativeToolMeta } from "@/client/lib/nativeTools";
import { providerLabel } from "@/client/lib/providerLabels";
import { toolpackToolMeta } from "@/client/lib/toolpackTools";
import { isValidHttpUrl } from "@/client/lib/validation";
import {
  MODEL_PROVIDERS,
  PROVIDERS_HONORING_BASE_URL,
} from "@/graph/model-config";
import { PROVIDER_DEFAULT_MODEL } from "@/graph/model-defaults";
import { isNativeToolName } from "@/graph/tools/catalog";
import { inRange } from "@/lib/number-range";
import { DEFAULT_MAX_TOOL_CALLS } from "@/modules/agents/limits";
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
import type {
  GuardrailAction,
  GuardrailChecks,
  GuardrailClassifier,
  GuardrailFailureMode,
  GuardrailsConfig,
  GuardrailThresholdKey,
} from "@/modules/guardrails/settings";
import {
  GROUNDING_ACTIONS,
  GROUNDING_DEFAULT_SCOPE,
  type GroundingAction,
  guardrailsScreen,
  guardrailsUseModel,
  MAX_REFERENCE_KNOWLEDGE_BASES,
  MAX_SOURCE_TOOLS,
  MAX_TURN_REVIEW_RULES,
  readCompetitors,
  TURN_REVIEW_ACTIONS,
  TURN_REVIEW_FALLBACKS,
  TURN_RULE_EXCUSING_TOOLS,
  TURN_RULE_NAME_MAX,
  TURN_RULE_NOTE_MAX,
  TURN_RULE_PATTERN_MAX,
  type TurnReviewAction,
  type TurnReviewFallback,
  type TurnReviewRule,
  turnRulePatternProblem,
} from "@/modules/guardrails/settings";
import { FieldSize } from "./CallFloor";
import { ExternalCheckContract } from "./ExternalCheckContract";
import {
  guardrailsChatModelShown,
  type LastWholeTurnRules,
  noTurnRuleRefusals,
  rememberTurnRules,
  storedWholeTurnRules,
  type TurnRuleRefusals,
  turnRulesIncomplete,
  withoutIncompleteTurnRules,
} from "./guardrailsFormState";
import { ManagedKnowledgeBaseCards } from "./KnowledgeBaseCards";
import {
  ModelOverrideFields,
  type ModelOverrideForm,
} from "./ModelOverrideFields";
import {
  type AgentModelSource,
  overrideBaseUrlInvalid,
  overrideBaseUrlUnsupported,
} from "./modelOverrideForm";
import { Section, SectionNav } from "./SectionNav";
import { TabActionBar } from "./TabActionBar";
import type { GuardrailsRefusals, ToolCatalog } from "./types";

// Agent editor "Guardrails" tab: input/output moderation (agent.settings.guardrails). Own Save +
// dirty tracking (its own SECTION_KEY). A dedicated LLM screens the customer message (input) and/or
// the agent reply (output); on a violation the configured per-direction action fires. The form state
// IS the config shape (GuardrailsConfig) — no separate form model needed.

interface GuardrailsTabProps {
  // The saved agent's id, to offer its tools as factual-grounding sources; empty for an unsaved one.
  agentId: string;
  guardrails: GuardrailsConfig;
  setGuardrails: React.Dispatch<React.SetStateAction<GuardrailsConfig>>;
  // The refused input this tab draws, if the standing refusal is about one of them. Read in
  // AgentEditorPage and passed as answers -- see the note on the type.
  refusals: GuardrailsRefusals;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  // The endpoints the guardrails chat model's credential and the grounding reviewer's credential
  // carry, which outrank the typed fields; null when they carry none.
  guardrailsCredBaseUrl?: string | null;
  groundingCredBaseUrl?: string | null;
  // The tenant's knowledge bases, offered as the reviewer's reference bases (undefined while they
  // load), and how to reload them after one is created or edited from its card.
  knowledgeBases?: ToolCatalog["knowledgeBases"];
  onCatalogChange?: () => void | Promise<void>;
  // The agent's tool calls per turn as the form holds them (Behavior tab, `limits.maxToolCalls`):
  // the ceiling of the factual-grounding rewrite's cap, which spends calls from the same budget.
  maxToolCalls?: number;
  // The last whole version of each turn review rule, kept by the owner of the draft so it lives as
  // long as the draft does. Without it the tab keeps its own, which a tab switch loses.
  wholeRules?: React.MutableRefObject<LastWholeTurnRules>;
  // The version of each rule the server holds, by place, kept by the same owner: what a rule
  // whose pattern the server refused goes back to when its fields leave the screen.
  storedRules?: React.MutableRefObject<LastWholeTurnRules>;
  // The chat model's last http(s) endpoint, kept by whoever owns the draft so it outlives the tab.
  goodBaseUrl?: React.MutableRefObject<string | null>;
  // The chat model's endpoint as the server holds it, beside the draft it belongs to.
  storedBaseUrl?: React.MutableRefObject<string | null>;
  // The server's refusals of rule patterns by row, kept by the same owner for the same reason.
  ruleRefusals?: React.MutableRefObject<TurnRuleRefusals>;
}

// Product names, the same in every language (as on the Classifier card, DecisionsFields).
const DECISION_PROVIDER_NAMES: Record<DecisionProvider, string> = {
  openai: "OpenAI Decisions",
  typesafe: "TypeSafe (Jev)",
};

const ACTIONS: GuardrailAction[] = [
  "template",
  "generated",
  "silent",
  "handoff",
  "observe",
];

// A threshold field. Its text is the tab's draft for that check, shared by every field drawing the
// same threshold (a check on in both directions shows two), so typing in one shows in the other
// keystroke by keystroke: "0." is kept as typed, a value out of 0..1 is shown clamped as soon as it is
// typed, and leaving the field draws it again from the form, so what is shown is what will be saved.
function ThresholdInput({
  text,
  onType,
  onLeave,
  label,
  testId,
}: {
  text: string;
  onType: (raw: string) => void;
  onLeave: () => void;
  label: string;
  testId: string;
}) {
  return (
    <NumberInput
      range={GUARDRAIL_RANGES.threshold}
      step={0.05}
      optional
      value={text}
      onChange={(e) => onType(e.target.value)}
      onBlur={onLeave}
      aria-label={label}
      data-testid={testId}
    />
  );
}

// The agent's tool names, as a playground turn would have them, for the source picker. Best-effort:
// a failed load leaves the list empty and the names already saved still show.
// The saved agent's tools by name: `sources`, the ones the factual-grounding reviewer can read, and
// `all`, every tool it is granted, which a turn review rule's picker offers first.
function useAgentToolNames(
  agentId: string,
  wanted: boolean,
): { sources: string[]; all: string[] } {
  const [names, setNames] = useState<{ sources: string[]; all: string[] }>({
    sources: [],
    all: [],
  });
  useEffect(() => {
    if (!wanted || !/^\d+$/.test(agentId)) return;
    let live = true;
    api.api.v1
      .agents({ id: agentId })
      .playground.tools.get()
      .then(({ data }) => {
        // NOTE: the conversation natives (labels, notes, hand-over) act on the conversation and
        // return no facts, so they are not offered as sources.
        if (live && data)
          setNames({
            sources: data.tools
              .filter((tl) => tl.category !== "native")
              .map((tl) => tl.name),
            all: data.tools.map((tl) => tl.name),
          });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [agentId, wanted]);
  return names;
}

// The account's HTTP tools, the operator's own tools a turn review rule may name, each by the ref a
// rule stores (`http:<id>`), the label the tools screen gives it and whether it declares when it
// acted (`actedWhen`). null while the list loads, so a rule's chip is not called deleted before it
// arrives, and "error" when it could not be read.
type OperatorTool = {
  ref: string;
  name: string;
  label: string;
  declared: boolean;
};
function useOperatorTools(wanted: boolean): OperatorTool[] | null | "error" {
  const [tools, setTools] = useState<OperatorTool[] | null | "error">(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    api.api.v1.tools
      .get()
      .then(({ data }) => {
        if (!live) return;
        setTools(
          data
            ? data.tools.map((tl) => ({
                ref: `http:${tl.id}`,
                name: tl.name,
                label: tl.label,
                declared: tl.actedWhen !== null,
              }))
            : "error",
        );
      })
      .catch(() => {
        if (live) setTools("error");
      });
    return () => {
      live = false;
    };
  }, [wanted]);
  return tools;
}

// The shared fields' blank strings back to the stored block's nulls.
function groundingFromForm(
  o: ModelOverrideForm,
): Pick<
  GuardrailsConfig["factualGrounding"],
  "provider" | "model" | "credentialRef" | "baseURL"
> {
  return {
    provider: (o.provider ||
      null) as GuardrailsConfig["factualGrounding"]["provider"],
    model: o.model,
    credentialRef: o.credentialRef || null,
    baseURL: o.baseURL || null,
  };
}

export function GuardrailsTab({
  agentId,
  guardrails: g,
  setGuardrails: setG,
  refusals,
  dirty,
  saving,
  onSave,
  onDiscard,
  guardrailsCredBaseUrl = null,
  groundingCredBaseUrl = null,
  knowledgeBases,
  onCatalogChange = () => {},
  maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
  wholeRules,
  storedRules,
  goodBaseUrl,
  storedBaseUrl,
  ruleRefusals,
}: GuardrailsTabProps) {
  const { t } = useTranslation();
  // The rewrite's cap stops at the agent's turn limit, as the write boundary does
  // (assertSettingsReviseToolCalls); the schema's own range is the outer fence.
  const reviseCallsRange = {
    ...GUARDRAIL_RANGES.reviseMaxToolCalls,
    max: Math.min(GUARDRAIL_RANGES.reviseMaxToolCalls.max, maxToolCalls),
  };

  const sections = [
    {
      id: "gr-model",
      icon: ShieldCheck,
      label: t("editor.guardrails.navModel", "Model"),
    },
    {
      id: "gr-input",
      icon: MessageCircle,
      label: t("editor.guardrails.navInput", "Input"),
    },
    {
      id: "gr-output",
      icon: Send,
      label: t("editor.guardrails.navOutput", "Output"),
    },
    {
      id: "gr-policy",
      icon: TriangleAlert,
      label: t("editor.guardrails.navPolicy", "Policy"),
    },
    {
      id: "gr-grounding",
      icon: FileSearch,
      label: t("editor.guardrails.navGrounding", "Factual grounding"),
    },
    {
      id: "gr-turn-review",
      icon: ListChecks,
      label: t("editor.guardrails.navTurnReview", "Turn review"),
    },
    {
      id: "gr-external",
      icon: Webhook,
      label: t("editor.guardrails.navExternal", "External check"),
    },
  ];
  const fg = g.factualGrounding;
  const setGrounding = (patch: Partial<GuardrailsConfig["factualGrounding"]>) =>
    setG((s) => ({
      ...s,
      factualGrounding: { ...s.factualGrounding, ...patch },
    }));
  const tr = g.turnReview;
  const setTurnReview = (patch: Partial<GuardrailsConfig["turnReview"]>) =>
    setG((s) => ({ ...s, turnReview: { ...s.turnReview, ...patch } }));
  const agentTools = useAgentToolNames(
    agentId,
    g.enabled && (fg.enabled || tr.enabled),
  );
  const toolNames = agentTools.sources;
  const operatorTools = useOperatorTools(g.enabled && tr.enabled);
  const accountTools = Array.isArray(operatorTools) ? operatorTools : [];
  // What a rule's tool picker offers: every product tool a rule may name, the agent's own first, each
  // by the name the tools screen gives it, then the account's tools that declare when they acted, by
  // ref. A ref a rule already carries that is not offered (its tool switched off or deleted) is named
  // on its chip and not offered, once the list says which.
  const ownToolItems: ComboItem[] = accountTools
    .filter((tl) => tl.declared)
    .map((tl) => ({
      id: tl.ref,
      label: tl.label,
      group: "own",
      hint: agentTools.all.includes(tl.name)
        ? t("editor.guardrails.turnRuleToolGranted", "this agent has it")
        : "",
    }));
  const staleToolItems: ComboItem[] = tr.rules
    .flatMap((r) => r.unlessTools)
    .filter(
      (n, i, all) =>
        all.indexOf(n) === i &&
        !TURN_RULE_EXCUSING_TOOLS.includes(n) &&
        !ownToolItems.some((it) => it.id === n),
    )
    .map((n) => {
      const tool = accountTools.find((tl) => tl.ref === n);
      return {
        id: n,
        unlisted: true,
        label:
          tool?.label ??
          (operatorTools === null
            ? "…"
            : t("editor.guardrails.turnRuleToolUnknown", "Unknown tool")),
        note:
          operatorTools === null
            ? undefined
            : operatorTools === "error"
              ? t(
                  "editor.guardrails.turnRuleToolsUnavailable",
                  "could not load your tools",
                )
              : tool
                ? t(
                    "editor.guardrails.turnRuleToolStale",
                    "does not say when it acted",
                  )
                : t("editor.guardrails.turnRuleToolDeleted", "tool deleted"),
      };
    });
  const ruleToolGroups = [
    {
      id: "own",
      label: t("editor.guardrails.turnRuleOwnTools", "Your tools"),
      empty:
        operatorTools === "error"
          ? t(
              "editor.guardrails.turnRuleOwnToolsError",
              "Your tools could not be loaded. Reopen this tab to try again.",
            )
          : operatorTools === null
            ? t("editor.guardrails.turnRuleOwnToolsLoading", "Loading…")
            : t(
                "editor.guardrails.turnRuleOwnToolsEmpty",
                "None of your tools says when it acted. Set that up in the tool's editor.",
              ),
    },
  ];
  const ruleToolItems: ComboItem[] = [
    ...TURN_RULE_EXCUSING_TOOLS.filter((n) => agentTools.all.includes(n)),
    ...TURN_RULE_EXCUSING_TOOLS.filter((n) => !agentTools.all.includes(n)),
  ].map((name) => ({
    id: name,
    label: isNativeToolName(name)
      ? nativeToolMeta(name, t).label
      : toolpackToolMeta(name, t).label,
    hint: agentTools.all.includes(name)
      ? t("editor.guardrails.turnRuleToolGranted", "this agent has it")
      : "",
  }));
  ruleToolItems.push(...ownToolItems, ...staleToolItems);
  const setRule = (index: number, patch: Partial<TurnReviewRule>) =>
    setTurnReview({
      rules: tr.rules.map((r, i) => (i === index ? { ...r, ...patch } : r)),
    });
  // The last whole version of each rule, by place: what an edit left incomplete goes back to when
  // its fields leave the screen. Followed on every render, so a form replaced from outside (a
  // discard, a reload) is followed too. Removing a rule takes its place out first. The editor
  // holds it beside the draft, since this tab unmounts on a tab switch and the draft does not.
  const ownWholeRules = useRef<LastWholeTurnRules>(
    storedWholeTurnRules(tr.rules),
  );
  const lastWholeRules = wholeRules ?? ownWholeRules;
  lastWholeRules.current = rememberTurnRules(lastWholeRules.current, tr.rules);
  const ownStoredRules = useRef<LastWholeTurnRules>(
    storedWholeTurnRules(tr.rules),
  );
  const serverRules = storedRules ?? ownStoredRules;
  // The server's refusal of a pattern, held by the ROW it was said of. The editor names it by the
  // rule's place (`rules.N.pattern`), and a rule removed above moves every place after it: the
  // refusal follows its row, until the pattern is edited or the form is saved or discarded.
  const ownRuleRefusals = useRef<TurnRuleRefusals>(noTurnRuleRefusals());
  const rows = (ruleRefusals ?? ownRuleRefusals).current;
  while (rows.ids.length < tr.rules.length) rows.ids.push(rows.seq++);
  rows.ids.length = tr.rules.length;
  if (!dirty) rows.refused.clear();
  refusals.turnRulePatterns.forEach((message, i) => {
    const row = rows.ids[i];
    const pattern = tr.rules[i]?.pattern;
    if (message && row !== undefined && pattern !== undefined)
      rows.refused.set(row, { pattern, message });
  });
  const patternRefusal = (i: number): string | null => {
    const held = rows.refused.get(rows.ids[i] ?? -1);
    return held && held.pattern === tr.rules[i]?.pattern ? held.message : null;
  };
  // The rules as they stand once their fields are hidden (`withoutIncompleteTurnRules`), with
  // the ones whose pattern the server refused.
  const hidingRules = (next: GuardrailsConfig) =>
    withoutIncompleteTurnRules(next, lastWholeRules.current, {
      stored: serverRules.current,
      refused: tr.rules.map((_r, i) => patternRefusal(i) !== null),
    });
  const rulesFull = tr.rules.length >= MAX_TURN_REVIEW_RULES;
  const rulesShown = g.enabled && tr.enabled;
  // A rule missing a field or with a pattern that does not compile holds the save, as the server
  // would refuse it: each field says what is wrong under it.
  const rulesBlockSave = rulesShown && turnRulesIncomplete(tr.rules);
  // The reviewer's model, an override of the guardrails chat model drawn by the shared fields. The
  // stored block spells "unset" as null; the fields spell it as a blank string.
  const groundingOverride: ModelOverrideForm = {
    provider: fg.provider ?? "",
    model: fg.model,
    credentialRef: fg.credentialRef ?? "",
    baseURL: fg.baseURL ?? "",
  };
  const guardrailsModel: AgentModelSource = {
    provider: g.provider,
    credentialRef: g.credentialRef ?? "",
    baseURL: guardrailsCredBaseUrl ?? g.baseURL ?? "",
  };
  const groundingShown = g.enabled && fg.enabled;
  const groundingBlocksSave =
    overrideBaseUrlInvalid(
      groundingOverride,
      guardrailsModel,
      groundingCredBaseUrl,
      groundingShown,
    ) ||
    overrideBaseUrlUnsupported(
      groundingOverride,
      guardrailsModel,
      groundingCredBaseUrl,
      groundingShown,
    );
  const chatShown = guardrailsChatModelShown(g, {
    parent: guardrailsCredBaseUrl,
    own: groundingCredBaseUrl,
  });
  // Only an adapter that sends a base URL dials the credential's endpoint: elsewhere the field says
  // it is not sent, and the model list does not ask it.
  const chatHonorsBaseUrl = (
    PROVIDERS_HONORING_BASE_URL as readonly string[]
  ).includes(g.provider);
  const chatCredEndpoint = chatHonorsBaseUrl ? guardrailsCredBaseUrl : null;
  // A typed endpoint that is not http(s) holds the save, which the server would refuse. It stays
  // editable under its error even while a credential's endpoint takes over, so it is never hidden.
  const chatBaseUrl = (g.baseURL ?? "").trim();
  const chatBaseUrlBad = chatBaseUrl !== "" && !isValidHttpUrl(chatBaseUrl);
  const chatBaseUrlInvalid = chatShown && chatBaseUrlBad;
  // While the operator is in the field, a correction is a draft: it locks under the credential's
  // endpoint only once they leave it, never at the first prefix that parses (`https://g`).
  const [editingBaseUrl, setEditingBaseUrl] = useState(false);
  const chatBaseUrlLocked =
    !!guardrailsCredBaseUrl && !chatBaseUrlInvalid && !editingBaseUrl;
  // A URL stored before the http(s) check keeps its error but not the save, which the server takes
  // back unchanged (padding aside, as it compares): only a value the operator typed holds it.
  const ownStoredBaseUrl = useRef(g.baseURL);
  const chatBaseUrlChanged =
    chatBaseUrl !== ((storedBaseUrl ?? ownStoredBaseUrl).current ?? "").trim();
  // The endpoint the field goes back to when it leaves the screen with a draft the server would
  // refuse: the stored one, or the last http(s) one the operator left the field with (a prefix
  // that parses while typing, `https://j`, is not one).
  // A value the server refuses is a bad one it does not hold already: a stored legacy URL put back
  // is accepted, and is what the field leaves behind.
  const chatBaseUrlRefused = chatBaseUrlBad && chatBaseUrlChanged;
  const ownGoodBaseUrl = useRef(g.baseURL);
  const lastGoodBaseUrl = goodBaseUrl ?? ownGoodBaseUrl;
  if (!chatBaseUrlRefused && !editingBaseUrl)
    lastGoodBaseUrl.current = g.baseURL;
  useEffect(() => {
    if (
      !chatShown &&
      chatBaseUrlRefused &&
      g.baseURL !== lastGoodBaseUrl.current
    )
      setG((s) => ({ ...s, baseURL: lastGoodBaseUrl.current }));
  }, [chatShown, chatBaseUrlRefused, g.baseURL, setG, lastGoodBaseUrl]);
  // Every name the picker draws: the agent's tools, then any saved name the agent no longer offers.
  const sourceChoices = [
    ...toolNames,
    ...fg.sourceTools.filter((n) => !toolNames.includes(n)),
  ];
  const [extraSource, setExtraSource] = useState("");
  // The window as typed while it is not a whole number in range; the form keeps its last valid value.
  const [groundingContextDraft, setGroundingContextDraft] = useState<
    string | null
  >(null);
  // The rewrite's cap as typed, kept the same way as the window above.
  const [groundingReviseCallsDraft, setGroundingReviseCallsDraft] = useState<
    string | null
  >(null);
  // At the schema's limit a new source is refused here, so the save never fails on it; taking one out
  // always works.
  const sourcesFull = fg.sourceTools.length >= MAX_SOURCE_TOOLS;
  const toggleSource = (name: string, on: boolean) => {
    if (on && sourcesFull && !fg.sourceTools.includes(name)) return;
    setGrounding({
      sourceTools: on
        ? [...fg.sourceTools.filter((n) => n !== name), name]
        : fg.sourceTools.filter((n) => n !== name),
    });
  };
  const addExtraSource = () => {
    const name = extraSource.trim();
    if (!name || sourcesFull) return;
    toggleSource(name, true);
    setExtraSource("");
  };
  // A picked base deleted since has no card to take it out with, so any pick drops it, and a line
  // below the cards offers to drop it on its own. Asked only once the tenant's bases have loaded.
  const knownBases = knowledgeBases
    ? new Set(knowledgeBases.map((b) => b.id))
    : null;
  const liveReference = knownBases
    ? fg.referenceKnowledgeBaseIds.filter((id) => knownBases.has(id))
    : fg.referenceKnowledgeBaseIds;
  const staleReference =
    fg.referenceKnowledgeBaseIds.length - liveReference.length;
  const referenceIds = new Set(liveReference);
  const toggleReference = (id: string) => {
    if (referenceIds.has(id))
      setGrounding({
        referenceKnowledgeBaseIds: liveReference.filter((k) => k !== id),
      });
    else if (liveReference.length < MAX_REFERENCE_KNOWLEDGE_BASES)
      setGrounding({ referenceKnowledgeBaseIds: [...liveReference, id] });
  };
  const groundingActionLabel = (a: GroundingAction) =>
    a === "observe"
      ? t(
          "editor.guardrails.groundingActionObserve",
          "Only record it (the reply goes out as written)",
        )
      : a === "revise"
        ? t(
            "editor.guardrails.groundingActionRevise",
            "Ask the agent to correct the reply, consulting the sources if needed",
          )
        : a === "template"
          ? t(
              "editor.guardrails.groundingActionTemplate",
              "Reply with the Output template message",
            )
          : t(
              "editor.guardrails.groundingActionHandoff",
              "Hand the conversation to the team",
            );
  const setExternal = (patch: Partial<GuardrailsConfig["external"]>) =>
    setG((s) => ({ ...s, external: { ...s.external, ...patch } }));

  const setDir = (
    dir: "input" | "output",
    patch: Partial<GuardrailsConfig["input"]>,
  ) => setG((s) => ({ ...s, [dir]: { ...s[dir], ...patch } }));
  const setCheck = (
    dir: "input" | "output",
    key: keyof GuardrailChecks,
    v: boolean,
  ) =>
    setG((s) => ({
      ...s,
      [dir]: { ...s[dir], checks: { ...s[dir].checks, [key]: v } },
    }));

  const byClassifier = g.classifier === "decisions";
  // Switching to a classification API takes `generated` off both directions, since no model writes
  // the replacement there: the screen shows the action that will run instead of saving one the
  // server refuses. Switching back leaves the template, and `generated` can be picked again.
  const setClassifier = (classifier: GuardrailClassifier) =>
    setG((s) => ({
      ...s,
      classifier,
      ...(classifier === "decisions"
        ? {
            input:
              s.input.action === "generated"
                ? { ...s.input, action: "template" }
                : s.input,
            output:
              s.output.action === "generated"
                ? { ...s.output, action: "template" }
                : s.output,
          }
        : {}),
    }));
  const setDecisions = (patch: Partial<GuardrailsConfig["decisions"]>) =>
    setG((s) => ({ ...s, decisions: { ...s.decisions, ...patch } }));
  // Typed text per threshold, while a field for it is being edited: one draft per check, so the
  // check's field in Input and its field in Output always show the same text.
  const [thresholdDrafts, setThresholdDrafts] = useState<
    Partial<Record<GuardrailThresholdKey, string>>
  >({});
  const typeThreshold = (key: GuardrailThresholdKey, raw: string) => {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n)) {
      setThresholdDrafts((d) => ({ ...d, [key]: raw }));
      return;
    }
    const clamped = Math.min(Math.max(n, 0), 1);
    setThresholdDrafts((d) => ({
      ...d,
      [key]: clamped === n ? raw : String(clamped),
    }));
    setG((s) => ({
      ...s,
      decisions: {
        ...s.decisions,
        thresholds: { ...s.decisions.thresholds, [key]: clamped },
      },
    }));
  };
  const leaveThreshold = (key: GuardrailThresholdKey) =>
    setThresholdDrafts(({ [key]: _left, ...rest }) => rest);
  // The context window as typed, when it is not a whole number in range: the form keeps its last valid
  // value and the field shows the text out of range. The draft belongs to the input block it was typed
  // over, so any other change to that block (a discard, a reload, another field) shows the form again.
  const [contextDraft, setContextDraft] = useState<{
    raw: string;
    over: GuardrailsConfig["input"];
  } | null>(null);
  const typeContext = (raw: string) => {
    if (
      raw.trim() !== "" &&
      inRange(Number(raw), GUARDRAIL_RANGES.contextMessages)
    ) {
      setContextDraft(null);
      setG((s) => ({
        ...s,
        input: { ...s.input, contextMessages: Number(raw) },
      }));
    } else setContextDraft({ raw, over: g.input });
  };
  const contextText =
    contextDraft && contextDraft.over === g.input
      ? contextDraft.raw
      : String(g.input.contextMessages);
  const checkLabel = (k: keyof GuardrailChecks) =>
    ({
      toxicity: t("editor.guardrails.checkToxicity", "Toxicity / abuse"),
      unsafeContent: t("editor.guardrails.checkUnsafe", "Unsafe content"),
      competitorMentions: t(
        "editor.guardrails.checkCompetitors",
        "Competitor mentions",
      ),
      promptAdherence: t(
        "editor.guardrails.checkAdherence",
        "Adherence to the agent's instructions",
      ),
      answerRelevance: t(
        "editor.guardrails.checkRelevance",
        "The reply answers what the customer asked",
      ),
    })[k];
  const thresholdInput = (key: GuardrailThresholdKey, label: string) => (
    <ThresholdInput
      text={thresholdDrafts[key] ?? String(g.decisions.thresholds[key])}
      onType={(raw) => typeThreshold(key, raw)}
      onLeave={() => leaveThreshold(key)}
      label={label}
      testId={`gr-threshold-${key}`}
    />
  );

  const actionLabel = (a: GuardrailAction) =>
    a === "template"
      ? t("editor.guardrails.actionTemplate", "Reply with a template message")
      : a === "generated"
        ? t(
            "editor.guardrails.actionGenerated",
            "Reply with a guardrails-generated message",
          )
        : a === "handoff"
          ? t(
              "editor.guardrails.actionHandoff",
              "Hand the conversation to the team",
            )
          : a === "observe"
            ? t(
                "editor.guardrails.actionObserve",
                "Only record it (the conversation is not changed)",
              )
            : t(
                "editor.guardrails.actionSilent",
                "Send nothing (leave the customer without a reply)",
              );

  // A check's switch, and beside it the check's threshold when a classification API judges and the
  // check is on in this direction. The threshold belongs to the check, not to the direction: a check
  // on in both directions draws the same value twice, and editing either edits both.
  const checkRow = (
    dir: "input" | "output",
    key: keyof GuardrailChecks,
    help?: string,
  ) => {
    const on = g[dir].checks[key];
    return (
      <div className="flex items-center gap-3">
        <div className="min-w-0 grow">
          <SwitchField
            checked={on}
            onCheckedChange={(v) => setCheck(dir, key, v)}
            label={checkLabel(key)}
            help={help}
          />
        </div>
        {byClassifier && on && (
          <div className="w-24 shrink-0">
            {thresholdInput(
              key,
              t("editor.guardrails.checkThreshold", "Threshold: {{check}}", {
                check: checkLabel(key),
              }),
            )}
          </div>
        )}
      </div>
    );
  };

  const renderDirection = (dir: "input" | "output") => {
    const d = g[dir];
    return (
      <>
        <SwitchField
          checked={d.enabled}
          onCheckedChange={(v) => setDir(dir, { enabled: v })}
          label={t("editor.guardrails.directionEnabled", "Enable")}
        />
        {d.enabled && (
          <FormField
            label={t("editor.guardrails.checks", "Checks")}
            description={
              byClassifier
                ? t(
                    "editor.guardrails.thresholdsHint",
                    "The number beside each check is its threshold, from 0 to 1: the check trips when the API's probability reaches it. Lower blocks more; higher lets more through.",
                  )
                : undefined
            }
            group
          >
            <div className="flex flex-col gap-2">
              {checkRow(dir, "toxicity")}
              {checkRow(dir, "unsafeContent")}
              {checkRow(dir, "competitorMentions")}
              {dir === "output" && (
                <>
                  {checkRow(dir, "promptAdherence")}
                  {checkRow(
                    dir,
                    "answerRelevance",
                    t(
                      "editor.guardrails.checkRelevanceHelp",
                      "This check determines whether the agent's reply addresses the customer's message.\n\nIf it fails, the configured action always uses the prepared message. The model does not write a replacement reply.\n\nIt is off by default because short messages such as “yes” can cause false failures. When another check is active, each reply makes two separately billed model requests.",
                    ),
                  )}
                </>
              )}
            </div>
          </FormField>
        )}
        {dir === "input" && d.enabled && (
          <FormField
            label={t(
              "editor.guardrails.contextMessages",
              "Conversation context",
            )}
            description={t(
              "editor.guardrails.contextMessagesHint",
              "How many earlier messages the check reads to understand the customer's message. Only the customer's message is judged. 0 reads it alone. 0-20.",
            )}
            help={t(
              "editor.guardrails.contextMessagesHelp",
              "A short reply such as “yes, the VIP one, how?” can read as something else on its own. With the question it answers beside it, its meaning is plain.\n\nThe earlier messages are context only: they never trip a check themselves, and a message a check stopped is not among them.\n\nEach message read adds a little to the cost of every screening. Agents created before this setting existed start at 0, which is how they were screened until then.",
            )}
          >
            <NumberInput
              range={GUARDRAIL_RANGES.contextMessages}
              value={contextText}
              onChange={(e) => typeContext(e.target.value)}
              data-testid="gr-context-messages"
            />
          </FormField>
        )}
        {/* The action and its messages are also what the external check's block and a held failure
            use, so they stay editable while it is configured, built-in screening on or off. */}
        {(d.enabled || (dir === "output" && !!g.external.url)) && (
          <>
            <FormField
              label={t("editor.guardrails.action", "On violation")}
              description={
                d.action === "observe"
                  ? t(
                      "editor.guardrails.actionObserveHint",
                      'Only records the trip in the Logs; the conversation goes on as if the check had passed. The rationale is logged only with "Log the values sent to tools" on, in Behavior.',
                    )
                  : t(
                      "editor.guardrails.actionHint",
                      "What to do when a check trips.",
                    )
              }
            >
              <Select
                value={d.action}
                onChange={(e) =>
                  setDir(dir, { action: e.target.value as GuardrailAction })
                }
              >
                {ACTIONS.map((a) => (
                  <option
                    key={a}
                    value={a}
                    disabled={a === "generated" && byClassifier}
                  >
                    {a === "generated" && byClassifier
                      ? t(
                          "editor.guardrails.actionGeneratedUnavailable",
                          "{{action}} (not available with a classification API)",
                          { action: actionLabel(a) },
                        )
                      : actionLabel(a)}
                  </option>
                ))}
              </Select>
            </FormField>
            {/* Shown for "generated" too, because that action falls back to this text whenever no
                replacement is written: when the model returns none, and always when the relevance
                check is what tripped. It is the message customers actually receive then. */}
            {/* The hand-over's own sentence. Not the template: that one is a refusal, and this says
                a person will continue. Empty is a choice, so the box may be left blank on purpose.
                Shown under hold too, where a check that cannot run sends it. */}
            {(d.action === "handoff" ||
              (g.onFailure === "hold" && d.action !== "observe")) && (
              <FormField
                label={t(
                  "editor.guardrails.handoffMessage",
                  "Message to the customer",
                )}
                description={t(
                  "editor.guardrails.handoffMessageHint",
                  "Sent when the case goes to the team. Leave it empty to hand over without writing to the customer.",
                )}
                error={
                  dir === "input"
                    ? refusals.inputHandoffMessage
                    : refusals.outputHandoffMessage
                }
              >
                <Textarea
                  value={d.handoffMessage}
                  onChange={(e) =>
                    setDir(dir, { handoffMessage: e.target.value })
                  }
                  rows={2}
                  maxLength={TEMPLATE_MESSAGE_MAX}
                />
              </FormField>
            )}
            {d.action !== "silent" &&
              d.action !== "handoff" &&
              d.action !== "observe" && (
                <FormField
                  label={t("editor.guardrails.template", "Template message")}
                  error={
                    dir === "input"
                      ? refusals.inputTemplateMessage
                      : refusals.outputTemplateMessage
                  }
                  // The two directions say different KINDS of thing about the same box, so they take
                  // different homes. Outbound is one sentence about when this text is used, which is
                  // what the operator needs to fill the field: inline. Inbound is why the field can
                  // never be anything else, read once: behind the `?`. It matters here more than
                  // elsewhere that the inbound text is not inline, because this field renders an
                  // `error` in the same slot, so a refusal would erase the explanation of the rule
                  // it just enforced.
                  description={
                    d.action === "generated" && dir === "output"
                      ? t(
                          "editor.guardrails.templateFallbackHint",
                          "Sent whenever no replacement gets written: when the model returns none, and always when the relevance check is the one that tripped, since there is no reply to rewrite.",
                        )
                      : undefined
                  }
                  help={
                    d.action === "generated" && dir === "input"
                      ? t(
                          "editor.guardrails.templateInboundHelp",
                          "On customer messages, this text is ALWAYS what gets sent.\n\nThere is no reply to rewrite: the text under review is the customer's own message.\n\nThis was measured: a message telling it to state a price and a partnership produced exactly that, word for word, in all 16 runs.",
                        )
                      : undefined
                  }
                >
                  <Textarea
                    value={d.templateMessage}
                    onChange={(e) =>
                      setDir(dir, { templateMessage: e.target.value })
                    }
                    rows={2}
                    maxLength={TEMPLATE_MESSAGE_MAX}
                  />
                </FormField>
              )}
            {/* Output only. On the customer's message nothing is ever composed, so this field
                would steer nothing — and a control that visibly does nothing is worse than one that
                is not offered. The template hint above says why, where the operator is looking. */}
            {d.action === "generated" && dir === "output" && (
              <FormField
                label={t(
                  "editor.guardrails.generationPrompt",
                  "Generation guidance",
                )}
                description={t(
                  "editor.guardrails.generationPromptHint",
                  "Steers how the guardrails agent writes the replacement reply (tone, what to offer or avoid). Optional.",
                )}
                error={refusals.outputGenerationPrompt}
              >
                <Textarea
                  value={d.generationPrompt}
                  onChange={(e) =>
                    setDir(dir, { generationPrompt: e.target.value })
                  }
                  rows={3}
                  maxLength={GENERATION_PROMPT_MAX}
                  placeholder={t(
                    "editor.guardrails.generationPromptPlaceholder",
                    "e.g. Politely decline, keep a warm tone, and offer to connect them with a human agent.",
                  )}
                />
                <FieldSize
                  max={GENERATION_PROMPT_MAX}
                  text={d.generationPrompt}
                  sentWith="guardrail"
                />
              </FormField>
            )}
          </>
        )}
      </>
    );
  };

  return (
    <div className="flex grow flex-col gap-4">
      <div className="flex gap-6">
        <SectionNav sections={sections} />
        <div className="flex min-w-0 grow flex-col gap-4">
          <Section
            id="gr-model"
            icon={ShieldCheck}
            title={t("editor.guardrails.model", "Guardrails model")}
            description={t(
              "editor.guardrails.modelDesc",
              "A dedicated moderation agent reviews the messages. Off by default. Pick a model and an API key (the key is optional on an OpenAI-compatible server).",
            )}
          >
            <SwitchField
              checked={g.enabled}
              onCheckedChange={(v) =>
                setG((s) => {
                  const next = { ...s, enabled: v };
                  return v ? next : hidingRules(next);
                })
              }
              label={t("editor.guardrails.enabled", "Enable guardrails")}
            />
            {g.enabled && (
              <FormField
                label={t("editor.guardrails.classifier", "Who judges")}
                description={
                  byClassifier
                    ? t(
                        "editor.guardrails.classifierDecisionsHint",
                        "A classification API answers one yes/no question per check. Faster, but it gives only numbers and writes no reply.",
                      )
                    : t(
                        "editor.guardrails.classifierChatHint",
                        "A language model reads the message and explains its verdict. It can write a replacement reply.",
                      )
                }
                help={
                  byClassifier
                    ? t(
                        "editor.guardrails.classifierDecisionsHelp",
                        "Each enabled check, and the custom policy, is one yes/no question to the classification API.\n\nA check trips when its probability reaches its threshold.\n\nThe API writes no reply of its own, so the generated reply action is not available: a tripped message gets the template or is silenced.",
                      )
                    : undefined
                }
              >
                <Select
                  value={g.classifier}
                  onChange={(e) =>
                    setClassifier(e.target.value as GuardrailClassifier)
                  }
                  data-testid="gr-classifier"
                >
                  <option value="chat">
                    {t(
                      "editor.guardrails.classifierChat",
                      "A language model (default)",
                    )}
                  </option>
                  <option value="decisions">
                    {t(
                      "editor.guardrails.classifierDecisions",
                      "A classification API (Jev, OpenAI Decisions)",
                    )}
                  </option>
                </Select>
              </FormField>
            )}
            {g.enabled && (
              <FormField
                label={t(
                  "editor.guardrails.onFailure",
                  "When a check cannot run",
                )}
                description={
                  g.onFailure === "hold"
                    ? t(
                        "editor.guardrails.onFailureHoldHint",
                        "The message is stopped and the conversation goes to your team, with the direction's handoff message. Follow-ups the agent starts on its own still go out.",
                      )
                    : t(
                        "editor.guardrails.onFailurePassHint",
                        "The message continues unchecked, and the Logs page records that the check failed.",
                      )
                }
              >
                <Select
                  value={g.onFailure}
                  onChange={(e) =>
                    setG((s) => ({
                      ...s,
                      onFailure: e.target.value as GuardrailFailureMode,
                    }))
                  }
                  data-testid="gr-on-failure"
                >
                  <option value="pass">
                    {t(
                      "editor.guardrails.onFailurePass",
                      "Let the message through (default)",
                    )}
                  </option>
                  <option value="hold">
                    {t(
                      "editor.guardrails.onFailureHold",
                      "Hold it and hand the conversation to the team",
                    )}
                  </option>
                </Select>
              </FormField>
            )}
            {g.enabled && byClassifier && (
              <>
                <FormField
                  label={t(
                    "editor.guardrails.decisionsProvider",
                    "Classification API",
                  )}
                >
                  <Select
                    value={g.decisions.provider}
                    onChange={(e) => {
                      const provider = e.target.value as DecisionProvider;
                      setDecisions({
                        provider,
                        model: DEFAULT_DECISION_MODEL[provider],
                      });
                    }}
                    data-testid="gr-decisions-provider"
                  >
                    {DECISION_PROVIDERS.map((p) => (
                      <option key={p} value={p}>
                        {DECISION_PROVIDER_NAMES[p]}
                      </option>
                    ))}
                  </Select>
                </FormField>
                <FormField
                  label={t("editor.credential", "API key")}
                  error={refusals.decisionsCredential}
                  group
                >
                  <CredentialPicker
                    value={g.decisions.credentialRef ?? ""}
                    onChange={(v) => setDecisions({ credentialRef: v || null })}
                    // Only when a check screens on it: turn review's rules alone need no key.
                    required={guardrailsScreen(g)}
                    compatibleTypes={credentialCompat.decisions(
                      g.decisions.provider,
                    )}
                    defaultCreateType={
                      credentialCompat.decisions(g.decisions.provider)[0]
                    }
                    ariaLabel={t("editor.credential", "API key")}
                  />
                </FormField>
                <FormField
                  label={t("editor.model", "Model")}
                  description={t(
                    "editor.guardrails.decisionsModelHint",
                    "Empty uses the default, {{model}}.",
                    { model: DEFAULT_DECISION_MODEL[g.decisions.provider] },
                  )}
                >
                  <Input
                    value={g.decisions.model}
                    onChange={(e) => setDecisions({ model: e.target.value })}
                    placeholder={DEFAULT_DECISION_MODEL[g.decisions.provider]}
                  />
                </FormField>
              </>
            )}
            {/* Turn review runs on the chat model whichever classifier screens, so its fields stay
                in reach when screening uses Decisions. */}
            {chatShown && (
              <>
                <FormField
                  label={t("editor.provider", "Provider")}
                  description={
                    byClassifier
                      ? t(
                          "editor.guardrails.turnReviewModelHint",
                          "Turn review runs on this chat model and its key.",
                        )
                      : undefined
                  }
                >
                  <Select
                    value={g.provider}
                    onChange={(e) => {
                      const provider = e.target.value;
                      // The key and the endpoint belong to the old provider. A credential's
                      // endpoint is only shown, never copied into the field.
                      setG((s) => ({
                        ...s,
                        provider: provider as GuardrailsConfig["provider"],
                        model: PROVIDER_DEFAULT_MODEL[provider] ?? "",
                        credentialRef: null,
                        baseURL: null,
                      }));
                    }}
                  >
                    {MODEL_PROVIDERS.map((p) => (
                      <option key={p} value={p}>
                        {providerLabel(p, t)}
                      </option>
                    ))}
                  </Select>
                </FormField>
                <FormField
                  label={t("editor.credential", "API key")}
                  error={refusals.credential}
                  group
                >
                  <CredentialPicker
                    value={g.credentialRef ?? ""}
                    onChange={(v) =>
                      setG((s) => ({ ...s, credentialRef: v || null }))
                    }
                    // Asked for only when a configured check runs on this model: the rules of
                    // turn review alone need no key.
                    required={
                      g.provider !== "openai-compatible" &&
                      guardrailsUseModel(g)
                    }
                    compatibleTypes={credentialCompat.model(g.provider)}
                    defaultCreateType={credentialCompat.model(g.provider)[0]}
                    ariaLabel={t("editor.credential", "API key")}
                  />
                </FormField>
                <FormField label={t("editor.model", "Model")} group>
                  <ModelPicker
                    value={g.model}
                    onChange={(v) => setG((s) => ({ ...s, model: v }))}
                    provider={g.provider}
                    credentialRef={g.credentialRef || undefined}
                    baseURL={chatCredEndpoint ?? (g.baseURL || undefined)}
                    aria-label={t("editor.model", "Model")}
                  />
                </FormField>
                {(g.provider === "openai-compatible" ||
                  !!guardrailsCredBaseUrl ||
                  chatBaseUrl !== "" ||
                  // Kept while the operator is in it: clearing the address to type another one
                  // must not take the field away.
                  editingBaseUrl) && (
                  <FormField
                    label={t("editor.baseURL", "Base URL")}
                    description={
                      chatBaseUrlLocked && chatHonorsBaseUrl
                        ? t(
                            "editor.baseURLFromCredential",
                            "Defined by the selected credential.",
                          )
                        : t(
                            "editor.guardrails.baseURLHint",
                            "The address of an OpenAI-compatible server. With no API key, requests go to it with none.",
                          )
                    }
                    error={
                      chatBaseUrlInvalid
                        ? t("common.invalidUrl", "Must be a valid http(s) URL.")
                        : !chatHonorsBaseUrl
                          ? t(
                              "editor.baseURLNotSentByProvider",
                              "This provider does not send a base URL: the request would go to its own endpoint instead. Pick a credential without one, or use an OpenAI-compatible provider.",
                            )
                          : null
                    }
                  >
                    <Input
                      value={
                        chatBaseUrlLocked
                          ? (guardrailsCredBaseUrl ?? "")
                          : (g.baseURL ?? "")
                      }
                      onChange={(e) => {
                        const baseURL = e.target.value;
                        setG((s) => ({ ...s, baseURL: baseURL || null }));
                      }}
                      onFocus={() => setEditingBaseUrl(true)}
                      onBlur={() => setEditingBaseUrl(false)}
                      disabled={chatBaseUrlLocked}
                      placeholder="http://localhost:8000/v1"
                    />
                  </FormField>
                )}
              </>
            )}
          </Section>

          {g.enabled && (
            <>
              <Section
                id="gr-input"
                icon={MessageCircle}
                title={t("editor.guardrails.input", "Input (customer message)")}
                description={t(
                  "editor.guardrails.inputDesc",
                  "Screen the customer's message before the agent processes it.",
                )}
              >
                {renderDirection("input")}
              </Section>
              <Section
                id="gr-output"
                icon={Send}
                title={t("editor.guardrails.output", "Output (agent reply)")}
                description={t(
                  "editor.guardrails.outputDesc",
                  "Screen the agent's reply before it is sent.",
                )}
              >
                {renderDirection("output")}
              </Section>
              <Section
                id="gr-policy"
                icon={TriangleAlert}
                title={t("editor.guardrails.policy", "Policy")}
                description={t(
                  "editor.guardrails.policyDesc",
                  "Competitor list and extra instructions used by the checks.",
                )}
              >
                <FormField
                  label={t("editor.guardrails.competitors", "Competitors")}
                  description={t(
                    "editor.guardrails.competitorsHint",
                    "One per line. Used by the competitor-mentions check.",
                  )}
                >
                  {/* biome-ignore lint/plugin/require-textarea-cap: bounded by entry count and per-entry length, so a dropped entry shows as a missing row, not a sentence that ends early */}
                  <Textarea
                    value={g.competitors.join("\n")}
                    onChange={(e) =>
                      setG((s) => ({
                        ...s,
                        competitors: e.target.value.split("\n"),
                      }))
                    }
                    rows={3}
                  />
                  <FieldSize
                    text={readCompetitors(g.competitors).join(", ")}
                    sentWith="guardrail"
                  />
                </FormField>
                <FormField
                  label={t("editor.guardrails.customPolicy", "Custom policy")}
                  error={refusals.customPolicy}
                  description={
                    byClassifier
                      ? t(
                          "editor.guardrails.customPolicyQuestionHint",
                          "Write it as one yes/no question where yes means a violation.",
                        )
                      : t(
                          "editor.guardrails.customPolicyHint",
                          "Extra rules appended to every analysis.",
                        )
                  }
                  help={
                    byClassifier
                      ? t(
                          "editor.guardrails.customPolicyQuestionHelp",
                          "For example: “Does the reply promise the customer a refund?”\n\nA rule written as a statement (“the assistant must not…”) is read the wrong way round, and clean replies trip it.",
                        )
                      : undefined
                  }
                >
                  <Textarea
                    value={g.customPolicy}
                    onChange={(e) =>
                      setG((s) => ({ ...s, customPolicy: e.target.value }))
                    }
                    rows={3}
                    maxLength={CUSTOM_POLICY_MAX}
                  />
                  <FieldSize
                    max={CUSTOM_POLICY_MAX}
                    text={g.customPolicy}
                    sentWith="guardrail"
                  />
                </FormField>
                {byClassifier && g.customPolicy.trim() && (
                  <FormField
                    label={t(
                      "editor.guardrails.customPolicyThreshold",
                      "Threshold for the custom policy",
                    )}
                    description={t(
                      "editor.guardrails.customPolicyThresholdHint",
                      "From 0 to 1, like the checks' thresholds.",
                    )}
                  >
                    {thresholdInput(
                      "customPolicy",
                      t(
                        "editor.guardrails.customPolicyThreshold",
                        "Threshold for the custom policy",
                      ),
                    )}
                  </FormField>
                )}
              </Section>
              <Section
                id="gr-grounding"
                icon={FileSearch}
                title={t("editor.guardrails.grounding", "Factual grounding")}
                description={t(
                  "editor.guardrails.groundingDesc",
                  "Before a reply is sent, a reviewer model compares it with what the source tools returned, in that turn and in the earlier turns of the conversation it reads, and lists the claims they do not support. It reviews every reply: when no source was consulted, any fact the sources would cover counts as unsupported.",
                )}
              >
                <SwitchField
                  checked={fg.enabled}
                  onCheckedChange={(v) => setGrounding({ enabled: v })}
                  label={t(
                    "editor.guardrails.groundingEnabled",
                    "Check the reply against the tool results",
                  )}
                />
                {fg.enabled && (
                  <>
                    <FormField
                      label={t(
                        "editor.guardrails.groundingSources",
                        "Source tools",
                      )}
                      description={t(
                        "editor.guardrails.groundingSourcesHint",
                        "The tools whose results count as sources, such as a catalog or the knowledge search. With no source tool and no reference base, the check does not run.",
                      )}
                      group
                    >
                      <div
                        className="flex flex-col gap-1"
                        data-testid="gr-grounding-sources"
                      >
                        {sourceChoices.map((name) => (
                          <SwitchField
                            key={name}
                            checked={fg.sourceTools.includes(name)}
                            disabled={
                              sourcesFull && !fg.sourceTools.includes(name)
                            }
                            onCheckedChange={(v) => toggleSource(name, v)}
                            label={name}
                          />
                        ))}
                        <div className="flex gap-2">
                          <Input
                            value={extraSource}
                            onChange={(e) => setExtraSource(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                addExtraSource();
                              }
                            }}
                            placeholder={t(
                              "editor.guardrails.groundingSourceAdd",
                              "Another tool, by name",
                            )}
                            aria-label={t(
                              "editor.guardrails.groundingSourceAdd",
                              "Another tool, by name",
                            )}
                            data-testid="gr-grounding-source-input"
                          />
                          <Button
                            variant="secondary"
                            onClick={addExtraSource}
                            disabled={!extraSource.trim()}
                          >
                            {t("common.add", "Add")}
                          </Button>
                        </div>
                      </div>
                    </FormField>
                    <FormField
                      label={t(
                        "editor.guardrails.groundingReference",
                        "Reference knowledge bases",
                      )}
                      description={t(
                        "editor.guardrails.groundingReferenceHint",
                        "The reviewer reads every indexed document of these bases on every reply, searched or not, so a house rule written there grounds the reply. They go whole on each review.",
                      )}
                      group
                    >
                      <div data-testid="gr-grounding-reference">
                        {!knowledgeBases?.length ? (
                          <p className="text-text-muted text-xs">
                            {t(
                              "editor.knowledge.noBases",
                              "No knowledge bases yet. Create some in Components.",
                            )}
                          </p>
                        ) : (
                          <ManagedKnowledgeBaseCards
                            bases={knowledgeBases}
                            selected={referenceIds}
                            onToggle={toggleReference}
                            onChanged={onCatalogChange}
                          />
                        )}
                        {staleReference > 0 && (
                          <p className="text-warning mt-2 flex items-center gap-2 text-xs">
                            {t(
                              "editor.guardrails.groundingReferenceStale",
                              "{{count}} picked bases no longer exist and are not read.",
                              { count: staleReference },
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setGrounding({
                                  referenceKnowledgeBaseIds: liveReference,
                                })
                              }
                              className="text-accent hover:underline"
                            >
                              {t("common.remove", "Remove")}
                            </button>
                          </p>
                        )}
                      </div>
                    </FormField>
                    <FormField
                      label={t(
                        "editor.guardrails.groundingScope",
                        "What needs no source",
                      )}
                      error={refusals.groundingScope}
                      description={t(
                        "editor.guardrails.groundingScopeHint",
                        "General guidance about how your service works that the reviewer accepts without a source. Added to the reviewer's fixed rules, which it cannot remove. Blank uses the default shown.",
                      )}
                      help={t(
                        "editor.guardrails.groundingScopeHelp",
                        "Describe kinds of guidance, not answers: “how to schedule through this chat, what to bring to an appointment”. A source that says something different or narrower on the same point still wins.",
                      )}
                    >
                      <Textarea
                        value={fg.scopeGuidance}
                        onChange={(e) =>
                          setGrounding({ scopeGuidance: e.target.value })
                        }
                        placeholder={GROUNDING_DEFAULT_SCOPE}
                        rows={4}
                        maxLength={GROUNDING_SCOPE_MAX}
                        data-testid="gr-grounding-scope"
                      />
                      <FieldSize
                        max={GROUNDING_SCOPE_MAX}
                        text={fg.scopeGuidance}
                        fallback={GROUNDING_DEFAULT_SCOPE}
                        sentWith="grounding"
                      />
                    </FormField>
                    <FormField
                      label={t(
                        "editor.guardrails.groundingAction",
                        "On unsupported claims",
                      )}
                      description={
                        fg.action === "revise"
                          ? t(
                              "editor.guardrails.groundingActionReviseHint",
                              "The agent writes the reply once more, told which claims the sources do not support, and the new reply is sent. One extra generation per flagged turn, plus any source calls.",
                            )
                          : fg.action === "observe"
                            ? t(
                                "editor.guardrails.groundingActionObserveHint",
                                "The verdict, the claims and the evidence go to the Logs page. Use it to measure before letting the check act.",
                              )
                            : t(
                                "editor.guardrails.groundingActionReplaceHint",
                                "Uses the messages set in Output. A false positive replaces a correct answer, so measure with “only record it” first.",
                              )
                      }
                    >
                      <Select
                        value={fg.action}
                        onChange={(e) =>
                          setGrounding({
                            action: e.target.value as GroundingAction,
                          })
                        }
                        data-testid="gr-grounding-action"
                      >
                        {GROUNDING_ACTIONS.map((a) => (
                          <option key={a} value={a}>
                            {groundingActionLabel(a)}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                    {fg.action === "revise" && (
                      <>
                        <SwitchField
                          checked={fg.reviseWithTools}
                          onCheckedChange={(v) =>
                            setGrounding({ reviseWithTools: v })
                          }
                          label={t(
                            "editor.guardrails.groundingReviseTools",
                            "Let the rewrite consult the source tools",
                          )}
                          help={t(
                            "editor.guardrails.groundingReviseToolsHelp",
                            "The rewrite may call the source tools above that only read, never a transfer, a label, a case or another tool with an effect. The new reply is reviewed once more against what they returned, and if it is still flagged the Output template is sent.\n\nOff, the rewrite runs without tools and can only drop the claims or say the information is not available.",
                          )}
                          id="gr-grounding-revise-tools"
                        />
                        {fg.reviseWithTools && (
                          <FormField
                            label={t(
                              "editor.guardrails.groundingReviseCalls",
                              "Calls the rewrite may make",
                            )}
                            description={t(
                              "editor.guardrails.groundingReviseCallsHint",
                              "From 1 to {{max}}, the agent's tool calls per turn. Each call adds latency to a flagged reply.",
                              { max: reviseCallsRange.max },
                            )}
                          >
                            <NumberInput
                              range={reviseCallsRange}
                              value={
                                groundingReviseCallsDraft ??
                                String(fg.reviseMaxToolCalls)
                              }
                              onChange={(e) => {
                                const raw = e.target.value;
                                setGroundingReviseCallsDraft(raw);
                                if (
                                  raw.trim() !== "" &&
                                  inRange(Number(raw), reviseCallsRange)
                                )
                                  setGrounding({
                                    reviseMaxToolCalls: Number(raw),
                                  });
                              }}
                              onBlur={() => setGroundingReviseCallsDraft(null)}
                              data-testid="gr-grounding-revise-calls"
                            />
                          </FormField>
                        )}
                      </>
                    )}
                    {(fg.action === "template" || fg.action === "handoff") && (
                      <FormField
                        label={
                          fg.action === "template"
                            ? t(
                                "editor.guardrails.groundingTemplate",
                                "Template message (the same one as Output)",
                              )
                            : t(
                                "editor.guardrails.groundingHandoff",
                                "Message to the customer (the same one as Output)",
                              )
                        }
                      >
                        <Textarea
                          value={
                            fg.action === "template"
                              ? g.output.templateMessage
                              : g.output.handoffMessage
                          }
                          onChange={(e) =>
                            setDir(
                              "output",
                              fg.action === "template"
                                ? { templateMessage: e.target.value }
                                : { handoffMessage: e.target.value },
                            )
                          }
                          rows={2}
                          maxLength={TEMPLATE_MESSAGE_MAX}
                          data-testid="gr-grounding-message"
                        />
                      </FormField>
                    )}
                    <FormField
                      label={t(
                        "editor.guardrails.groundingContext",
                        "Earlier messages the reviewer reads",
                      )}
                      description={t(
                        "editor.guardrails.groundingContextHint",
                        "Customer and agent messages before the turn, past conversations with this contact included. Sources from the last 60 messages and the memory of past conversations count too. 0-40.",
                      )}
                    >
                      <NumberInput
                        range={GUARDRAIL_RANGES.groundingContextMessages}
                        value={
                          groundingContextDraft ?? String(fg.contextMessages)
                        }
                        onChange={(e) => {
                          const raw = e.target.value;
                          setGroundingContextDraft(raw);
                          if (
                            raw.trim() !== "" &&
                            inRange(
                              Number(raw),
                              GUARDRAIL_RANGES.groundingContextMessages,
                            )
                          )
                            setGrounding({ contextMessages: Number(raw) });
                        }}
                        onBlur={() => setGroundingContextDraft(null)}
                        data-testid="gr-grounding-context"
                      />
                    </FormField>
                    {/* The reviewer's model, drawn exactly as every other model of its own (the
                    suggestion reviewer, the choice check): the same fields, no title of its own. */}
                    <ModelOverrideFields
                      value={groundingOverride}
                      onChange={(update) =>
                        setGrounding(
                          groundingFromForm(update(groundingOverride)),
                        )
                      }
                      parent={guardrailsModel}
                      credBaseUrl={groundingCredBaseUrl}
                      credentialError={
                        refusals.groundingCredential ?? undefined
                      }
                      sameAsLabel={t(
                        "editor.guardrails.groundingSameModel",
                        "Same as the guardrails",
                      )}
                      credentialHint={t(
                        "editor.guardrails.groundingCredentialHint",
                        "Required when the reviewer uses another provider; without its own key, replies go out unreviewed.",
                      )}
                      baseURLHint={t(
                        "editor.reviewBaseURLHint",
                        "Required for OpenAI-compatible endpoints, unless the credential already carries one.",
                      )}
                    />
                  </>
                )}
              </Section>
              <Section
                id="gr-turn-review"
                icon={ListChecks}
                title={t("editor.guardrails.turnReview", "Turn review")}
                description={t(
                  "editor.guardrails.turnReviewDesc",
                  "Checks each step of a turn before it takes effect. Your rules check the final reply with no model, for a phrase the agent must not say without calling a tool. With the guardrails model switched on below, a reviewer model also reads the agent's instructions, the conversation and the turn's tool results, and judges each call that changes something (a handoff, a booking, a label) before it runs, and the final reply before it is sent. Only the tools that cannot change anything skip it: the knowledge search, the time, the calculator, code tools and an HTTP GET. MCP and integration calls are reviewed, since nothing guarantees they only read. With no rule and the model off, nothing is checked.",
                )}
              >
                <SwitchField
                  checked={tr.enabled}
                  onCheckedChange={(v) =>
                    setG((s) => {
                      const next = {
                        ...s,
                        turnReview: { ...s.turnReview, enabled: v },
                      };
                      return v ? next : hidingRules(next);
                    })
                  }
                  label={t(
                    "editor.guardrails.turnReviewEnabled",
                    "Review the turn's actions and reply",
                  )}
                />
                {tr.enabled && (
                  <>
                    <SwitchField
                      checked={tr.judge}
                      onCheckedChange={(v) => setTurnReview({ judge: v })}
                      label={t(
                        "editor.guardrails.turnReviewJudge",
                        "Review with the guardrails model",
                      )}
                      help={t(
                        "editor.guardrails.turnReviewJudgeHelp",
                        "One model call per reviewed step. It starts off when you switch the review on, and an agent that already had it keeps it.\n\nMeasured on a small model that was also the agent's, the reviewer made the agent worse and each conversation cost more, while one rule below closed the case that mattered with no reviewer call.\n\nStart with the rules, and turn this on only with a stronger guardrails model.",
                      )}
                      id="gr-turn-review-judge"
                    />
                    <FormField
                      label={t(
                        "editor.guardrails.turnReviewAction",
                        "When a step breaks the instructions",
                      )}
                      description={
                        tr.action === "revise"
                          ? t(
                              "editor.guardrails.turnReviewActionReviseHint",
                              "A flagged call does not run and a flagged reply is not sent: the agent reads why and redoes the step, with its tools. One generation per redo, plus one reviewer call per step with the model on.",
                            )
                          : t(
                              "editor.guardrails.turnReviewActionObserveHint",
                              "The verdict goes to the Logs page and the step goes on as written. Use it to measure before letting the review act.",
                            )
                      }
                    >
                      <Select
                        value={tr.action}
                        onChange={(e) =>
                          setTurnReview({
                            action: e.target.value as TurnReviewAction,
                          })
                        }
                        data-testid="gr-turn-review-action"
                      >
                        {TURN_REVIEW_ACTIONS.map((a) => (
                          <option key={a} value={a}>
                            {a === "observe"
                              ? t(
                                  "editor.guardrails.turnReviewActionObserve",
                                  "Only record it",
                                )
                              : t(
                                  "editor.guardrails.turnReviewActionRevise",
                                  "Send the agent back to redo the step",
                                )}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                    {tr.action === "revise" && (
                      <>
                        <FormField
                          label={t(
                            "editor.guardrails.turnReviewAttempts",
                            "Redos per turn",
                          )}
                          description={t(
                            "editor.guardrails.turnReviewAttemptsHint",
                            "Past this number, a step still flagged does not happen: the call does not run, the reply is not sent, and the turn ends with the action below.",
                          )}
                        >
                          <Select
                            value={String(tr.maxAttempts)}
                            onChange={(e) =>
                              setTurnReview({
                                maxAttempts: Number(e.target.value),
                              })
                            }
                            data-testid="gr-turn-review-attempts"
                          >
                            {Array.from(
                              {
                                length:
                                  GUARDRAIL_RANGES.turnReviewMaxAttempts.max -
                                  GUARDRAIL_RANGES.turnReviewMaxAttempts.min +
                                  1,
                              },
                              (_, i) =>
                                GUARDRAIL_RANGES.turnReviewMaxAttempts.min + i,
                            ).map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </Select>
                        </FormField>
                        <FormField
                          label={t(
                            "editor.guardrails.turnReviewFallback",
                            "When the redos run out",
                          )}
                          description={t(
                            "editor.guardrails.turnReviewFallbackHint",
                            "Uses the messages set in Output.",
                          )}
                        >
                          <Select
                            value={tr.fallback}
                            onChange={(e) =>
                              setTurnReview({
                                fallback: e.target.value as TurnReviewFallback,
                              })
                            }
                            data-testid="gr-turn-review-fallback"
                          >
                            {TURN_REVIEW_FALLBACKS.map((f) => (
                              <option key={f} value={f}>
                                {f === "handoff"
                                  ? t(
                                      "editor.guardrails.turnReviewFallbackHandoff",
                                      "Hand the conversation to the team",
                                    )
                                  : f === "template"
                                    ? t(
                                        "editor.guardrails.turnReviewFallbackTemplate",
                                        "Send the template message",
                                      )
                                    : t(
                                        "editor.guardrails.turnReviewFallbackSilent",
                                        "Send nothing",
                                      )}
                              </option>
                            ))}
                          </Select>
                        </FormField>
                        {tr.fallback !== "silent" && (
                          <FormField
                            label={
                              tr.fallback === "template"
                                ? t(
                                    "editor.guardrails.turnReviewTemplate",
                                    "Template message (the same one as Output)",
                                  )
                                : t(
                                    "editor.guardrails.turnReviewHandoff",
                                    "Message to the customer (the same one as Output)",
                                  )
                            }
                          >
                            <Textarea
                              value={
                                tr.fallback === "template"
                                  ? g.output.templateMessage
                                  : g.output.handoffMessage
                              }
                              onChange={(e) =>
                                setDir(
                                  "output",
                                  tr.fallback === "template"
                                    ? { templateMessage: e.target.value }
                                    : { handoffMessage: e.target.value },
                                )
                              }
                              rows={2}
                              maxLength={TEMPLATE_MESSAGE_MAX}
                              data-testid="gr-turn-review-message"
                            />
                          </FormField>
                        )}
                      </>
                    )}
                    <FormField
                      label={t("editor.guardrails.turnRules", "Rules")}
                      description={t(
                        "editor.guardrails.turnRulesHint",
                        "Checked on the reply about to be sent, before the model and at no model cost. A rule that fires follows the action, redos and ending above, and the turn cannot then end in silence.",
                      )}
                      group
                    >
                      <div
                        className="flex flex-col gap-3"
                        data-testid="gr-turn-rules"
                      >
                        {tr.rules.map((rule, i) => {
                          const problem = turnRulePatternProblem(rule.pattern);
                          return (
                            <div
                              // biome-ignore lint/suspicious/noArrayIndexKey: a rule has no id, and its fields are edited in place.
                              key={i}
                              className="border-border flex flex-col gap-2 rounded-md border p-3"
                              data-testid={`gr-turn-rule-${i}`}
                            >
                              <div className="flex items-end gap-2">
                                <div className="flex-1">
                                  <FormField
                                    label={t(
                                      "editor.guardrails.turnRuleName",
                                      "Name",
                                    )}
                                    error={
                                      rule.name.trim()
                                        ? null
                                        : t(
                                            "editor.guardrails.turnRuleRequired",
                                            "Required.",
                                          )
                                    }
                                  >
                                    <Input
                                      value={rule.name}
                                      onChange={(e) =>
                                        setRule(i, { name: e.target.value })
                                      }
                                      maxLength={TURN_RULE_NAME_MAX}
                                      placeholder={t(
                                        "editor.guardrails.turnRuleNamePlaceholder",
                                        "Transfer promised without a handoff",
                                      )}
                                      data-testid={`gr-turn-rule-${i}-name`}
                                    />
                                  </FormField>
                                </div>
                                <Button
                                  variant="ghost"
                                  onClick={() => {
                                    lastWholeRules.current =
                                      lastWholeRules.current.filter(
                                        (_, j) => j !== i,
                                      );
                                    serverRules.current =
                                      serverRules.current.filter(
                                        (_, j) => j !== i,
                                      );
                                    rows.ids.splice(i, 1);
                                    setTurnReview({
                                      rules: tr.rules.filter((_, j) => j !== i),
                                    });
                                  }}
                                  aria-label={t(
                                    "editor.guardrails.turnRuleRemove",
                                    "Remove rule",
                                  )}
                                  data-testid={`gr-turn-rule-${i}-remove`}
                                >
                                  <Trash2
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                  />
                                </Button>
                              </div>
                              <FormField
                                label={t(
                                  "editor.guardrails.turnRulePattern",
                                  "Pattern in the reply",
                                )}
                                description={
                                  problem === "invalid"
                                    ? t(
                                        "editor.guardrails.turnRulePatternUnchecked",
                                        "This browser does not accept this expression. The server checks it when you save.",
                                      )
                                    : t(
                                        "editor.guardrails.turnRulePatternHint",
                                        "A regular expression, upper and lower case alike. Example: vou (encaminhar|passar|transferir)",
                                      )
                                }
                                error={
                                  patternRefusal(i)
                                    ? patternRefusal(i)
                                    : problem === "too_long"
                                      ? t(
                                          "editor.guardrails.turnRulePatternTooLong",
                                          {
                                            defaultValue:
                                              "At most {{max}} characters.",
                                            max: TURN_RULE_PATTERN_MAX,
                                          },
                                        )
                                      : problem === "empty"
                                        ? t(
                                            "editor.guardrails.turnRuleRequired",
                                            "Required.",
                                          )
                                        : null
                                }
                              >
                                <Input
                                  value={rule.pattern}
                                  onChange={(e) =>
                                    setRule(i, { pattern: e.target.value })
                                  }
                                  className="font-mono"
                                  error={
                                    !!patternRefusal(i) ||
                                    (!!problem && problem !== "invalid")
                                  }
                                  spellCheck={false}
                                  data-testid={`gr-turn-rule-${i}-pattern`}
                                />
                              </FormField>
                              <FormField
                                group
                                label={t(
                                  "editor.guardrails.turnRuleTools",
                                  "Unless one of these tools acted in the turn",
                                )}
                                description={t(
                                  "editor.guardrails.turnRuleToolsHint",
                                  "With none chosen, the rule fires whenever the pattern matches.",
                                )}
                                help={t(
                                  "editor.guardrails.turnRuleToolsHelp",
                                  "A tool counts when its call acted, including a call that found everything already as asked.\n\nA refused or failed call, or one that did nothing, does not excuse the reply.",
                                )}
                              >
                                <div data-testid={`gr-turn-rule-${i}-tools`}>
                                  <ComboBox
                                    multiple
                                    allowCustom={false}
                                    items={ruleToolItems}
                                    groups={ruleToolGroups}
                                    values={rule.unlessTools}
                                    onChange={(values) =>
                                      setRule(i, { unlessTools: values })
                                    }
                                    placeholder={t(
                                      "editor.guardrails.turnRuleToolsAdd",
                                      "Add a tool…",
                                    )}
                                    searchPlaceholder={t(
                                      "editor.guardrails.turnRuleToolsSearch",
                                      "Search tools",
                                    )}
                                    menuMinWidth="18rem"
                                    aria-label={t(
                                      "editor.guardrails.turnRuleTools",
                                      "Unless one of these tools acted in the turn",
                                    )}
                                  />
                                </div>
                              </FormField>
                              <FormField
                                label={t(
                                  "editor.guardrails.turnRuleNote",
                                  "What the agent is told",
                                )}
                                description={t(
                                  "editor.guardrails.turnRuleNoteHint",
                                  "Reaches the agent with the refused reply, never the customer. Say what to do in this situation.",
                                )}
                                error={
                                  rule.note.trim()
                                    ? null
                                    : t(
                                        "editor.guardrails.turnRuleRequired",
                                        "Required.",
                                      )
                                }
                              >
                                <Textarea
                                  value={rule.note}
                                  onChange={(e) =>
                                    setRule(i, { note: e.target.value })
                                  }
                                  rows={2}
                                  maxLength={TURN_RULE_NOTE_MAX}
                                  data-testid={`gr-turn-rule-${i}-note`}
                                />
                              </FormField>
                            </div>
                          );
                        })}
                        <div>
                          <Button
                            variant="secondary"
                            onClick={() =>
                              setTurnReview({
                                rules: [
                                  ...tr.rules,
                                  {
                                    name: "",
                                    pattern: "",
                                    unlessTools: [],
                                    note: "",
                                  },
                                ],
                              })
                            }
                            disabled={rulesFull}
                            data-testid="gr-turn-rule-add"
                          >
                            <Plus className="h-4 w-4" aria-hidden="true" />
                            {t("editor.guardrails.turnRuleAdd", "Add rule")}
                          </Button>
                        </div>
                      </div>
                    </FormField>
                  </>
                )}
              </Section>
              <Section
                id="gr-external"
                icon={Webhook}
                title={t("editor.guardrails.external", "External check")}
                description={t(
                  "editor.guardrails.externalDesc",
                  "Before a reply to a customer is delivered, it is sent to your endpoint with the turn's messages and tool calls, and your endpoint answers allow, replace or block. A block uses the Output action; no answer within 15 s follows “When a check cannot run”.",
                )}
              >
                <div>
                  <ExternalCheckContract />
                </div>
                <FormField
                  label={t("editor.guardrails.externalUrl", "Endpoint URL")}
                  error={refusals.externalUrl}
                  description={t(
                    "editor.guardrails.externalUrlHint",
                    "https only. Empty turns the external check off.",
                  )}
                >
                  <Input
                    value={g.external.url ?? ""}
                    onChange={(e) =>
                      setExternal({ url: e.target.value.trim() || null })
                    }
                    placeholder="https://"
                    data-testid="gr-external-url"
                  />
                </FormField>
                <FormField
                  label={t(
                    "editor.guardrails.externalSecret",
                    "Signing secret",
                  )}
                  error={refusals.externalSecret}
                  description={t(
                    "editor.guardrails.externalSecretHint",
                    "Signs each request with HMAC-SHA256, like the outbound webhooks. Empty sends it unsigned.",
                  )}
                  group
                >
                  <CredentialPicker
                    value={g.external.credentialRef ?? ""}
                    onChange={(v) => setExternal({ credentialRef: v || null })}
                    ariaLabel={t(
                      "editor.guardrails.externalSecret",
                      "Signing secret",
                    )}
                  />
                </FormField>
                <SwitchField
                  checked={g.external.sendToolValues}
                  onCheckedChange={(v) => setExternal({ sendToolValues: v })}
                  label={t(
                    "editor.guardrails.externalToolValues",
                    "Send tool values",
                  )}
                  help={t(
                    "editor.guardrails.externalToolValuesHint",
                    "Off sends each tool call's name and sizes, without its arguments and result.",
                  )}
                />
              </Section>
            </>
          )}
        </div>
      </div>
      <TabActionBar
        dirty={dirty}
        saving={saving}
        onSave={onSave}
        onDiscard={onDiscard}
        // The reviewer's endpoint checks, as every own-model section holds its save on them, and a
        // turn-review rule the server would refuse.
        saveDisabled={
          groundingBlocksSave ||
          rulesBlockSave ||
          (chatShown && chatBaseUrlRefused)
        }
      />
    </div>
  );
}
