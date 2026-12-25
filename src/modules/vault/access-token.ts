import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { AppError, phrase, type TranslatedParam } from "@/lib/errors";
import { fetchBounded, OutboundTimeoutError } from "@/lib/outbound";
import { retryWhileTransactionNeverStarted } from "@/lib/pool-retry";
import { assertSafeOutboundUrl, SsrfError } from "@/lib/ssrf";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { secretTypeGrant, type TokenGrant } from "./secret-types";
import { readTokenConfig, type TokenConfig } from "./token-config";

// The access token of a credential that obtains its own (docs/integrations.md, "Credentials that
// obtain their own token"). What a grant sends is a request builder in GRANTS; the cache, the lease
// that keeps renewals to one at a time across processes, the parsing and the failure codes are shared.
//
// The token endpoint's answer never leaves this module: it can echo the client secret, so a failure
// is a code, the HTTP status and the OAuth error code when that is a plain identifier.

const TOKEN_TIMEOUT_MS = 10_000;
const TOKEN_BODY_CAP = 64_000;
// What a token whose endpoint names no lifetime is taken to last.
export const DEFAULT_TOKEN_SECONDS = 3_600;
const MAX_TOKEN_SECONDS = 365 * 24 * 3_600;
// Renewed this long before it expires, or in the last tenth of a short lifetime.
const RENEWAL_MARGIN_MS = 5 * 60_000;
// Longer than one renewal can take, so a claim only lapses when its process died.
const LEASE_SECONDS = 20;
const WAIT_STEP_MS = 150;
// How long a call that already holds a working token waits for the renewal it started: half of the
// shortest budget contact authorization can be given (CONTACT_AUTH_RANGES), which runs over it too. And how long a failed one is not repeated.
const RENEWAL_PATIENCE_MS = 500;
const RENEWAL_BACKOFF_MS = 10_000;
const WAIT_LIMIT_MS = (LEASE_SECONDS + 5) * 1_000;

export type TokenFailCode =
  | "token_rejected"
  | "token_invalid_response"
  | "token_unreachable"
  | "token_timeout"
  | "token_blocked_url";

export interface TokenFailure {
  code: TokenFailCode;
  status: number | null;
  // The `error` field of the OAuth error answer (`invalid_client`), when it is a plain identifier.
  oauthError: string | null;
}

export class TokenRequestError extends AppError {
  readonly failure: TokenFailure;
  constructor(failure: TokenFailure) {
    const reason = failureReason(failure);
    super(
      `the credential could not obtain an access token: ${reason.message}`,
      502,
      "errors.vaultTokenRequestFailed",
      { reason: reason.message },
    );
    this.translatedParams = { reason };
    this.failure = failure;
  }
}

function failureReason({
  code,
  status,
  oauthError,
}: TokenFailure): TranslatedParam {
  switch (code) {
    case "token_rejected":
      return oauthError
        ? phrase(
            "errors.vaultTokenRejectedCode",
            `the token endpoint answered HTTP ${status} (${oauthError})`,
            { status: status ?? 0, code: oauthError },
          )
        : phrase(
            "errors.vaultTokenRejected",
            `the token endpoint answered HTTP ${status}`,
            { status: status ?? 0 },
          );
    case "token_invalid_response":
      return phrase(
        "errors.vaultTokenInvalidResponse",
        "the token endpoint answered without a usable access token",
      );
    case "token_unreachable":
      return phrase(
        "errors.vaultTokenUnreachable",
        "the token endpoint could not be reached",
      );
    case "token_timeout":
      return phrase(
        "errors.vaultTokenTimeout",
        "the token endpoint did not answer in time",
      );
    case "token_blocked_url":
      return phrase(
        "errors.vaultTokenBlockedUrl",
        "the token URL is not allowed",
      );
  }
}

export interface ClientSecretPair {
  clientId: string;
  clientSecret: string;
}

export interface ObtainedToken {
  token: string;
  // Seconds the endpoint said it lasts, or the default when it said nothing usable.
  expiresIn: number;
}

export interface TokenDeps {
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<unknown>;
  now?: () => number;
}

// ─── the request ─────────────────────────────────────────────────────────────────────────────────

const formEncode = (v: string): string =>
  new URLSearchParams([["", v]]).toString().slice(1);

const GRANTS: Record<
  TokenGrant,
  (cfg: TokenConfig, client: ClientSecretPair) => URLSearchParams
> = {
  client_credentials: (cfg) => {
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (cfg.scope) form.set("scope", cfg.scope);
    return form;
  },
};

