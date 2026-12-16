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

// What a tap on an option runs. Only `agent` exists now: the tap reaches the agent as the customer's
// answer, and the agent decides. The field is an object so a fixed action can carry its own settings.
export const OPTION_BEHAVIORS = ["agent"] as const;
export type OptionBehaviorType = (typeof OPTION_BEHAVIORS)[number];

// One option per template button, by the button's position in the template.
export interface ProactiveOption {
  index: number;
  text: string;
  behavior: { type: OptionBehaviorType };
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

export const proactiveOptionSchema = z.object({
  index: z
    .number()
    .int()
    .min(0)
    .max(PROACTIVE_OPTIONS_MAX - 1),
  text: z.string().trim().min(1).max(64),
  behavior: z
    .object({ type: z.enum(OPTION_BEHAVIORS) })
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
