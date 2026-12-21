import { isAdThumbnailUrl } from "@/lib/ad-media";

// The Click-to-WhatsApp ad (or post) a contact came from, as Chatwoot stores it on the first message
// after the click, in `content_attributes.referral`. Every field is what the channel reported, and on
// a WhatsApp session it is a field of the message itself, which any sender can fill in: a stranger's
// text, never proof that an ad exists.
export interface AdReferral {
  sourceType: "ad" | "post";
  // The ad's id in the ads account, the one stable way to tell two ads with the same title apart.
  sourceId: string | null;
  // An http(s) link to the ad or post, or null.
  sourceUrl: string | null;
  title: string | null;
  body: string | null;
  // A thumbnail the console can load under its image policy (`isAdThumbnailUrl`), or null.
  thumbnailUrl: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function httpUrl(v: unknown): string | null {
  const raw = text(v);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

// Read as strings and nothing else: the bag is shared with whatever else writes there, and a value of
// another shape is somebody's colliding key. Two stored shapes exist: the WhatsApp Cloud and Baileys
// handlers normalize to `title` and `thumbnail_url`, and the Twilio handler keeps the provider's
// `headline`. Null unless a title, a text, an id or a link names the ad: the click id alone tells
// neither an agent nor an operator anything. Shared by every reader of the bag (the delivered event,
// the REST page and the console's thread) so they cannot disagree about what the ad is.
export function adReferralFrom(
  contentAttributes: Record<string, unknown> | null | undefined,
): AdReferral | null {
  const stored = contentAttributes?.referral;
  if (!isRecord(stored)) return null;
  const title = text(stored.title) ?? text(stored.headline);
  const body = text(stored.body);
  const sourceId =
    typeof stored.source_id === "number" && Number.isFinite(stored.source_id)
      ? String(stored.source_id)
      : text(stored.source_id);
  const sourceUrl = httpUrl(stored.source_url);
  if (!title && !body && !sourceId && !sourceUrl) return null;
  const thumbnail =
    httpUrl(stored.thumbnail_url) ?? httpUrl(stored.image_url) ?? "";
  return {
    sourceType:
      typeof stored.source_type === "string" &&
      stored.source_type.trim().toLowerCase() === "post"
        ? "post"
        : "ad",
    sourceId,
    sourceUrl,
    title,
    body,
    thumbnailUrl: isAdThumbnailUrl(thumbnail) ? thumbnail : null,
  };
}
