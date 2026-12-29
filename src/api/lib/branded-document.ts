import type { DocumentBranding } from "@/api/features/branding/branding.service";
import {
  BRANDING_SET_ASIDE_REL,
  brandingAssetUrl,
  resolveBrandName,
} from "@/lib/branding";

// The operator's identity written into the served document, for the readers that never run the bundle
// (a link-preview crawler). What goes in, and what an install without a brand gets: docs/routing.md,
// "The document carries the operator's identity".

const ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => ESCAPE[ch] ?? ch);
}

// The formats a link preview and a phone's home screen draw. An operator may upload an SVG, ICO or
// WebP, which a browser tab takes and these do not.
const PREVIEW_TYPES = new Set(["image/png", "image/jpeg"]);

type Kind = "favicon" | "mark";
type Variant = "light" | "dark";

// The `<head>` markup for this branding, or null when there is nothing of the operator's to show.
function brandedHead(
  branding: DocumentBranding,
  publicUrl: string,
): { tags: string; hasIcon: boolean } | null {
  const url = (kind: Kind, variant: Variant) =>
    escapeHtml(
      `${publicUrl.replace(/\/$/, "")}${brandingAssetUrl(kind, variant, branding.version)}`,
    );
  const previewable = (kind: Kind) => {
    const variant = (["light", "dark"] as const).find((v) =>
      PREVIEW_TYPES.has(branding[kind][v] ?? ""),
    );
    return variant ? url(kind, variant) : null;
  };

  const { light, dark } = branding.favicon;
  const hasIcon = Boolean(light || dark);
  const image = previewable("mark") ?? previewable("favicon");
  if (!branding.brandName?.trim() && !hasIcon && !image) return null;

  const name = escapeHtml(resolveBrandName(branding));
  const tags = [`<title>${name}</title>`];
  for (const variant of ["light", "dark"] as const) {
    const type = branding.favicon[variant];
    if (!type) continue;
    const media =
      light && dark ? ` media="(prefers-color-scheme: ${variant})"` : "";
    tags.push(
      `<link rel="icon" type="${type}" href="${url("favicon", variant)}"${media} />`,
    );
  }
  const touchIcon = previewable("favicon");
  if (touchIcon)
    tags.push(`<link rel="apple-touch-icon" href="${touchIcon}" />`);
  tags.push(
    `<meta property="og:site_name" content="${name}" />`,
    `<meta property="og:title" content="${name}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${name}" />`,
  );
  if (image) {
    tags.push(
      `<meta property="og:image" content="${image}" />`,
      `<meta name="twitter:image" content="${image}" />`,
    );
  }
  return { tags: tags.join("\n  "), hasIcon };
}

// The tags take the place of the built `<title>`. A replacer function, because a name may carry `$&`
// and a replacement string would expand it.
export function injectBranding(
  html: string,
  branding: DocumentBranding,
  publicUrl: string,
): string {
  const head = brandedHead(branding, publicUrl);
  if (!head) return html;
  const shell = head.hasIcon
    ? html.replaceAll(
        '<link rel="icon"',
        `<link rel="${BRANDING_SET_ASIDE_REL}"`,
      )
    : html;
  return shell.replace(/<title>[^<]*<\/title>/, () => head.tags);
}

const WAIT_MS = 500;
// Past this a read that never settled is given up on, and one more may start beside it.
const STUCK_MS = 60_000;
const MAX_UNSETTLED = 2;

// Reads the branding for a document, or null when it did not come in time. Requests share the read in
// flight and its deadline, so a database that stopped answering holds MAX_UNSETTLED connections at
// most, however many pages are asked for, and delays only the requests of the first WAIT_MS.
export function boundedBrandingRead(
  read: () => Promise<DocumentBranding | null>,
  now: () => number = () => performance.now(),
): () => Promise<DocumentBranding | null> {
  let current: {
    startedAt: number;
    result: Promise<DocumentBranding | null>;
  } | null = null;
  let unsettled = 0;

  const start = () => {
    unsettled++;
    const started = {
      startedAt: now(),
      result: read()
        .catch(() => null)
        .finally(() => {
          unsettled--;
          if (current === started) current = null;
        }),
    };
    return started;
  };

  return async () => {
    if (
      !current ||
      (now() - current.startedAt > STUCK_MS && unsettled < MAX_UNSETTLED)
    ) {
      current = start();
    }
    const left = current.startedAt + WAIT_MS - now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, left), null);
    });
    try {
      return await Promise.race([current.result, expired]);
    } finally {
      clearTimeout(timer);
    }
  };
}
