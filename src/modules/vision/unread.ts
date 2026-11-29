// Why an attachment was not read, in the three answers that ask the customer for different things:
// another format, a smaller picture, or the content in writing (or the file again).
export type UnreadCause = "format" | "too_large" | "failed";

// A file the eager pass did not read. The name is the customer's own text, so it lives in the
// in-process annotation store and the rendered prompt, never in `execution_logs`.
export interface UnreadFile {
  name: string | null;
  cause: UnreadCause;
  // The download failed on something that may pass (`isTransientAttachmentFailure`): the provider
  // was never asked, so the reply can try the file again for free.
  retryable?: true;
  // The attachment a retryable entry speaks of, so a later pass asks about that file and not about
  // another one carrying the same name.
  id?: number;
}

// What a skip carries back instead of a result, so a shared in-flight read hands the cause to every
// delivery waiting on it.
export interface Unread {
  unread: UnreadCause;
  retryable?: true;
}

export function isUnread(v: unknown): v is Unread {
  return typeof v === "object" && v !== null && "unread" in v;
}

const FORMAT = new Set(["unsupported_mime", "document_not_supported"]);

export function unreadCauseOf(reason: string): UnreadCause {
  if (FORMAT.has(reason)) return "format";
  if (reason === "over_pixel_cap" || reason === "over_provider_limit")
    return "too_large";
  return "failed";
}

// The customer's file meeting a known limit, which the model already answers: nothing for an
// operator to do, so it must not page. Everything else (a provider, a credential, a decoder that
// broke) is ours and stays a warning.
const CUSTOMER_SIDE = new Set([
  "unsupported_mime",
  "over_pixel_cap",
  "over_provider_limit",
]);

// A file held by a media quarantine: the alert went out when the quarantine opened, so each file the
// contact sends after it is an `info` line, not a page (docs/media-quarantine.md). So is a file whose
// author could not be told while a quarantine is in force: withheld by policy, not an outage.
const ALREADY_ALERTED = new Set(["contact_quarantined", "author_unknown"]);
// The contact's media refused by a newer message while the file waited: the policy, not an outage.
const BY_POLICY = new Set(["media_refused"]);

export function skipLevel(reason: string): "info" | "warn" {
  return CUSTOMER_SIDE.has(reason) ||
    ALREADY_ALERTED.has(reason) ||
    BY_POLICY.has(reason)
    ? "info"
    : "warn";
}
