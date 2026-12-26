import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import config, { type InternalTarget } from "@/config";
import { AppError, phrase, type TranslatedParam } from "@/lib/errors";

// Anti-SSRF guard for every configurable outbound URL (webhooks, custom HTTP tools, MCP
// connections, integration callbacks). Blocks private / loopback / link-local / CGNAT /
// metadata ranges (IPv4, IPv6, and IPv4-mapped IPv6), enforces https, and resolves
// hostnames to check the actual target. See docs/api-and-fleet.md.

// Known limitation: this resolves-and-checks right before use, but fetch re-resolves on its own, so
// a DNS-rebinding TOCTOU can still flip the record to a private IP before connect (Bun fetch has no
// hook to pin the validated IP; full mitigation needs a custom dispatcher). Lock origins to an
// allowlist where the legitimate hosts are known. The outbound webhook URL is set by a TENANT_ADMIN,
// so the residual threat is a privileged operator, not an anonymous attacker.

export class SsrfError extends AppError {
  // Why the URL was refused, without the "Blocked outbound URL" frame: a refusal that quotes it inside
  // its own sentence reads it in the caller's language when it is one of ours (a phrase).
  readonly reason: string | TranslatedParam;
  // The host has no address, which says nothing about whether the URL is allowed.
  readonly unresolved: boolean;
  constructor(reason: string | TranslatedParam, unresolved = false) {
    const english = typeof reason === "string" ? reason : reason.message;
    super(`Blocked outbound URL: ${english}`, 400, "errors.ssrfBlocked", {
      reason: english,
    });
    this.reason = reason;
    this.unresolved = unresolved;
    if (typeof reason !== "string") this.translatedParams = { reason };
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    n = (n << 8) | octet;
  }
  return n >>> 0;
}

function inV4Range(ip: number, base: string, bits: number): boolean {
  const b = ipv4ToInt(base);
  if (b === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ip & mask) === (b & mask);
}

// 0/8 "this host", 10/8, 100.64/10 CGNAT, 127/8 loopback, 169.254/16 link-local
// (includes the 169.254.169.254 metadata address), 172.16/12, 192.0.0/24, 192.168/16,
// 198.18/15 benchmarking, 224/4 multicast, 240/4 reserved.
const V4_BLOCKS: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // unparseable → fail-closed
  return V4_BLOCKS.some(([base, bits]) => inV4Range(n, base, bits));
}

// Expand an IPv6 literal to its 8 16-bit groups, normalizing `::` compression and any
// embedded dotted-decimal IPv4 tail. Returns null on anything malformed (caller fails closed).
// We parse to groups ourselves because `new URL()` rewrites embedded IPv4 into HEX hextets
// (https://[::ffff:169.254.169.254] → [::ffff:a9fe:a9fe]); a text regex over the original
// string misses that form, which would let a request through to metadata/loopback/RFC1918.
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);

  // Fold a trailing dotted IPv4 (`...:a.b.c.d`) into two hextets before group parsing.
  const dotted = s.match(/^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[2] as string);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = `${dotted[1]}${hi}:${lo}`;
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (seg: string): number[] | null => {
    if (seg === "") return [];
    const out: number[] = [];
    for (const h of seg.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
      out.push(Number.parseInt(h, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] as string);
  if (head === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const tail = toGroups(halves[1] as string);
    if (tail === null) return null;
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...tail];
  } else {
    groups = head;
  }
  return groups.length === 8 ? groups : null;
}

// Two consecutive 16-bit groups → dotted IPv4 (for embedded-IPv4 forms).
function embeddedV4(groups: number[], start: number): string {
  const hi = groups[start] as number;
  const lo = groups[start + 1] as number;
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = ipv6Groups(ip);
  if (groups === null) return true; // unparseable → fail-closed
  const [g0, g1, g2, g3, g4, g5] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  const head5Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // Any IPv4 embedded in IPv6 is judged by the v4 rules (this is what closes the
  // ::ffff:a9fe:a9fe / 6to4 / NAT64 SSRF bypasses, regardless of hex vs dotted spelling).
  if (head5Zero && g5 === 0xffff) return isBlockedIpv4(embeddedV4(groups, 6)); // ::ffff:0:0/96 mapped
  if (head5Zero && g5 === 0) return isBlockedIpv4(embeddedV4(groups, 6)); // ::/96 compatible (covers ::, ::1)
  if (g0 === 0x2002) return isBlockedIpv4(embeddedV4(groups, 1)); // 2002::/16 6to4
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  )
    return isBlockedIpv4(embeddedV4(groups, 6)); // 64:ff9b::/96 NAT64

  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true; // not an IP literal → fail-closed
}

// The resolver codes that mean "this name does not exist", as opposed to "ask again later". Under
// Bun every lookup failure arrives as `ENOTFOUND`, so this is always true in production; Node keeps
// other failures distinct (`EAI_AGAIN`, `EMFILE`). It stays a GATE rather than "any failure refuses"
// because the resolver is injectable and a runtime that distinguishes should propagate a transient
// failure. Refusing on Bun is what a fail-closed guard owes anyway, and it is a 400 to match the
// empty-result branch below, which answers the same fact.
const PERMANENT_DNS_FAILURES = new Set(["ENOTFOUND"]);

export function isNameNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && PERMANENT_DNS_FAILURES.has(code);
}

