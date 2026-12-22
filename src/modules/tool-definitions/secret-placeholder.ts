// The `{{secret}}` family of HTTP tool placeholders, in ONE place for the runtime (graph/tools/http.ts),
// the write-time readers (normalize.ts, credential-wiring.ts, service.ts) and the console.
//
//   {{secret}}          the whole value of a single-value credential.
//   {{secret.<field>}}  one field of a `multi_field` credential (operator-defined field names).
//
// The dot is accepted ONLY after `secret` and `proactive` (./proactive-placeholder.ts): every other
// placeholder keeps the old `[a-zA-Z0-9_]+` grammar, so a template that happened to carry `{{contact.name}}` stays literal text exactly as before.

import { PROACTIVE_NAME_SOURCE } from "./proactive-placeholder";

export const SECRET_VAR = "secret";
const SECRET_FIELD_PREFIX = "secret.";

// A field name the operator may define on a `multi_field` credential: the characters a placeholder
// name can carry, so every stored field is addressable as `{{secret.<field>}}`.
export const SECRET_FIELD_NAME_RE = /^[a-zA-Z0-9_]{1,64}$/;

// The name group of a placeholder, as a regex SOURCE so each reader compiles its own flags.
export const PLACEHOLDER_NAME_SOURCE = `secret\\.[a-zA-Z0-9_]+|${PROACTIVE_NAME_SOURCE}|[a-zA-Z0-9_]+`;

// Whether a placeholder name reads the credential (`secret` or `secret.<field>`).
export function isSecretName(name: string): boolean {
  return name === SECRET_VAR || name.startsWith(SECRET_FIELD_PREFIX);
}

// The field a `secret.<field>` placeholder name reads, or null for any other name.
export function secretFieldOf(name: string): string | null {
  return name.startsWith(SECRET_FIELD_PREFIX)
    ? name.slice(SECRET_FIELD_PREFIX.length)
    : null;
}

export function secretFieldToken(field: string): string {
  return `{{${SECRET_FIELD_PREFIX}${field}}}`;
}
