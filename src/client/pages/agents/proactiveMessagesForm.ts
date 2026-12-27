// The proactive message form's state and what it sends (./ProactiveMessagesTab.tsx). Pure, so the
// mapping from the template's variables to the body the API takes is testable without a browser.

import {
  ACTION_RETRY_ATTEMPTS_MAX,
  ACTION_RETRY_ATTEMPTS_MIN,
  ACTION_RETRY_DEFAULT,
  ACTION_RETRY_WINDOW_SECONDS_MAX,
  ACTION_RETRY_WINDOW_SECONDS_MIN,
  type ProactiveActionBehavior,
  type ProactiveContent,
  type ProactiveOptionBehavior,
  requiredDataFields,
  unknownPlaceholder,
} from "@/modules/proactive-messages/definition";

export interface ProactiveTemplateDef {
  name: string;
  language: string;
  category: string;
  parameterFormat: "POSITIONAL" | "NAMED";
  header: { format: string; text: string | null } | null;
  body: string | null;
  buttons: Array<{ type: string; text: string; url: string | null }>;
  examples: { header: string[]; body: string[]; buttons: string[] };
}

export interface ProactiveInboxView {
  id: string;
  name: string | null;
  // What the inbox sends, null for one no proactive message goes out on.
  content: "template" | "text" | null;
  textReach: "anyone" | "existing_conversation" | null;
  banRisk: boolean;
  templates: ProactiveTemplateDef[];
  templatesRead: boolean;
}

// The inboxes as just read, each one whose templates Chatwoot did not answer with the ones read before.
export function keepTemplatesRead(
  answered: ProactiveInboxView[],
  before: readonly ProactiveInboxView[],
): ProactiveInboxView[] {
  return answered.map((i) =>
    i.templatesRead === false
      ? {
          ...i,
          templates: before.find((b) => b.id === i.id)?.templates ?? [],
        }
      : i,
  );
}

export interface ProactiveOptionView {
  index: number;
  text: string;
  behavior: ProactiveOptionBehavior;
}

// A tool a fixed action can run, as the picker lists it: an HTTP tool or a code tool of the
// workspace, with the arguments it declares.
export interface ActionToolView {
  kind: "http" | "code";
  id: string;
  label: string;
  enabled: boolean;
  argNames: string[];
}

