// The proactive message form's state and what it sends (./ProactiveMessagesTab.tsx). Pure, so the
// mapping from the template's variables to the body the API takes is testable without a browser.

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
  supportsTemplates: boolean;
  templates: ProactiveTemplateDef[];
  templatesRead: boolean;
}

export interface ProactiveOptionView {
  index: number;
  text: string;
  behavior: { type: "agent" };
}

export interface ProactiveForm {
  key: string;
  name: string;
  inboxId: string;
  description: string;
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
  const first = inboxes.find((i) => i.supportsTemplates) ?? inboxes[0];
  return {
    key: "",
    name: "",
    inboxId: first?.id ?? "",
    description: "",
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
        ? [{ index, text: b.text, behavior: { type: "agent" as const } }]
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
  options: Array<{ index: number; text: string; behavior: { type: string } }>;
  answerWindowHours: number;
}): ProactiveForm {
  return {
    key: d.key,
    name: d.name,
    inboxId: d.inboxId ?? "",
    description: d.description,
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
      behavior: { type: "agent" as const },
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

// Whether the form can be saved: a key, a name, an inbox that sends templates, and a template the
// picker shows as chosen. An inbox that cannot send has no picker, and its warning says why.
export function proactiveFormReady(
  form: ProactiveForm,
  inbox: Pick<ProactiveInboxView, "supportsTemplates"> | null,
): boolean {
  if (!form.key.trim() || !form.name.trim() || !form.inboxId) return false;
  if (!inbox?.supportsTemplates) return false;
  return form.templateKey !== "" && form.templateName !== "";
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

export function proactiveFormBody(f: ProactiveForm) {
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
    options: f.options,
    answerWindowHours: Number(f.answerWindowHours) || 168,
  };
}

// What the external system posts, with every data field the template needs.
export function examplePayload(
  key: string,
  template: {
    bodyFields: string[];
    headerFields: string[];
    buttonFields: string[];
  },
): Record<string, unknown> {
  const data: Record<string, string> = {};
  for (const f of [
    ...template.headerFields,
    ...template.bodyFields,
    ...template.buttonFields,
  ])
    if (f) data[f] = "...";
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
