import {
  CONDITION_TAGS_MAX,
  type ConditionIssue,
  type ConditionScope,
  checkConditionalBlocks,
} from "@/graph/prompt-conditions";
import { AppError } from "@/lib/errors";
import { readAttributeContextConfig } from "@/modules/chatwoot/attributes";
import { readCrossInboxCaseConfig } from "@/modules/cross-inbox-case/settings";
import { stepTemplateChoices } from "@/modules/service-window/save";
import {
  configuredChoices,
  readServiceWindowConfig,
  type TemplateChoice,
} from "@/modules/service-window/service";
import { readSignatureConfig } from "@/modules/signature/service";

// The save rule of the conditional blocks (`src/graph/prompt-conditions.ts`) over every operator
// text that renders through `interpolatePromptVars`. Only a text this write introduces or changes is
// judged: a stored one keeps rendering as it always did (the runtime leaves a refused text as
// written), and fixing one field never requires fixing another.

export interface ConditionalTextField {
  // The dotted path the writer sent (`signature.text`), or `systemPrompt`.
  path: string;
  value: string;
  // The surface's own limits. Omitted: the whole vocabulary.
  surface?: Omit<ConditionScope, "attributes"> & { attributes?: null };
}

function bag(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

// The WhatsApp template path has no schedule, no inbox and no attributes at hand (it also serves
// the channel redirect, which runs outside any agent turn), so only the clock answers there.
const TEMPLATE_SURFACE = {
  vars: ["hoje", "agora"] as const,
  attributes: null,
};

function templateFields(
  where: string,
  choice: TemplateChoice,
): ConditionalTextField[] {
  const out: ConditionalTextField[] = [];
  // The default template keeps its fields flat on `serviceWindow` under their own names.
  const flat = where === "serviceWindow";
  const lists = [
    [flat ? "templateParams" : "params", choice.params],
    [flat ? "templateHeaderParams" : "headerParams", choice.headerParams],
    [flat ? "templateButtonParams" : "buttonParams", choice.buttonParams],
  ] as const;
  for (const [key, list] of lists) {
    list.forEach((value, i) => {
      out.push({
        path: `${where}.${key}.${i}`,
        value,
        surface: TEMPLATE_SURFACE,
      });
    });
  }
  if (choice.content) {
    out.push({
      path: `${where}.${flat ? "templateContent" : "content"}`,
      value: choice.content,
      surface: TEMPLATE_SURFACE,
    });
  }
  return out;
}

// Every conditional-capable text field present in a settings bag.
export function conditionalTextFields(
  settings: unknown,
): ConditionalTextField[] {
  const root = bag(settings);
  const out: ConditionalTextField[] = [];
  // Judged as the runtime's reader returns it: these readers cut the text at a cap, and a block that
  // closes past the cut would render as a literal. A text the reader only trims is judged as written,
  // so the line in an error is the line in the field.
  const add = (
    owner: Record<string, unknown>,
    key: string,
    path: string,
    read: string | null,
  ) => {
    const v = owner[key];
    if (typeof v !== "string") return;
    out.push({ path, value: read === null || read === v.trim() ? v : read });
  };
  add(
    bag(root.signature),
    "text",
    "signature.text",
    readSignatureConfig(settings).text,
  );
  const cic = bag(root.crossInboxCase);
  const caseConfig = readCrossInboxCaseConfig(settings);
  add(
    cic,
    "subjectTemplate",
    "crossInboxCase.subjectTemplate",
    caseConfig.subjectTemplate,
  );
  add(
    cic,
    "openingTemplate",
    "crossInboxCase.openingTemplate",
    caseConfig.openingTemplate,
  );
  add(
    cic,
    "noteTemplate",
    "crossInboxCase.noteTemplate",
    caseConfig.noteTemplate,
  );
  for (const { where, choice } of configuredChoices(
    readServiceWindowConfig(settings),
  )) {
    out.push(...templateFields(where, choice));
  }
  for (const { where, choice } of stepTemplateChoices(settings)) {
    out.push(...templateFields(where, choice));
  }
  return out;
}

// A text that holds `{%` for another reason (a Chatwoot tag, a percent sign after a brace) hits one
// of these on its first edit, so each says how to keep `{%` as text.
const LITERAL_HINT =
  " (to write {% as text, put a space between the two characters)";

const ISSUE_TEXT: Record<ConditionIssue["code"], string> = {
  syntax: `a conditional block is malformed or not closed${LITERAL_HINT}`,
  tag: `only if, elsif, else, unless and their closers are allowed${LITERAL_HINT}`,
  expression: `a condition may not use filters, ranges or brackets${LITERAL_HINT}`,
  variable: `a condition may only read contato.*, conversa.*, hoje, agora, canal and dentro_do_horario${LITERAL_HINT}`,
  attribute:
    "a condition reads an attribute this agent does not select in Data in context",
  unavailable: "this text cannot answer that name",
  limit: `more than ${CONDITION_TAGS_MAX} conditional tags`,
};

export class ConditionalTextError extends AppError {
  constructor(
    path: string,
    readonly issue: ConditionIssue,
    readonly line: number,
  ) {
    const field = path;
    const name = issue.name ?? "";
    const [key, params] = ((): [
      ConstructorParameters<typeof AppError>[2],
      Record<string, string | number>,
    ] => {
      switch (issue.code) {
        case "syntax":
          return ["errors.promptConditionSyntax", { field, line }];
        case "tag":
          return ["errors.promptConditionTag", { field, line, name }];
        case "expression":
          return ["errors.promptConditionExpression", { field, line }];
        case "attribute":
          return ["errors.promptConditionAttribute", { field, line, name }];
        case "unavailable":
          return ["errors.promptConditionUnavailable", { field, line, name }];
        case "limit":
          return [
            "errors.promptConditionLimit",
            { field, max: CONDITION_TAGS_MAX },
          ];
        default:
          return ["errors.promptConditionVariable", { field, line, name }];
      }
    })();
    super(
      `${path} (line ${line}): ${ISSUE_TEXT[issue.code]}${name ? ` [${name}]` : ""}`,
      400,
      key,
      params,
      path,
    );
  }
}

// `next` is what this write sets (an absent key is untouched); `stored` the row it replaces. The
// attribute selection is the one the agent will have after the write: `next.settings` when it
// replaces the bag, or `selectionFrom` when the caller holds a partial patch.
export function assertConditionalTexts(
  next: { systemPrompt?: string; settings?: unknown },
  stored: { systemPrompt?: string | null; settings?: unknown } = {},
  selectionFrom?: unknown,
): void {
  const settingsAfter =
    selectionFrom !== undefined
      ? selectionFrom
      : next.settings !== undefined
        ? next.settings
        : stored.settings;
  const selection = readAttributeContextConfig(settingsAfter);
  const attributes = {
    contact: selection.contact,
    conversation: selection.conversation,
  };
  const judge = (text: ConditionalTextField) => {
    const issue = checkConditionalBlocks(text.value, {
      attributes,
      ...text.surface,
    });
    if (issue) {
      throw new ConditionalTextError(text.path, issue, issue.line ?? 1);
    }
  };
  if (
    next.systemPrompt !== undefined &&
    next.systemPrompt !== stored.systemPrompt
  ) {
    judge({ path: "systemPrompt", value: next.systemPrompt });
  }
  if (next.settings === undefined) return;
  const before = new Map(
    conditionalTextFields(stored.settings).map((f) => [f.path, f.value]),
  );
  for (const field of conditionalTextFields(next.settings)) {
    if (before.get(field.path) === field.value) continue;
    judge(field);
  }
}
