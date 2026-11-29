// The author of an inbound message as the media quarantine reads it: THE ONLY READER of a message's
// sender fields for that decision, on every path that reads a customer's file (webhook, debounce,
// replay, occurrence recovery, case carry), fenced by the lint plugin no-inbound-author-outside-resolver.
// A closed rule over the shapes Chatwoot sends (docs/media-quarantine.md, "Who the file is from"): a
// contact id only when a known shape states it with certainty, else `unknown`, whose file is held
// whenever any quarantine is in force on the instance.

export type InboundAuthor =
  | { kind: "contact"; chatwootContactId: number }
  | { kind: "not_contact" }
  | { kind: "unknown" };

export const UNKNOWN_AUTHOR: InboundAuthor = { kind: "unknown" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function idOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  if (typeof v === "string" && /^[1-9]\d*$/.test(v)) return Number(v);
  return null;
}

type Kind = "contact" | "user" | "agent_bot";

// A stated type, in either spelling; a string outside the three is not a type this rule knows.
function kindOf(v: unknown): Kind | "unrecognized" | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return "unrecognized";
  const t = v.trim().toLowerCase();
  if (t === "contact") return "contact";
  if (t === "user") return "user";
  if (t === "agent_bot" || t === "agentbot") return "agent_bot";
  return "unrecognized";
}

// A message is incoming when Chatwoot says so in any spelling: the webhook's enum string, the REST
// integer, or that integer as a string. The same rule as `messageTypeOf` (chatwoot/normalize.ts),
// kept here because normalize reads its authors from this module: only the exact digits count, so a
// blank string is not 0.
function incoming(raw: Record<string, unknown>): boolean {
  const v = raw.message_type;
  if (v === "incoming") return true;
  const n =
    typeof v === "number"
      ? v
      : typeof v === "string" && /^[0-9]+$/.test(v)
        ? Number(v)
        : Number.NaN;
  return n === 0;
}

// Reads a RAW message object (a webhook payload's message, a REST row, or a replay's rebuilt body).
export function resolveInboundAuthor(raw: unknown): InboundAuthor {
  if (!isRecord(raw)) return UNKNOWN_AUTHOR;
  const nested = isRecord(raw.sender) ? raw.sender : null;
  const nestedKind = nested ? kindOf(nested.type) : null;
  const nestedId = nested ? idOf(nested.id) : null;
  const flatKind = kindOf(raw.sender_type);
  const flatId = idOf(raw.sender_id);
  if (nestedKind === "unrecognized" || flatKind === "unrecognized")
    return UNKNOWN_AUTHOR;
  // Two shapes that disagree say nothing certain.
  if (nestedKind && flatKind && nestedKind !== flatKind) return UNKNOWN_AUTHOR;
  if (nestedId !== null && flatId !== null && nestedId !== flatId)
    return UNKNOWN_AUTHOR;
  const kind = nestedKind ?? flatKind;
  const id = nestedId ?? flatId;
  if (kind === "user" || kind === "agent_bot") return { kind: "not_contact" };
  if (kind === "contact")
    return id !== null
      ? { kind: "contact", chatwootContactId: id }
      : UNKNOWN_AUTHOR;
  // No type stated anywhere: the webhook's own shape for a contact, a nested `sender` with an id on
  // an incoming message (only contacts send incoming messages). Nothing else is read as one.
  // A flat id that disagrees was refused above: one that agrees adds nothing.
  if (nested && nestedId !== null && incoming(raw))
    return { kind: "contact", chatwootContactId: nestedId };
  return UNKNOWN_AUTHOR;
}

// What the quarantine check is asked with: the contact's id when it is certain, and whether the
// author is unknown, which holds the file whenever any quarantine is in force on the instance. An
// omitted author is unknown.
export function authorScope(author: InboundAuthor | undefined): {
  chatwootContactId: number | null;
  authorUnknown: boolean;
} {
  if (author?.kind === "contact")
    return {
      chatwootContactId: author.chatwootContactId,
      authorUnknown: false,
    };
  if (author?.kind === "not_contact")
    return { chatwootContactId: null, authorUnknown: false };
  return { chatwootContactId: null, authorUnknown: true };
}