function buildTokenRequest(
  grant: TokenGrant,
  cfg: TokenConfig,
  client: ClientSecretPair,
): RequestInit {
  const form = GRANTS[grant](cfg, client);
  for (const [name, value] of Object.entries(cfg.params)) form.set(name, value);
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  };
  if (cfg.clientAuth === "basic") {
    // RFC 6749 §2.3.1: each half form-encoded before the pair is.
    const pair = `${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else {
    form.set("client_id", client.clientId);
    form.set("client_secret", client.clientSecret);
  }
  return {
    method: "POST",
    headers,
    body: form.toString(),
    redirect: "error",
  };
}

// ─── the answer ──────────────────────────────────────────────────────────────────────────────────

// An OAuth error code is an identifier; anything else is prose that may quote the request.
const OAUTH_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function safeOAuthError(raw: unknown, client: ClientSecretPair): string | null {
  if (typeof raw !== "string" || !OAUTH_ERROR_CODE.test(raw)) return null;
  const echoes = [client.clientId, client.clientSecret].some(
    (v) =>
      raw === v ||
      (v.length >= 8 && raw.includes(v)) ||
      (raw.length >= 8 && v.includes(raw)),
  );
  return echoes ? null : raw;
}

// What a header value can carry whole: an access token is visible ASCII (RFC 6749 §A.12).
const TOKEN_TEXT = /^[\x21-\x7e]+$/;

export function readExpiresIn(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TOKEN_SECONDS;
  return Math.min(Math.floor(n), MAX_TOKEN_SECONDS);
}

// One request to the token endpoint, with nothing stored. Throws TokenRequestError.
export async function requestAccessToken(
  grant: TokenGrant,
  cfg: TokenConfig,
  client: ClientSecretPair,
  deps: TokenDeps = {},
): Promise<ObtainedToken> {
  const fail = (
    code: TokenFailCode,
    status: number | null = null,
    oauthError: string | null = null,
  ) => new TokenRequestError({ code, status, oauthError });
  const assertSafe =
    deps.assertSafe ??
    ((u: string) =>
      assertSafeOutboundUrl(u, { allowHttp: config.ssrf.allowPrivateTargets }));
  try {
    await assertSafe(cfg.tokenUrl);
  } catch (err) {
    throw fail(
      err instanceof SsrfError && !err.unresolved
        ? "token_blocked_url"
        : "token_unreachable",
    );
  }
  let status: number;
  let text: string;
  try {
    const { res, body } = await fetchBounded(
      cfg.tokenUrl,
      buildTokenRequest(grant, cfg, client),
      {
        timeoutMs: TOKEN_TIMEOUT_MS,
        cap: TOKEN_BODY_CAP,
        fetchImpl: deps.fetchImpl,
      },
    );
    status = res.status;
    text = body.text;
  } catch (err) {
    throw fail(
      err instanceof OutboundTimeoutError
        ? "token_timeout"
        : "token_unreachable",
    );
  }
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null)
      json = parsed as Record<string, unknown>;
  } catch {}
  const oauthError = safeOAuthError(json.error, client);
  if (status < 200 || status >= 300)
    throw fail("token_rejected", status, oauthError);
  const token = json.access_token;
  if (typeof token !== "string" || !TOKEN_TEXT.test(token)) {
    // Some servers refuse with a 200 and an `error` field.
    throw oauthError
      ? fail("token_rejected", status, oauthError)
      : fail("token_invalid_response", status);
  }
  return { token, expiresIn: readExpiresIn(json.expires_in) };
}

// ─── the stored token ────────────────────────────────────────────────────────────────────────────

const TOKEN_ROW = {
  token: true,
  obtainedAt: true,
  expiresAt: true,
  leaseUntil: true,
  errorCode: true,
  errorStatus: true,
  errorOauth: true,
  errorAt: true,
} as const;

interface TokenRow {
  token: string | null;
  obtainedAt: Date | null;
  expiresAt: Date | null;
  leaseUntil: Date | null;
  errorCode: string | null;
  errorStatus: number | null;
  errorOauth: string | null;
  errorAt: Date | null;
}

interface Snapshot {
  grant: TokenGrant;
  cfg: TokenConfig;
  client: ClientSecretPair;
  row: TokenRow | null;
}

async function readSnapshot(
  db: ScopedDb,
  id: bigint,
): Promise<Snapshot | null> {
  const entry = await db.vaultEntry.findFirst({
    where: { id },
    select: {
      kind: true,
      status: true,
      secret: true,
      oauth: true,
      accessToken: { select: TOKEN_ROW },
    },
  });
  if (!entry || entry.status === "pending") return null;
  const grant = secretTypeGrant(entry.kind);
  const cfg = readTokenConfig(entry.oauth);
  if (!grant || !cfg) return null;
  const client = decryptJson<Partial<ClientSecretPair>>(entry.secret);
  if (!client.clientId || !client.clientSecret) return null;
  return {
    grant,
    cfg,
    client: { clientId: client.clientId, clientSecret: client.clientSecret },
    row: entry.accessToken,
  };
}

function storedToken(row: TokenRow | null): string | null {
  if (!row?.token) return null;
  try {
    return decryptJson<string>(row.token);
  } catch {
    // Sealed under another ENCRYPTION_KEY: the client can obtain a new one.
    return null;
  }
}

// Whether the token is far enough from its end to be sent without renewing it.
function comfortablyValid(row: TokenRow, now: number): boolean {
  const expires = row.expiresAt?.getTime() ?? 0;
  const lifetime = expires - (row.obtainedAt?.getTime() ?? expires);
  return now < expires - Math.min(RENEWAL_MARGIN_MS, lifetime / 10);
}

export interface EnsureTokenOptions extends TokenDeps {
  // The token an API just answered 401 to: never returned, and renewed unless somebody already did.
  rejected?: string;
  // Obtain a new one whatever is stored (the test button).
  force?: boolean;
}

// The token to send now, renewing it when it is missing, near its end, rejected or forced. Null when
// the entry is missing, pending or not of such a kind. Never inside a caller's transaction: the
// request to the token endpoint runs between two short ones, under a lease on the token's row.
export async function ensureAccessToken(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  opts: EnsureTokenOptions = {},
): Promise<string | null> {
  const now = opts.now ?? Date.now;
  const read = () =>
    retryWhileTransactionNeverStarted(
      () => runScopedOn(base, ctx, (db) => readSnapshot(db, id)),
      { label: "vault access token read" },
    );
  const first = await read();
  if (!first) return null;
  // Told apart by change, not by clock: another process stamps these with its own.
  const seenObtained = first.row?.obtainedAt?.getTime() ?? null;
  const seenError = first.row?.errorAt?.getTime() ?? null;

  const usable = (row: TokenRow | null): string | null => {
    if (!row || !comfortablyValid(row, now())) return null;
    if (opts.force && row.obtainedAt?.getTime() === seenObtained) return null;
    const token = storedToken(row);
    return token === opts.rejected ? null : token;
  };
  // Still accepted by its own clock, though due for renewal: what a failed renewal falls back to.
  const unexpired = (row: TokenRow | null): string | null => {
    if (opts.force || !row || now() >= (row.expiresAt?.getTime() ?? 0))
      return null;
    const token = storedToken(row);
    return token === opts.rejected ? null : token;
  };

  // Somebody else's renewal failed since this call began: its answer is this call's too.
  const failedMeanwhile = (row: TokenRow | null): boolean =>
    row?.errorAt != null && row.errorAt.getTime() !== seenError;

  let snap: Snapshot | null = first;
  const giveUpAt = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    if (!snap) return null;
    const token = usable(snap.row);
    if (token) return token;
    // A token that still works never waits for its replacement: not for another caller's renewal, not
    // for one that has just failed, and for its own only a moment.
    const current = unexpired(snap.row);
    const failedAt = snap.row?.errorAt?.getTime();
    if (current && failedAt && now() - failedAt < RENEWAL_BACKOFF_MS)
      return current;
    if (failedMeanwhile(snap.row)) {
      if (current) return current;
      throw new TokenRequestError(storedFailure(snap.row as TokenRow));
    }
    const claim = await claimRenewal(ctx, id, base, usable, failedMeanwhile);
    if (claim.state === "gone") return null;
    if (claim.state === "renewed") return claim.token;
    if (claim.state === "claimed") {
      const { row } = claim.snap;
      const renewal = renew(ctx, id, base, claim.leaseId, claim.snap, {
        ...opts,
        now,
        fallback: () => unexpired(row),
      });
      // Past the moment the renewal goes on by itself, and stores what it gets.
      return firstOf(renewal, unexpired(row), RENEWAL_PATIENCE_MS);
    }
    if (current) return current;
    if (Date.now() > giveUpAt) {
      throw new TokenRequestError({
        code: "token_timeout",
        status: null,
        oauthError: null,
      });
    }
    await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
    snap = await read();
  }
}

async function firstOf(
  renewal: Promise<string>,
  current: string | null,
  ms: number,
): Promise<string> {
  if (!current) return renewal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const patience = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(current), ms);
  });
  return Promise.race([renewal, patience]).finally(() => clearTimeout(timer));
}

function storedFailure(row: TokenRow): TokenFailure {
  return {
    code: (row.errorCode ?? "token_unreachable") as TokenFailCode,
    status: row.errorStatus,
    oauthError: row.errorOauth,
  };
}

type Claim =
  | { state: "claimed"; leaseId: string; snap: Snapshot }
  | { state: "renewed"; token: string }
  | { state: "busy" }
  | { state: "gone" };

// Takes the renewal unless another holds it. The entry is locked first, in the order an edit locks
// it, so the settings read here are the ones the edit left or the edit deletes this claim. A renewal
// that finished between the caller's read and this claim, either way, is used instead of repeated.
async function claimRenewal(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient,
  usable: (row: TokenRow | null) => string | null,
  failedMeanwhile: (row: TokenRow | null) => boolean,
): Promise<Claim> {
  const leaseId = randomUUID();
  return runScopedOn(base, ctx, async (db) => {
    const held = await db.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM vault_entries WHERE id = ${id} FOR UPDATE`;
    if (held.length === 0) return { state: "gone" };
    const claimed = await db.$executeRaw`
      INSERT INTO vault_access_tokens (vault_entry_id, tenant_id, lease_id, lease_until)
      VALUES (${id}, ${ctx.tenantId}, ${leaseId},
              timezone('utc', now()) + make_interval(secs => ${LEASE_SECONDS}))
      ON CONFLICT (vault_entry_id) DO UPDATE
        SET lease_id = EXCLUDED.lease_id, lease_until = EXCLUDED.lease_until
        WHERE vault_access_tokens.lease_until IS NULL
           OR vault_access_tokens.lease_until < timezone('utc', now())`;
    if (claimed === 0) return { state: "busy" };
    const snap = await readSnapshot(db, id);
    const token = usable(snap?.row ?? null);
    const failed = failedMeanwhile(snap?.row ?? null);
    if (snap && !token && !failed) return { state: "claimed", leaseId, snap };
    await db.vaultAccessToken.updateMany({
      where: { vaultEntryId: id, leaseId },
      data: { leaseId: null, leaseUntil: null },
    });
    if (token) return { state: "renewed", token };
    // Read again by the caller, which finds the failure.
    return { state: snap ? "busy" : "gone" };
  });
}