export interface ProactiveForm {
  key: string;
  name: string;
  inboxId: string;
  description: string;
  // Kept while the inbox picked is one that sends a template, and left out of what is saved then.
  text: string;
  templateKey: string;
  templateName: string;
  templateLanguage: string;
  templateCategory: string;
  bodyFields: string[];
  headerFields: string[];
  buttonFields: string[];
  options: ProactiveOptionView[];
  // As typed, so the field can be cleared while editing.
  answerWindowHours: string;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

function placeholders(text: string | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const k = m[1] as string;
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function templateKey(t: { name: string; language: string }): string {
  return `${t.name}\u0000${t.language}`;
}

// The variables the operator maps, by component, in the order the template reads them.
export function templateVariables(t: ProactiveTemplateDef): {
  header: string[];
  body: string[];
} {
  return {
    header:
      t.header?.format === "TEXT" || t.header?.format === undefined
        ? placeholders(t.header?.text ?? null)
        : [],
    body: placeholders(t.body),
  };
}

export function emptyProactiveForm(
  inboxes: readonly ProactiveInboxView[],
): ProactiveForm {
  const first = inboxes.find((i) => i.content !== null) ?? inboxes[0];
  return {
    key: "",
    name: "",
    inboxId: first?.id ?? "",
    description: "",
    text: "",
    templateKey: "",
    templateName: "",
    templateLanguage: "",
    templateCategory: "",
    bodyFields: [],
    headerFields: [],
    buttonFields: [],
    options: [],
    answerWindowHours: "168",
  };
}

// A template picked: its variables start mapped to fields of the same name (a NAMED template's own
// names, `field_1`... for a positional one), and its quick-reply buttons become the options.
export function formFromTemplate(
  form: ProactiveForm,
  t: ProactiveTemplateDef,
): ProactiveForm {
  const vars = templateVariables(t);
  const named = (names: string[], prefix: string) =>
    names.map((n) => (t.parameterFormat === "NAMED" ? n : `${prefix}${n}`));
  return {
    ...form,
    templateKey: templateKey(t),
    templateName: t.name,
    templateLanguage: t.language,
    templateCategory: t.category,
    bodyFields: named(vars.body, "field_"),
    headerFields: named(vars.header, "header_"),
    buttonFields: t.buttons.map((b, i) =>
      b.type === "URL" && b.url?.includes("{{") ? `link_${i + 1}` : "",
    ),
    options: t.buttons.flatMap((b, index) =>
      b.type === "QUICK_REPLY"
        ? [
            {
              index,
              text: b.text,
              behavior: { type: "agent" } as ProactiveOptionBehavior,
            },
          ]
        : [],
    ),
  };
}

export function formFromDefinition(d: {
  key: string;
  name: string;
  inboxId: string | null;
  description: string;
  template: {
    name: string;
    language: string;
    category: string;
    bodyFields: string[];
    headerFields: string[];
    buttonFields: string[];
  } | null;
  text: string | null;
  options: Array<{
    index: number;
    text: string;
    behavior: ProactiveOptionBehavior;
  }>;
  answerWindowHours: number;
}): ProactiveForm {
  return {
    key: d.key,
    name: d.name,
    inboxId: d.inboxId ?? "",
    description: d.description,
    text: d.text ?? "",
    templateKey: d.template ? templateKey(d.template) : "",
    templateName: d.template?.name ?? "",
    templateLanguage: d.template?.language ?? "",
    templateCategory: d.template?.category ?? "",
    bodyFields: d.template?.bodyFields ?? [],
    headerFields: d.template?.headerFields ?? [],
    buttonFields: d.template?.buttonFields ?? [],
    options: d.options.map((o) => ({
      index: o.index,
      text: o.text,
      // An API of an earlier release (a rolling deploy, a rollback) sends an action without `retry`
      // and `onFailure`: the editor takes their defaults instead of failing on them.
      behavior:
        o.behavior.type === "action"
          ? {
              ...o.behavior,
              retry: o.behavior.retry ?? { ...ACTION_RETRY_DEFAULT },
              onFailure: o.behavior.onFailure ?? {
                labels: [],
                handoffTeamId: null,
              },
            }
          : o.behavior,
    })),
    answerWindowHours: String(d.answerWindowHours),
  };
}

// The form with no template picked: the picker's value and everything that came from the template
// (its name, language and category, the variable mappings, the options), so nothing of a template
// the picker no longer shows is saved.
export function withoutTemplate(form: ProactiveForm): ProactiveForm {
  return {
    ...form,
    templateKey: "",
    templateName: "",
    templateLanguage: "",
    templateCategory: "",
    bodyFields: [],
    headerFields: [],
    buttonFields: [],
    options: [],
  };
}

// Whether the form can be saved: a key, a name, and what the inbox sends, a template the picker shows as
// chosen or a text with no placeholder but the data's. An inbox that sends neither has a warning that
// says so.
export function proactiveFormReady(
  form: ProactiveForm,
  inbox: Pick<ProactiveInboxView, "content"> | null,
): boolean {
  if (!form.key.trim() || !form.name.trim() || !form.inboxId) return false;
  if (!inbox?.content) return false;
  if (inbox.content === "text")
    return form.text.trim() !== "" && unknownPlaceholder(form.text) === null;
  if (form.options.some((o) => optionProblem(o) !== null)) return false;
  return form.templateKey !== "" && form.templateName !== "";
}

// The argument names a tool declares: the keys of its field map, less the fields an HTTP tool fills
// with a fixed value, which the runtime sends without asking for them.
export function toolArgNames(inputSchema: unknown): string[] {
  if (!inputSchema || typeof inputSchema !== "object") return [];
  return Object.entries(inputSchema as Record<string, unknown>)
    .filter(
      ([, v]) =>
        !(
          v &&
          typeof v === "object" &&
          (v as { source?: unknown }).source === "fixed"
        ),
    )
    .map(([k]) => k);
}

// A fresh fixed action, with no tool picked yet.
export function emptyActionBehavior(): ProactiveActionBehavior {
  return {
    type: "action",
    tool: { kind: "http", id: "" },
    args: {},
    handoffTeamId: null,
    labels: [],
    resolve: false,
    retry: { ...ACTION_RETRY_DEFAULT },
    onFailure: { labels: [], handoffTeamId: null },
    reply: { success: "", failure: "", field: null },
  };
}

// The option switched between a fixed action and the agent. Switching back to the agent drops the
// action's settings, so nothing hidden is saved.
export function withBehaviorType(
  option: ProactiveOptionView,
  type: "agent" | "action",
): ProactiveOptionView {
  if (option.behavior.type === type) return option;
  return {
    ...option,
    behavior: type === "agent" ? { type: "agent" } : emptyActionBehavior(),
  };
}

// A tool picked for a fixed action: one argument per name it declares, each starting mapped to the
// data field of the same name, and a value already typed for a name the new tool also has kept.
export function withActionTool(
  behavior: ProactiveActionBehavior,
  tool: Pick<ActionToolView, "kind" | "id" | "argNames"> | null,
): ProactiveActionBehavior {
  if (!tool) return { ...behavior, tool: { kind: "http", id: "" }, args: {} };
  const args: Record<string, string> = {};
  for (const name of tool.argNames)
    args[name] = behavior.args[name] ?? `{{data.${name}}}`;
  return { ...behavior, tool: { kind: tool.kind, id: tool.id }, args };
}

// Why an option cannot be saved yet, or null: a fixed action needs a tool, both answer texts, and a
// retry within its bounds when the retry is on.
export function optionProblem(
  option: ProactiveOptionView,
): "tool" | "success" | "failure" | "attempts" | "window" | null {
  const b = option.behavior;
  if (b.type !== "action") return null;
  if (!b.tool.id) return "tool";
  if (!b.reply.success.trim()) return "success";
  if (!b.reply.failure.trim()) return "failure";
  if (b.retry.enabled) {
    const inRange = (v: number, min: number, max: number) =>
      Number.isInteger(v) && v >= min && v <= max;
    if (
      !inRange(
        b.retry.attempts,
        ACTION_RETRY_ATTEMPTS_MIN,
        ACTION_RETRY_ATTEMPTS_MAX,
      )
    )
      return "attempts";
    if (
      !inRange(
        b.retry.windowSeconds,
        ACTION_RETRY_WINDOW_SECONDS_MIN,
        ACTION_RETRY_WINDOW_SECONDS_MAX,
      )
    )
      return "window";
  }
  return null;
}

export function toolPickerValue(t: { kind: string; id: string }): string {
  return t.id ? `${t.kind}:${t.id}` : "";
}

export function tapOutcomeVariant(
  outcome: string,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (outcome) {
    case "succeeded":
      return "success";
    case "running":
      return "info";
    case "repeated":
      return "warning";
    case "repeat_unsent":
      return "error";
    case "failed":
      return "error";
    default:
      return "secondary";
  }
}

// The receptor address shown for the integration picked: only the one fetched FOR it, so a switch
// never shows or copies the previous integration's address while the new one loads.
export function receptorUrlFor(
  fetched: { integrationId: string; url: string | null } | null,
  integrationId: string,
): string | null {
  return fetched && fetched.integrationId === integrationId
    ? fetched.url
    : null;
}

function validOr(v: number, min: number, max: number, fallback: number) {
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback;
}

// The body of a save: what the inbox sends, and nothing of the other content.
export function proactiveFormBody(
  f: ProactiveForm,
  content: "template" | "text" = "template",
) {
  if (content === "text")
    return {
      key: f.key.trim(),
      name: f.name.trim(),
      inboxId: f.inboxId,
      description: f.description,
      template: null,
      text: f.text.trim(),
      options: [],
      answerWindowHours: Number(f.answerWindowHours) || 168,
    };
  return {
    key: f.key.trim(),
    name: f.name.trim(),
    inboxId: f.inboxId,
    description: f.description,
    template: {
      name: f.templateName,
      language: f.templateLanguage,
      category: f.templateCategory,
      bodyFields: f.bodyFields.map((x) => x.trim()),
      headerFields: f.headerFields.map((x) => x.trim()),
      buttonFields: f.buttonFields.map((x) => x.trim()),
    },
    text: null,
    options: f.options.map((o) =>
      o.behavior.type === "action"
        ? {
            ...o,
            behavior: {
              ...o.behavior,
              args: Object.fromEntries(
                Object.entries(o.behavior.args)
                  .map(([k, v]) => [k, v.trim()] as const)
                  .filter(([, v]) => v !== ""),
              ),
              labels: o.behavior.labels
                .map((l) => l.trim())
                .filter((l) => l !== ""),
              // NOTE: a retry switched off keeps its numbers, but they are sent only when valid: the
              // save would refuse a number the screen no longer shows as a problem.
              retry: o.behavior.retry.enabled
                ? o.behavior.retry
                : {
                    enabled: false,
                    attempts: validOr(
                      o.behavior.retry.attempts,
                      ACTION_RETRY_ATTEMPTS_MIN,
                      ACTION_RETRY_ATTEMPTS_MAX,
                      ACTION_RETRY_DEFAULT.attempts,
                    ),
                    windowSeconds: validOr(
                      o.behavior.retry.windowSeconds,
                      ACTION_RETRY_WINDOW_SECONDS_MIN,
                      ACTION_RETRY_WINDOW_SECONDS_MAX,
                      ACTION_RETRY_DEFAULT.windowSeconds,
                    ),
                  },
              onFailure: {
                labels: o.behavior.onFailure.labels
                  .map((l) => l.trim())
                  .filter((l) => l !== ""),
                handoffTeamId: o.behavior.onFailure.handoffTeamId,
              },
              reply: {
                success: o.behavior.reply.success.trim(),
                failure: o.behavior.reply.failure.trim(),
                field: o.behavior.reply.field?.trim() || null,
              },
            },
          }
        : o,
    ),
    answerWindowHours: Number(f.answerWindowHours) || 168,
  };
}

// What the external system posts, with every data field the message needs.
export function examplePayload(
  key: string,
  content: ProactiveContent,
): Record<string, unknown> {
  const data = Object.fromEntries(
    requiredDataFields(content).map((f) => [f, "..."]),
  );
  return {
    event_id: "unique-id-of-this-send",
    kind: "proactive_message",
    message: key,
    to: { phone: "+5521999999999" },
    data,
  };
}

export function dispatchStatusVariant(
  status: string,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (status) {
    case "sent":
    case "delivered":
    case "read":
      return "success";
    case "queued":
    case "sending":
      return "info";
    case "not_sent":
      return "warning";
    case "failed":
    case "refused":
      return "error";
    default:
      return "secondary";
  }
}
