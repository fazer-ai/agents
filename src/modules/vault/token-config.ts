import config from "@/config";
import { AppError } from "@/lib/errors";
import { secretTypeGrant } from "./secret-types";

// The readable half of a credential that obtains its own token (`VaultEntry.oauth`): how to ask for
// one and how it is written on the request. The client ID and the client secret are the other half,
// and live encrypted in the entry's value.

export const CLIENT_AUTH_METHODS = ["body", "basic"] as const;
export type ClientAuthMethod = (typeof CLIENT_AUTH_METHODS)[number];

export interface TokenConfig {
  tokenUrl: string;
  scope: string | null;
  // Extra parameters of the token request (`audience`, `resource`). Readable like the rest.
  params: Record<string, string>;
  // Where the client goes on the token request: form fields, or HTTP Basic (RFC 6749 §2.3.1).
  clientAuth: ClientAuthMethod;
  // Written before the token in its header. null is the convention (resolveSecretInjection), "" none.
  tokenPrefix: string | null;
}

// What a write may carry; everything but `tokenUrl` has a default.
export interface TokenConfigInput {
  tokenUrl?: string | null;
  scope?: string | null;
  params?: Record<string, unknown> | null;
  clientAuth?: string | null;
  tokenPrefix?: string | null;
}

export const MAX_TOKEN_PARAMS = 20;
const MAX_URL_CHARS = 2_000;
const MAX_TEXT_CHARS = 2_000;
const MAX_NAME_CHARS = 128;
const MAX_PREFIX_CHARS = 64;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
// The request's own fields: one of these in `params` would replace what the entry declares, and a
// client secret there would be stored readable.
const RESERVED_PARAMS = new Set([
  "grant_type",
  "client_id",
  "client_secret",
  "scope",
]);

function badTokenUrl(): AppError {
  return new AppError(
    "oauth.tokenUrl must be a valid https URL, with no user, password or #fragment",
    400,
    "errors.vaultTokenUrlInvalid",
    undefined,
    "oauth.tokenUrl",
  );
}

export function tokenUrlRequired(): AppError {
  return new AppError(
    "oauth.tokenUrl is required for this credential type",
    400,
    "errors.vaultTokenUrlRequired",
    undefined,
    "oauth.tokenUrl",
  );
}

function badShape(field: string): AppError {
  return new AppError(
    `${field} is not valid for this credential type`,
    400,
    "errors.vaultOauthInvalid",
    { field },
    field,
  );
}

function readTokenUrl(raw: unknown, allowHttp: boolean): string {
  if (raw === undefined || raw === null || raw === "") throw tokenUrlRequired();
  if (typeof raw !== "string") throw badTokenUrl();
  const text = raw.trim();
  if (text === "") throw tokenUrlRequired();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw badTokenUrl();
  }
  const schemeOk =
    url.protocol === "https:" || (url.protocol === "http:" && allowHttp);
  if (
    !schemeOk ||
    url.username ||
    url.password ||
    url.hash ||
    text.length > MAX_URL_CHARS
  )
    throw badTokenUrl();
  return text;
}

function readText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw badShape(field);
  const text = raw.trim();
  if (text.length > max || !PRINTABLE_ASCII.test(text)) throw badShape(field);
  return text;
}

function readParams(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw))
    throw badShape("oauth.params");
  const entries = Object.entries(raw);
  if (entries.length > MAX_TOKEN_PARAMS) throw badShape("oauth.params");
  const out: [string, string][] = [];
  for (const [rawName, value] of entries) {
    const name = rawName.trim();
    if (RESERVED_PARAMS.has(name.toLowerCase())) {
      throw new AppError(
        `oauth.params cannot set "${name}": it is one of the credential's own fields`,
        400,
        "errors.vaultTokenParamReserved",
        { name },
        "oauth.params",
      );
    }
    if (
      name === "" ||
      name === "__proto__" ||
      name.length > MAX_NAME_CHARS ||
      typeof value !== "string" ||
      value.length > MAX_TEXT_CHARS ||
      !value.isWellFormed() ||
      !name.isWellFormed() ||
      out.some(([n]) => n === name)
    )
      throw badShape("oauth.params");
    out.push([name, value]);
  }
  return Object.fromEntries(out);
}

function parseTokenConfig(raw: unknown, allowHttp: boolean): TokenConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw badShape("oauth");
  const r = raw as Record<string, unknown>;
  const clientAuth = r.clientAuth ?? "body";
  if (!CLIENT_AUTH_METHODS.includes(clientAuth as ClientAuthMethod))
    throw badShape("oauth.clientAuth");
  return {
    tokenUrl: readTokenUrl(r.tokenUrl, allowHttp),
    scope: readText(r.scope, "oauth.scope", MAX_TEXT_CHARS) || null,
    params: readParams(r.params),
    clientAuth: clientAuth as ClientAuthMethod,
    tokenPrefix: readText(r.tokenPrefix, "oauth.tokenPrefix", MAX_PREFIX_CHARS),
  };
}

// The settings a write would store for this kind, or null when it carries none. Refused on a kind
// that obtains no token, where they would be stored and never read.
export function normalizeTokenConfig(
  kind: string,
  raw: unknown,
): TokenConfig | null {
  if (raw === undefined || raw === null) return null;
  if (secretTypeGrant(kind) === null) {
    throw new AppError(
      `the "${kind}" credential type does not obtain a token, so it takes no oauth settings`,
      400,
      "errors.vaultOauthNotApplicable",
      { kind },
      "oauth",
    );
  }
  // http only where the outbound guard already allows private targets, the tie HTTP tools make.
  return parseTokenConfig(raw, config.ssrf.allowPrivateTargets);
}

// The stored settings, or null for a row that has none or holds something no write produces. An http
// URL saved while the instance allowed one is still shown, and refused by the guard when dialed.
export function readTokenConfig(raw: unknown): TokenConfig | null {
  if (raw === undefined || raw === null) return null;
  try {
    return parseTokenConfig(raw, true);
  } catch {
    return null;
  }
}

export function storedTokenPrefix(raw: unknown): string | null {
  return readTokenConfig(raw)?.tokenPrefix ?? null;
}