async function renew(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient,
  leaseId: string,
  snap: Snapshot,
  opts: EnsureTokenOptions & {
    now: () => number;
    fallback: () => string | null;
  },
): Promise<string> {
  // Written only while the claim is still this one: an edit deleted it, and a lapsed one belongs to
  // whoever took it.
  const settle = (data: Partial<TokenRow>) =>
    runScopedOn(base, ctx, (db) =>
      db.vaultAccessToken.updateMany({
        where: { vaultEntryId: id, leaseId },
        data: { ...data, leaseId: null, leaseUntil: null },
      }),
    );
  let obtained: ObtainedToken;
  const askedAt = opts.now();
  try {
    obtained = await requestAccessToken(
      snap.grant,
      snap.cfg,
      snap.client,
      opts,
    );
  } catch (err) {
    const failure =
      err instanceof TokenRequestError
        ? err.failure
        : ({
            code: "token_unreachable",
            status: null,
            oauthError: null,
          } satisfies TokenFailure);
    await settle({
      errorCode: failure.code,
      errorStatus: failure.status,
      errorOauth: failure.oauthError,
      errorAt: new Date(opts.now()),
    });
    const current = opts.fallback();
    if (current) return current;
    throw err;
  }
  await settle({
    token: encryptJson(obtained.token),
    obtainedAt: new Date(askedAt),
    expiresAt: new Date(askedAt + obtained.expiresIn * 1_000),
    errorCode: null,
    errorStatus: null,
    errorOauth: null,
    errorAt: null,
  });
  return obtained.token;
}

// ─── what the console and the API read ───────────────────────────────────────────────────────────

export interface TokenState {
  state: "none" | "valid" | "expired" | "failed";
  obtainedAt: string | null;
  expiresAt: string | null;
  lastError:
    | (TokenFailure & {
        at: string;
      })
    | null;
}

export const TOKEN_STATE_SELECT = {
  obtainedAt: true,
  expiresAt: true,
  errorCode: true,
  errorStatus: true,
  errorOauth: true,
  errorAt: true,
} as const;

export function tokenStateOf(
  row: Omit<TokenRow, "token" | "leaseUntil"> | null,
  now: number = Date.now(),
): TokenState {
  const lastError =
    row?.errorAt != null
      ? { ...storedFailure(row as TokenRow), at: row.errorAt.toISOString() }
      : null;
  return {
    state: lastError
      ? "failed"
      : !row?.expiresAt
        ? "none"
        : row.expiresAt.getTime() > now
          ? "valid"
          : "expired",
    obtainedAt: row?.obtainedAt?.toISOString() ?? null,
    expiresAt: row?.expiresAt?.toISOString() ?? null,
    lastError,
  };
}