export interface SafeUrlOptions {
  // NOTE: default https-only. Dev/self-hosted integrations may opt into http.
  allowHttp?: boolean;
  // NOTE: When true, skips the private/loopback/metadata IP range check AND allows http: so
  // operators can target local services during development. Effective value: opts.allowPrivate ??
  // config.ssrf.allowPrivateTargets (auto-true in development, false in production unless
  // SSRF_ALLOW_PRIVATE_TARGETS=true is set explicitly). Protocol and URL-parseability checks
  // always run regardless — file:, ftp:, etc. are never allowed.
  allowPrivate?: boolean;
  // The internal targets THIS call may reach with the guard on, normally
  // `config.ssrf.internalTargets`. Passed by two call sites only: the HTTP tool, for a tool whose own
  // allowedHosts names the host, and the Chatwoot client, for the deployment's base URL (an attachment
  // included only when it is fetched from that base). A call site that does not pass it keeps the full
  // guard, which is the property the instance-wide flag lacks. See `matchInternalTarget`.
  internalTargets?: readonly InternalTarget[];
  // NOTE: the resolver, injectable. Same seam as `deps.assertSafe` elsewhere in the tree, and it
  // exists for one thing the real resolver cannot be made to do on demand: fail TRANSIENTLY. Which
  // failures become a 400 and which propagate is a decision with no other way to exercise it.
  lookup?: typeof lookup;
}

function effectivePort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

// Whether a URL is one of the declared internal targets. The match is on the host AS WRITTEN in the
// URL, never on what it resolves to: two names for the same private address are two different
// declarations, and an entry for `sidecar` must not open `10.0.0.5` or another name that happens to
// resolve there. The port is the effective one (80/443 when the URL omits it). A host that is
// declared with a different port is its own answer, `port`, so the refusal can say which port was
// declared instead of reading as the generic blocked-range refusal.
export function matchInternalTarget(
  url: URL,
  targets: readonly InternalTarget[] | undefined,
): "match" | "port" | null {
  if (!targets || targets.length === 0) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = effectivePort(url);
  const sameHost = targets.filter((t) => t.host === host);
  if (sameHost.length === 0) return null;
  return sameHost.some((t) => t.port === port) ? "match" : "port";
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  opts: SafeUrlOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(phrase("errors.ssrfInvalidUrl", "invalid URL"));
  }

  const privateAllowed = opts.allowPrivate ?? config.ssrf.allowPrivateTargets;
  const httpAllowed = opts.allowHttp || privateAllowed;

  // A declared internal target skips the range check and may be plaintext http, for that host and
  // port only. The protocol is still http(s): the entry opens a service, not a scheme. Asked only
  // with the guard on, because with it off every private target already passes and a port refusal
  // there would close something the instance chose to open.
  const internal = privateAllowed
    ? null
    : matchInternalTarget(url, opts.internalTargets);
  if (internal === "match") {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new SsrfError(
        phrase("errors.ssrfProtocol", `protocol ${url.protocol} not allowed`, {
          protocol: url.protocol,
        }),
      );
    }
    return url;
  }
  if (internal === "port") {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const declared = (opts.internalTargets ?? [])
      .filter((t) => t.host === host)
      .map((t) => t.port)
      .join(", ");
    throw new SsrfError(
      phrase(
        "errors.ssrfInternalTargetPort",
        `${host} is a declared internal target only on port ${declared}, not ${effectivePort(url)}`,
        { host, declared, port: effectivePort(url) },
      ),
    );
  }

  if (url.protocol !== "https:" && !(httpAllowed && url.protocol === "http:")) {
    throw new SsrfError(
      phrase("errors.ssrfProtocol", `protocol ${url.protocol} not allowed`, {
        protocol: url.protocol,
      }),
    );
  }

  if (privateAllowed) return url;

  const host = url.hostname.replace(/^\[|\]$/g, "");

  if (isIP(host)) {
    if (isBlockedIp(host))
      throw new SsrfError(
        phrase(
          "errors.ssrfBlockedAddress",
          `address ${host} is in a blocked range`,
          {
            host,
          },
        ),
      );
    return url;
  }

  // A PERMANENT not-found is the same answer as an empty result (the host does not exist) and
  // leaves as the same 400, not a 500 for a mistyped URL. Everything else propagates: `EAI_AGAIN` or
  // a timeout means the RESOLVER failed, and a 400 would tell the caller not to retry a valid name.
  let addresses: { address: string }[];
  try {
    addresses = await (opts.lookup ?? lookup)(host, { all: true });
  } catch (e) {
    // NOTE: the code goes in the sentence. Under Bun it is `ENOTFOUND` for everything, so the
    // message is the only place an operator debugging a resolver outage can see that the lookup
    // threw rather than came back empty.
    if (isNameNotFound(e)) {
      const code = String((e as { code?: string }).code);
      throw new SsrfError(
        phrase(
          "errors.ssrfDidNotResolveCode",
          `${host} did not resolve (${code})`,
          {
            host,
            code,
          },
        ),
        true,
      );
    }
    throw e;
  }
  if (addresses.length === 0) {
    throw new SsrfError(
      phrase("errors.ssrfDidNotResolve", `${host} did not resolve`, { host }),
      true,
    );
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new SsrfError(
        phrase(
          "errors.ssrfResolvesToBlocked",
          `${host} resolves to blocked address ${address}`,
          { host, address },
        ),
      );
    }
  }
  return url;
}
