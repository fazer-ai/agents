import { z } from "zod";

// The prefix of a proactive dispatch's send id, the name its template carries in `content_attributes`.
export const PROACTIVE_SEND_ID_PREFIX = "proactive:";

// The shape of a proactive message definition (docs/proactive-messages.md), pure: what is stored, how
// a write is read, and which data fields a dispatch must carry. No database, no channel.

export const PROACTIVE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const PROACTIVE_FIELD_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
export const PROACTIVE_NAME_MAX = 120;
export const PROACTIVE_DESCRIPTION_MAX = 2000;
export const PROACTIVE_OPTIONS_MAX = 10;
export const ANSWER_WINDOW_HOURS_DEFAULT = 168;
export const ANSWER_WINDOW_HOURS_MIN = 1;
export const ANSWER_WINDOW_HOURS_MAX = 720;

// The approved template, and for each of its variables the field of the dispatch data that fills it:
// one entry per body placeholder and per header placeholder, in the order they appear, and one per
// button (the field that ends a dynamic URL button, "" for a button that takes nothing).
export interface ProactiveTemplate {
  name: string;
  language: string;
  category: string;
  bodyFields: string[];
  headerFields: string[];
  buttonFields: string[];
}

// What a tap on an option runs. `agent`: the tap reaches the agent as the customer's answer, and the
// agent decides. `action`: one of the account's tools runs with arguments filled from the dispatch
// data, with no model turn, and the customer gets a fixed text back.
export const OPTION_BEHAVIORS = ["agent", "action"] as const;
export type OptionBehaviorType = (typeof OPTION_BEHAVIORS)[number];

export const ACTION_TOOL_KINDS = ["http", "code"] as const;
export type ActionToolKind = (typeof ACTION_TOOL_KINDS)[number];
export const ACTION_ARGS_MAX = 30;
export const ACTION_ARG_VALUE_MAX = 1000;
export const ACTION_LABELS_MAX = 10;
export const ACTION_REPLY_MAX = 1000;

// A fixed action: the tool, the value of each of its arguments (text that may carry
// `{{data.<field>}}`), what else happens after a success, and the text the customer gets back.
export interface ProactiveActionBehavior {
  type: "action";
  tool: { kind: ActionToolKind; id: string };
  args: Record<string, string>;
  handoffTeamId: number | null;
  labels: string[];
  resolve: boolean;
  reply: {
    success: string;
    failure: string;
    // A path into the tool's answer whose value is sent instead of the success text, when present.
    field: string | null;
  };
}

export type ProactiveOptionBehavior =
  | { type: "agent" }
  | ProactiveActionBehavior;

// One option per template button, by the button's position in the template.
export interface ProactiveOption {
  index: number;
  text: string;
  behavior: ProactiveOptionBehavior;
}

const fieldName = z.string().regex(PROACTIVE_FIELD_PATTERN);

export const proactiveTemplateSchema = z.object({
  name: z.string().trim().min(1).max(512),
  language: z.string().trim().min(1).max(32),
  category: z.string().trim().min(1).max(64),
  bodyFields: z.array(fieldName).max(30).default([]),
  headerFields: z.array(fieldName).max(5).default([]),
  buttonFields: z
    .array(z.union([fieldName, z.literal("")]))
    .max(10)
    .default([]),
});

const ARG_NAME = /^[A-Za-z0-9_]{1,64}$/;
const FIELD_PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;

const actionBehaviorSchema = z.object({
  type: z.literal("action"),
  tool: z.object({
    kind: z.enum(ACTION_TOOL_KINDS),
    id: z.string().regex(/^\d{1,18}$/),
  }),
  args: z
    .record(z.string().regex(ARG_NAME), z.string().max(ACTION_ARG_VALUE_MAX))
    .refine((a) => Object.keys(a).length <= ACTION_ARGS_MAX, {
      message: `at most ${ACTION_ARGS_MAX} arguments`,
    })
    .default({}),
  handoffTeamId: z.number().int().positive().nullable().default(null),
  labels: z
    .array(z.string().trim().min(1).max(255))
    .max(ACTION_LABELS_MAX)
    .default([]),
  resolve: z.boolean().default(false),
  reply: z.object({
    success: z.string().trim().min(1).max(ACTION_REPLY_MAX),
    failure: z.string().trim().min(1).max(ACTION_REPLY_MAX),
    field: z
      .string()
      .trim()
      .max(200)
      .regex(FIELD_PATH)
      .nullable()
      .default(null),
  }),
});

export const proactiveOptionSchema = z.object({
  index: z
    .number()
    .int()
    .min(0)
    .max(PROACTIVE_OPTIONS_MAX - 1),
  text: z.string().trim().min(1).max(64),
  behavior: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("agent") }),
      actionBehaviorSchema,
    ])
    .default({ type: "agent" }),
});

