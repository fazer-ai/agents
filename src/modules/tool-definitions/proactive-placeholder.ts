// `{{proactive.<field>}}`: a value from the `data` of a proactive message sent in the conversation
// (docs/proactive-messages.md, "The data in a tool the agent calls"), resolved by code and never by the
// model. The grammar and the reading of a value, in ONE place for the runtime, the write-time readers
// and the console. Pure and dependency-free: safe to import from the client bundle.

export const PROACTIVE_PREFIX = "proactive.";

// Any key the external system may send, with no brace and no blank at its ends. Wider than a template
// variable's own field pattern: the receptor stores the `data` object with whatever keys it carries.
const FIELD_SOURCE = "[^\\s{}](?:[^{}\\r\\n]{0,198}[^\\s{}])?";

// The alternative `PLACEHOLDER_NAME_SOURCE` takes for this family.
export const PROACTIVE_NAME_SOURCE = `proactive\\.${FIELD_SOURCE}`;

const FIELD_RE = new RegExp(`^${FIELD_SOURCE}$`);
// Any token of the family, closed or cut short by a brace. Bounded, so a text of openings that never
// close is read once.
const ANY_TOKEN = /\{\{\s*(proactive\.[^{}]{0,400})(\}\})?/g;

export function isProactiveFieldName(field: string): boolean {
  return FIELD_RE.test(field);
}

export function isProactiveName(name: string): boolean {
  return name.startsWith(PROACTIVE_PREFIX);
}

// The data field a `proactive.<field>` name reads, or null for any other name.
export function proactiveFieldOf(name: string): string | null {
  return isProactiveName(name) ? name.slice(PROACTIVE_PREFIX.length) : null;
}

export function proactiveToken(field: string): string {
  return `{{${PROACTIVE_PREFIX}${field}}}`;
}

// The first `{{proactive.…}}` of a text that names no field the grammar reads. It would go out as
// literal text, so the write refuses it.
export function malformedProactiveToken(text: string): string | null {
  for (const m of text.matchAll(ANY_TOKEN)) {
    const field = (m[1] as string).trimEnd().slice(PROACTIVE_PREFIX.length);
    if (!m[2] || !isProactiveFieldName(field)) return m[0];
  }
  return null;
}

// Whether a text that takes no message's data tries to read it.
export function hasProactiveToken(text: string): boolean {
  return text.search(ANY_TOKEN) !== -1;
}

// The named fields as the data holds them, or null when one is not carried: absent, null or blank text.
export function carriedProactiveFields(
  data: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> | null {
  const out: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    if (!Object.hasOwn(data, field)) return null;
    const v = data[field];
    if (v === null || v === undefined) return null;
    if (typeof v === "string" && v.trim() === "") return null;
    out[field] = v;
  }
  return out;
}

// A carried value as the text a template interpolates.
export function proactiveValueText(v: unknown): string {
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

// Reads the named fields off the message that counts for the conversation, or null when none does.
export type ProactiveDataReader = (
  fields: readonly string[],
) => Promise<Record<string, unknown> | null>;

// Why a tool that reads them did not run, in the words the model can pass on.
export function noProactiveMessage(fields: readonly string[]): string {
  const names = fields.map(proactiveToken).join(", ");
  return `it uses ${names}, and no message sent to this customer in this conversation, still inside its answer window, carries ${fields.length > 1 ? "them all" : "it"}`;
}
