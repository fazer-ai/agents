// The document served for an SPA route carries the operator's own identity: its title, its icon
// and the OpenGraph tags a link preview reads. Without this, every shared link shows the
// product's name — the brand the operator replaced.
//
// The branding reaches the BROWSER through JavaScript (the inline <head> script and
// BrandingContext), which a link-preview crawler never runs: it reads the served HTML and
// nothing else. So the same identity is written into the document HERE, on the server. Only the
// title, the icon link and the <meta> tags are touched: the CSP hashes still match.

import type { GlobalBrandingDto } from "@/api/features/branding/branding.service";
import { DEFAULT_BRAND_NAME } from "@/lib/branding";

export interface DocumentIdentity {
  // The white-label display name, or the product's own when none is configured.
  brandName: string;
  // Absolute URL of the icon a preview shows, or null when the install has none uploaded.
  faviconUrl: string | null;
  // Absolute URL of the image a preview shows, or null.
  imageUrl: string | null;
  // The address the document is served from, for og:url.
  siteUrl: string;
}

const ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => ESCAPE[ch] ?? ch);
}

// The asset URLs are absolute and carry the branding's cache-busting version, so a preview that
// cached one is answered with the next one the moment the identity changes.
function assetUrl(
  origin: string,
  kind: "favicon" | "mark",
  present: { dark: boolean; light: boolean },
  version: string,
): string | null {
  if (!present.light && !present.dark) return null;
  return `${origin}/api/v1/branding/asset/${kind}/light?v=${version}`;
}

export function documentIdentity(
  branding: GlobalBrandingDto,
  origin: string,
): DocumentIdentity {
  return {
    brandName: branding.brandName?.trim() || DEFAULT_BRAND_NAME,
    faviconUrl: assetUrl(origin, "favicon", branding.favicon, branding.version),
    imageUrl: assetUrl(origin, "mark", branding.mark, branding.version),
    siteUrl: origin,
  };
}

// The tags that replace what the document declares. The bundled <link rel="icon"> goes with them:
// it points at the PRODUCT's icon, which is exactly what the preview would show.
export function brandedHeadTags(identity: DocumentIdentity): string {
  const parts = [`<title>${escapeHtml(identity.brandName)}</title>`];
  if (identity.faviconUrl) {
    parts.push(
      `<link rel="icon" type="image/png" href="${escapeHtml(identity.faviconUrl)}" />`,
      `<link rel="apple-touch-icon" href="${escapeHtml(identity.faviconUrl)}" />`,
    );
  }
  parts.push(
    `<meta property="og:site_name" content="${escapeHtml(identity.brandName)}" />`,
    `<meta property="og:title" content="${escapeHtml(identity.brandName)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:url" content="${escapeHtml(identity.siteUrl)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escapeHtml(identity.brandName)}" />`,
  );
  if (identity.imageUrl) {
    parts.push(
      `<meta property="og:image" content="${escapeHtml(identity.imageUrl)}" />`,
      `<meta name="twitter:image" content="${escapeHtml(identity.imageUrl)}" />`,
    );
  }
  return parts.join("\n  ");
}

// The document with the operator's identity written into its head. The <title> and the bundled
// <link rel="icon"> are REPLACED (not appended to): two titles and two icons leave the crawler
// picking one, and the product's is the one that leaks.
//
// The injection happens on the <head> only: the body holds the mount point the bundle takes over,
// and the scripts that fill it are left exactly as the build wrote them.
export function injectBranding(
  html: string,
  identity: DocumentIdentity,
): string {
  const tags = brandedHeadTags(identity);
  let out = html.replace(/\s*<title>[\s\S]*?<\/title>/, "");
  out = out.replace(/\s*<link rel="icon"[^>]*\/?>/g, "");
  out = out.replace("<head>", `<head>\n  ${tags}`);
  return out;
}

// The identity is read once and held for a short while, because the document is served on EVERY
// request and the branding row is a single row nobody changes often. The hold is bounded by the
// branding's own version: a change to the identity carries a new version, which is not the one the
// held document was built from, so the next request rebuilds it.
const IDENTITY_TTL_MS = 60_000;

interface HeldIdentity {
  identity: DocumentIdentity;
  version: string;
  at: number;
}

let held: HeldIdentity | null = null;

export function forgetHeldIdentity(): void {
  held = null;
}

export function holdIdentity(
  identity: DocumentIdentity,
  version: string,
  at: number = Date.now(),
): void {
  held = { identity, version, at };
}

// The identity to write into a document, or null when the branding could not be read: a document
// without the operator's name is better than a document that failed to answer at all.
export async function readIdentity(
  origin: string,
  read: () => Promise<GlobalBrandingDto>,
): Promise<DocumentIdentity | null> {
  let branding: GlobalBrandingDto;
  try {
    branding = await read();
  } catch {
    return null;
  }
  const now = Date.now();
  if (
    held &&
    held.version === branding.version &&
    now - held.at < IDENTITY_TTL_MS
  ) {
    return held.identity;
  }
  const identity = documentIdentity(branding, origin);
  holdIdentity(identity, branding.version, now);
  return identity;
}