// The fields of a definition with no defaults. A patch is read from these alone: a default applied to a
// field the patch left out would overwrite the stored value with it.
const definitionFields = {
  key: z.string().regex(PROACTIVE_KEY_PATTERN),
  name: z.string().trim().min(1).max(PROACTIVE_NAME_MAX),
  inboxId: z.string().regex(/^\d+$/),
  description: z.string().max(PROACTIVE_DESCRIPTION_MAX),
  template: proactiveTemplateSchema,
  options: z.array(proactiveOptionSchema).max(PROACTIVE_OPTIONS_MAX),
  answerWindowHours: z
    .number()
    .int()
    .min(ANSWER_WINDOW_HOURS_MIN)
    .max(ANSWER_WINDOW_HOURS_MAX),
};

export const proactiveDefinitionWriteSchema = z.object({
  ...definitionFields,
  description: definitionFields.description.default(""),
  options: definitionFields.options.default([]),
  answerWindowHours: definitionFields.answerWindowHours.default(
    ANSWER_WINDOW_HOURS_DEFAULT,
  ),
});
export type ProactiveDefinitionWrite = z.input<
  typeof proactiveDefinitionWriteSchema
>;
export type ProactiveDefinitionInput = z.output<
  typeof proactiveDefinitionWriteSchema
>;

export const proactiveDefinitionPatchSchema = z
  .object(definitionFields)
  .partial()
  .strict();
export type ProactiveDefinitionPatch = z.input<
  typeof proactiveDefinitionPatchSchema
>;

// A stored template read back, or null when the row holds none (or one this version cannot read).
export function readProactiveTemplate(raw: unknown): ProactiveTemplate | null {
  const parsed = proactiveTemplateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readProactiveOptions(raw: unknown): ProactiveOption[] {
  const parsed = z.array(proactiveOptionSchema).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

// Every data field the template needs, in the order the template reads them, each once.
export function requiredDataFields(template: ProactiveTemplate): string[] {
  const out: string[] = [];
  for (const f of [
    ...template.headerFields,
    ...template.bodyFields,
    ...template.buttonFields,
  ]) {
    if (f !== "" && !out.includes(f)) out.push(f);
  }
  return out;
}

// The value a data field holds as the text that fills a variable: a string, or a number or boolean
// written as text. Anything else, and a blank string, is missing: WhatsApp refuses an empty variable.
export function dataFieldText(
  data: Record<string, unknown>,
  field: string,
): string | null {
  const v = data[field];
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  return null;
}

export function missingDataFields(
  template: ProactiveTemplate,
  data: Record<string, unknown>,
): string[] {
  return requiredDataFields(template).filter(
    (f) => dataFieldText(data, f) === null,
  );
}

// The phone the event names, as WhatsApp reads it: `+` and 8 to 15 digits, the country code
// first. Spaces, dashes, dots and parentheses are dropped, and a number with no `+` is read with
// one. Null for anything else, which the receptor refuses before anything is recorded as sent.
export function normalizePhone(raw: string): string | null {
  const stripped = raw.trim().replace(/[\s().-]/g, "");
  const digits = stripped.startsWith("+") ? stripped.slice(1) : stripped;
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return `+${digits}`;
}

const DATA_PLACEHOLDER = /\{\{\s*data\.([A-Za-z0-9_.-]{1,64})\s*\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{\s*data\.([A-Za-z0-9_.-]{1,64})\s*\}\}$/;

// The arguments a fixed action hands its tool, from the dispatch data. A value that is a single
// placeholder takes the field as the data holds it (a number stays a number), so a tool's integer
// argument can be filled. Otherwise each placeholder is replaced by the field as text. An argument whose
// only placeholder names a field the data lacks is left out, so the tool's own schema says what is
// missing, instead of receiving an empty value it would take as an answer.
export function renderActionArgs(
  args: Record<string, string>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, template] of Object.entries(args)) {
    const whole = WHOLE_PLACEHOLDER.exec(template.trim());
    if (whole) {
      const v = data[whole[1] as string];
      if (
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v))
      )
        out[name] = v;
      continue;
    }
    out[name] = template.replace(
      DATA_PLACEHOLDER,
      (_m, field: string) => dataFieldText(data, field) ?? "",
    );
  }
  return out;
}

// The identity of an option across edits: its button's text, normalized, which is the payload
// WhatsApp answers a tap with (a send sets no payload of its own on a quick-reply button). A tap is
// matched by it and a fixed action runs at most once per dispatch and per it, never by the option's
// index, which a later template can give to another button.
export function optionKey(text: string): string {
  return text.normalize("NFC").trim();
}

// The option a tap names, by its button's payload. Null when no option is that button, and when more
// than one is: an ambiguous tap is an ordinary message for the agent, never a guess at an action.
export function optionForTap(
  options: readonly ProactiveOption[],
  buttonId: string,
): ProactiveOption | null {
  const id = optionKey(buttonId);
  if (id === "") return null;
  const named = options.filter((o) => optionKey(o.text) === id);
  return named.length === 1 ? (named[0] as ProactiveOption) : null;
}
