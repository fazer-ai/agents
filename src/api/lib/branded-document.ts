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
  // Root-relative, the address the page itself was opened at: the CSP takes images from there, and
  // an install may be opened at an address other than PUBLIC_URL.
  const path = (kind: Kind, variant: Variant) =>
    escapeHtml(brandingAssetUrl(kind, variant, branding.version));
  const previewable = (kind: Kind) => {
    const variant = (["light", "dark"] as const).find((v) =>
      PREVIEW_TYPES.has(branding[kind][v] ?? ""),
    );
    return variant ? path(kind, variant) : null;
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
      `<link rel="icon" type="${type}" href="${path("favicon", variant)}"${media} />`,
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
    // A crawler takes only an absolute address here.
    const absolute = `${escapeHtml(publicUrl.replace(/\/$/, ""))}${image}`;
    tags.push(
      `<meta property="og:image" content="${absolute}" />`,
      `<meta name="twitter:image" content="${absolute}" />`,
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
const WARN_EVERY_MS = 60_000;

type Identity = DocumentBranding | null;

// The identity the documents are served with: read again on each request, and the last one that
// arrived when that read fails or is late. `null` is an identity too, an install with nothing
// configured, and what a process that has read nothing yet answers.
//
// Requests share the read in flight and its deadline, so a database that stopped answering holds
// MAX_UNSETTLED connections at most, however many pages are asked for, and delays only the requests
// of the first WAIT_MS.
export function heldBranding(
  read: () => Promise<Identity>,
  {
    now = () => performance.now(),
    warn = () => {},
  }: {
    now?: () => number;
    warn?: (reason: "failed" | "late", error?: unknown) => void;
  } = {},
) {
  let last: { identity: Identity; order: number } | null = null;
  let order = 0;
  let inFlight: { startedAt: number; settled: Promise<void> } | null = null;
  let unsettled = 0;
  let warnedAt = Number.NEGATIVE_INFINITY;

  const warnOnce = (reason: "failed" | "late", error?: unknown) => {
    if (now() - warnedAt < WARN_EVERY_MS) return;
    warnedAt = now();
    warn(reason, error);
  };

  // Reads are ordered by when they STARTED: one that settles after a newer one, or that started
  // before a write, carries what the identity was.
  const start = () => {
    unsettled++;
    const startedAs = ++order;
    const started = {
      startedAt: now(),
      settled: read()
        .then(
          (identity) => {
            if (!last || startedAs > last.order)
              last = { identity, order: startedAs };
          },
          (error) => warnOnce("failed", error),
        )
        .finally(() => {
          unsettled--;
          if (inFlight === started) inFlight = null;
        }),
    };
    return started;
  };

  return {
    async current(): Promise<Identity> {
      if (
        !inFlight ||
        (now() - inFlight.startedAt > STUCK_MS && unsettled < MAX_UNSETTLED)
      ) {
        inFlight = start();
      }
      const left = inFlight.startedAt + WAIT_MS - now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            warnOnce("late");
            resolve();
          },
          Math.max(0, left),
        );
      });
      await Promise.race([inFlight.settled, expired]);
      clearTimeout(timer);
      return last?.identity ?? null;
    },

    // What a branding write of this process left, once committed. Two writes can be reported in the
    // other order than they committed in, so between those the version decides.
    written(identity: DocumentBranding): void {
      if (Number(last?.identity?.version) > Number(identity.version)) return;
      last = { identity, order: ++order };
    },
  };
}
