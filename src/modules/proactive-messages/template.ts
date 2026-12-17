import {
  findTemplateDefinition,
  renderTemplateText,
  type TemplateChoice,
  type TemplateDefinition,
  type TemplatePayload,
  templateChoiceProblem,
  templatePlaceholders,
} from "@/modules/service-window/service";
import {
  dataFieldText,
  optionKey,
  type ProactiveOption,
  type ProactiveTemplate,
} from "./definition";

// The template a definition sends, filled from one dispatch's data. Pure, over the inbox's synced
// definitions (the ones the service window reads), so a NAMED template is keyed by name and the text
// recorded is the text the customer reads.

// The choice the service window's own check reads, with each variable standing for its field: the
// check counts variables and buttons, and a field name is never blank.
export function asTemplateChoice(t: ProactiveTemplate): TemplateChoice {
  const ref = (f: string) => `{{${f}}}`;
  return {
    name: t.name,
    language: t.language,
    category: t.category,
    params: t.bodyFields.map(ref),
    headerParams: t.headerFields.map(ref),
    buttonParams: t.buttonFields.map((f) => (f === "" ? "" : ref(f))),
    content: null,
  };
}

// Why this template cannot be sent with the inbox's synced templates, or null.
export function proactiveTemplateProblem(
  t: ProactiveTemplate,
  defs: readonly TemplateDefinition[],
) {
  return templateChoiceProblem(asTemplateChoice(t), defs);
}

// Why these options do not fit the template, or null. A tap names its option by the button's text,
// so each option must be the quick-reply button at its index and no two may share a text: otherwise
// a tap on one button would run another's action. The text rule is checked only against a template
// that can be found (`defs` read and naming it), and the uniqueness always. Asked at the save
// (service.ts) and again right before a send (dispatch.ts): a save made while the templates could not
// be read went through unchecked.
export function proactiveOptionsProblem(
  t: Pick<ProactiveTemplate, "name" | "language">,
  options: readonly ProactiveOption[],
  defs: readonly TemplateDefinition[] | null,
): {
  key:
    | "proactiveOptionNoButton"
    | "proactiveOptionTextMismatch"
    | "proactiveOptionTextRepeated";
  message: string;
  params: Record<string, string | number>;
} | null {
  const texts = new Set<string>();
  for (const o of options) {
    const key = optionKey(o.text);
    if (texts.has(key))
      return {
        key: "proactiveOptionTextRepeated",
        message: `two options read "${o.text}"`,
        params: { text: o.text },
      };
    texts.add(key);
  }
  const def = defs ? findTemplateDefinition(defs, t.name, t.language) : null;
  if (!def) return null;
  for (const o of options) {
    const button = def.buttons[o.index];
    if (button?.type !== "QUICK_REPLY")
      return {
        key: "proactiveOptionNoButton",
        message: `option ${o.index + 1} names no quick-reply button of template "${t.name}"`,
        params: { index: o.index + 1, name: t.name },
      };
    if (optionKey(button.text) !== optionKey(o.text))
      return {
        key: "proactiveOptionTextMismatch",
        message: `option ${o.index + 1} is "${o.text}" but that button of template "${t.name}" reads "${button.text}"`,
        params: { index: o.index + 1, text: o.text, button: button.text },
      };
  }
  return null;
}

// Null when a field the template needs is missing from the data: nothing is sent with a hole in it.
export function buildProactivePayload(
  t: ProactiveTemplate,
  data: Record<string, unknown>,
  defs: readonly TemplateDefinition[],
): TemplatePayload | null {
  const fill = (fields: string[]) => fields.map((f) => dataFieldText(data, f));
  const body = fill(t.bodyFields);
  const header = fill(t.headerFields);
  const buttons = t.buttonFields.map((f) =>
    f === "" ? "" : dataFieldText(data, f),
  );
  if (
    body.some((v) => v === null) ||
    header.some((v) => v === null) ||
    buttons.some((v) => v === null)
  )
    return null;
  const bodyValues = body as string[];
  const headerValues = header as string[];
  const def = findTemplateDefinition(defs, t.name, t.language);
  const keyed = (values: string[], text: string | null) => {
    const names =
      def?.parameterFormat === "NAMED" ? templatePlaceholders(text) : [];
    const out: Record<string, string> = {};
    values.forEach((v, i) => {
      out[names[i] ?? String(i + 1)] = v;
    });
    return out;
  };
  const processedParams: TemplatePayload["processedParams"] = {
    body: keyed(bodyValues, def?.body ?? null),
  };
  if (headerValues.length > 0)
    processedParams.header = keyed(headerValues, def?.header?.text ?? null);
  const buttonValues = buttons as string[];
  const lastButton = buttonValues.findLastIndex((p) => p.trim() !== "");
  if (lastButton >= 0) {
    processedParams.buttons = buttonValues
      .filter((_, i) => i <= lastButton)
      .map((p) =>
        p.trim() ? { type: "url", parameter: p.trim() } : { type: "static" },
      );
  }
  const content = def
    ? renderTemplateText(def, { body: bodyValues, header: headerValues })
    : [...headerValues, ...bodyValues].join("\n") || t.name;
  return {
    content,
    name: t.name,
    category: t.category,
    language: t.language,
    processedParams,
  };
}

// The options a template's buttons offer, one per quick-reply button, by position. What the editor
// starts a definition from, and what a save checks the stored options against.
export function templateButtonOptions(
  def: TemplateDefinition,
): ProactiveOption[] {
  return def.buttons.flatMap((b, index) =>
    b.type === "QUICK_REPLY"
      ? [{ index, text: b.text, behavior: { type: "agent" as const } }]
      : [],
  );
}
