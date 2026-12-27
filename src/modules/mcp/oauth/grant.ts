import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { AppError } from "@/lib/errors";
import { roleIn } from "@/lib/tenancy/role-in";
import { findApproval, isApprovalSufficient } from "./consent";
import { lockApprovalShared, lockClientShared, lockGrant } from "./grant-lock";
import { mcpResourceId } from "./metadata";
import { grantableScopes, issueAccessToken } from "./tokens";

// OAuth 2.1 grant logic (authorization_code + refresh_token). Security invariants (hardened spec):
//   - the authorization code is HASHED at rest (never a PK in clear) and SINGLE-USE (CAS consume);
//   - PKCE S256 is required and verified; redirect_uri + client_id are bound to the code;
//   - a refresh token rotates on every use; presented again, it gets the same successor while that
//     one is unused, and revokes the family once it was used (docs/mcp.md, "Grant").
// The mcp_oauth_* tables are GLOBAL (outside RLS) — accessed via the base client.

const CODE_TTL_MS = 10 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// The refresh token that replaces `previous`, derived rather than random, so a rotated token
// presented again can be answered with the very successor it already got, and the stored hash proves
// which one that is. Keyed by a key derived from the MCP secret: a plain hash would let anyone holding
// an old token compute every later one offline.
function successorSecret(previous: string): string {
  const key = createHmac("sha256", config.mcpJwtSecret)
    .update("mcp-oauth-refresh-successor")
    .digest();
  return createHmac("sha256", key).update(previous).digest("base64url");
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// The transaction the code is minted in: the consent decision, the code and the row that records the
// decision commit together, and the grant lock taken here is held to that commit.
type CodeDb = Prisma.TransactionClient;

export interface CreateCodeParams {
  clientId: string;
  userId: bigint;
  tenantId: bigint | null;
  redirectUri: string;
  scopes: string[];
  codeChallenge: string;
  codeChallengeMethod: string;
  resource?: string | null;
  base: CodeDb;
}

// Mints an authorization code (returned once, in clear). Requires PKCE S256. The grant lock orders
// it against a revocation: a code is either committed before one, which ends it, or minted after.
export async function createAuthorizationCode(
  params: CreateCodeParams,
): Promise<string> {
  if (params.codeChallengeMethod !== "S256") {
    throw new AppError("only PKCE S256 is supported", 400);
  }
  const code = randomBytes(32).toString("base64url");
  await lockGrant(params.base, params.clientId, params.userId);
  await params.base.mcpOAuthAuthorizationCode.create({
    data: {
      codeHash: sha256(code),
      clientId: params.clientId,
      userId: params.userId,
      tenantId: params.tenantId,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      resource: params.resource ?? null,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });
  return code;
}

// Mints a code with no consent screen: for a trusted client, or when the remembered approval covers
// every scope. Null when neither holds. The approval is read under the grant lock, so one that a
// disconnect forgot while this waited does not issue a code.
export async function createCodeWithoutConsent(
  params: Omit<CreateCodeParams, "base"> & {
    firstParty: boolean;
    base?: PrismaClient;
  },
): Promise<string | null> {
  const { firstParty, base = basePrisma, ...code } = params;
  return base.$transaction(async (tx) => {
    await lockGrant(tx, code.clientId, code.userId);
    if (!firstParty) {
      const approval = await findApproval(code.userId, code.clientId, tx);
      if (!approval || !isApprovalSufficient(approval.scopes, code.scopes))
        return null;
    }
    return createAuthorizationCode({ ...code, base: tx });
  });
}

// Ends the codes issued and not exchanged yet, of one user on a client or of every user on it, as
// part of a revocation and in its transaction. Returns the ones that could still be exchanged: an
// abandoned code that already expired is no connection to report.
export async function endCodes(
  db: Pick<PrismaClient, "mcpOAuthAuthorizationCode">,
  of: { clientId: string; userId?: bigint },
): Promise<{ tenantId: bigint | null }[]> {
  const now = new Date();
  const ended = await db.mcpOAuthAuthorizationCode.updateManyAndReturn({
    where: { ...of, consumedAt: null },
    data: { consumedAt: now },
    select: { tenantId: true, expiresAt: true },
  });
  return ended.filter((code) => code.expiresAt > now);
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: string[];
  tokenType: "Bearer";
}

type PairDb = Pick<
  PrismaClient,
  "user" | "mcpOAuthAccessToken" | "mcpOAuthRefreshToken"
>;

async function issuePair(
  base: PairDb,
  args: {
    clientId: string;
    userId: bigint;
    tenantId: bigint | null;
    scopes: string[];
    resource: string | null;
    familyId: string;
    // The rotated token this pair replaces: the new refresh token is derived from it.
    replaces?: string;
  },
): Promise<TokenResponse> {
  // Re-resolve the user's CURRENT role in the tenant the grant is for (a code/refresh issued before a
  // role change, or before the person left that tenant, must not grant stale privileges).
  const role = await roleIn(base, args.userId, args.tenantId);
  if (role === null) throw new AppError("user no longer exists", 400);
  const scopes = grantableScopes(args.scopes, role);
  const access = await issueAccessToken({
    clientId: args.clientId,
    userId: args.userId,
    tenantId: args.tenantId,
    role,
    scopes,
    resource: args.resource,
    base,
  });
  const refreshToken = args.replaces
    ? successorSecret(args.replaces)
    : randomBytes(32).toString("base64url");
  await base.mcpOAuthRefreshToken.create({
    data: {
      tokenHash: sha256(refreshToken),
      jti: access.jti,
      clientId: args.clientId,
      userId: args.userId,
      tenantId: args.tenantId,
      scopes,
      familyId: args.familyId,
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    },
  });
  return {
    accessToken: access.token,
    refreshToken,
    expiresIn: access.expiresIn,
    scopes,
    tokenType: "Bearer",
  };
}

export interface ExchangeCodeParams {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string | null;
  base?: PrismaClient;
}

export async function exchangeAuthorizationCode(
  params: ExchangeCodeParams,
): Promise<TokenResponse> {
  const base = params.base ?? basePrisma;
  const codeHash = sha256(params.code);
  const row = await base.mcpOAuthAuthorizationCode.findUnique({
    where: { codeHash },
  });
  if (!row) throw new AppError("invalid_grant", 400);
  if (row.clientId !== params.clientId)
    throw new AppError("invalid_grant", 400);
  if (row.redirectUri !== params.redirectUri)
    throw new AppError("invalid_grant", 400);
  if (
    !row.codeChallenge ||
    !constantTimeEqual(pkceS256(params.codeVerifier), row.codeChallenge)
  ) {
    throw new AppError("invalid_grant", 400);
  }

  // One transaction, with the locks in the order a refresh takes them: a revocation either sees the
  // tokens issued here or ends the code first, and a failed write leaves the code unspent.
  return base.$transaction(async (tx) => {
    if (!(await lockClientShared(tx, row.clientId)))
      throw new AppError("invalid_grant", 400);
    await lockGrant(tx, row.clientId, row.userId);
    await lockApprovalShared(tx, row.clientId, row.userId);
    // Single-use: CAS consume. A code already exchanged, ended by a revocation or expired counts 0.
    const now = new Date();
    const consumed = await tx.mcpOAuthAuthorizationCode.updateMany({
      where: { id: row.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count === 0) throw new AppError("invalid_grant", 400);
    return issuePair(tx, {
      clientId: row.clientId,
      userId: row.userId,
      tenantId: row.tenantId,
      scopes: row.scopes,
      resource: row.resource ?? params.resource ?? null,
      familyId: randomBytes(16).toString("hex"),
    });
  });
}

// Who presented a refresh token, for the log of a reuse or a replay only: never part of a
// decision, since a sibling process behind the same NAT and a thief look alike there.
export interface RefreshCaller {
  ip: string | null;
  userAgent: string | null;
}

export interface RefreshParams {
  refreshToken: string;
  clientId: string;
  caller?: RefreshCaller;
  base?: PrismaClient;
}

type RefreshOutcome =
  | { kind: "refused" }
  | { kind: "rotated"; pair: TokenResponse }
  | { kind: "reissued"; pair: TokenResponse; sinceRotationMs: number | null }
  | { kind: "replayed" };

// How many rotations a replayed token is behind the last one of its chain, and where it sits
// in that chain, for the log only, read after the transaction committed. Walked through
// `rotated_to` inside the family, bounded.
const CHAIN_WALK_LIMIT = 1000;

async function chainCounts(
  base: PrismaClient,
  id: bigint,
): Promise<{ behind: number | null; position: number | null }> {
  const [ahead] = await base.$queryRaw<{ depth: number | null }[]>`
    WITH RECURSIVE chain(token_hash, rotated_to, family_id, depth) AS (
      SELECT token_hash, rotated_to, family_id, 0 FROM mcp_oauth_refresh_tokens WHERE id = ${id}
      UNION ALL
      SELECT t.token_hash, t.rotated_to, t.family_id, c.depth + 1
        FROM mcp_oauth_refresh_tokens t
        JOIN chain c ON t.token_hash = c.rotated_to AND t.family_id = c.family_id
       WHERE c.depth < ${CHAIN_WALK_LIMIT}
    )
    SELECT max(depth)::int AS depth FROM chain`;
  const [behindRow] = await base.$queryRaw<{ depth: number | null }[]>`
    WITH RECURSIVE chain(token_hash, family_id, depth) AS (
      SELECT token_hash, family_id, 0 FROM mcp_oauth_refresh_tokens WHERE id = ${id}
      UNION ALL
      SELECT t.token_hash, t.family_id, c.depth + 1
        FROM mcp_oauth_refresh_tokens t
        JOIN chain c ON t.rotated_to = c.token_hash AND t.family_id = c.family_id
       WHERE c.depth < ${CHAIN_WALK_LIMIT}
    )
    SELECT max(depth)::int AS depth FROM chain`;
  // A walk that reached the bound did not reach the end of the chain: the count is unknown.
  const exact = (depth: number | null | undefined) =>
    depth == null || depth >= CHAIN_WALK_LIMIT ? null : depth;
  return { behind: exact(ahead?.depth), position: exact(behindRow?.depth) };
}

export async function refreshAccessToken(
  params: RefreshParams,
): Promise<TokenResponse> {
  const base = params.base ?? basePrisma;
  const tokenHash = sha256(params.refreshToken);
  const row = await base.mcpOAuthRefreshToken.findUnique({
    where: { tokenHash },
  });
  if (!row || row.clientId !== params.clientId)
    throw new AppError("invalid_grant", 400);

  const outcome = await base.$transaction(
    async (tx): Promise<RefreshOutcome> => {
      if (!(await lockClientShared(tx, row.clientId)))
        return { kind: "refused" };
      await lockGrant(tx, row.clientId, row.userId);
      await lockApprovalShared(tx, row.clientId, row.userId);
      // Re-read the token under its row lock: two refreshes with the same token serialize
      // here, and the second one sees the first one's rotation and takes the reuse branch.
      const [held] = await tx.$queryRaw<
        {
          rotated_to: string | null;
          revoked_at: Date | null;
          expires_at: Date;
        }[]
      >`SELECT rotated_to, revoked_at, expires_at FROM mcp_oauth_refresh_tokens
         WHERE id = ${row.id} FOR UPDATE`;
      const now = new Date();
      if (!held) return { kind: "refused" };
      // An expired token never gets credentials, but a rotated one is still classified below: an
      // old ancestor of a live family presented again is a replay like any other.
      const expired = held.expires_at <= now;
      if (!held.rotated_to) {
        // NOTE: A revoked token (a disconnect, a replay caught earlier) is only refused. Every
        // revocation stamps the whole family, so it belongs to a connection that already ended,
        // and revoking again for it would only reach what the person approved since.
        if (expired || held.revoked_at) return { kind: "refused" };
        const pair = await issuePair(tx, {
          clientId: row.clientId,
          userId: row.userId,
          tenantId: row.tenantId,
          scopes: row.scopes,
          // The token's aud is always our canonical resource id; persist it here too so a
          // refreshed token's audit row stays coherent.
          resource: mcpResourceId(),
          familyId: row.familyId,
          replaces: params.refreshToken,
        });
        await tx.mcpOAuthRefreshToken.update({
          where: { id: row.id },
          data: { rotatedTo: sha256(pair.refreshToken), revokedAt: now },
        });
        return { kind: "rotated", pair };
      }
      // Already rotated. The successor is read under its own lock, so a refresh of the
      // successor running now is either seen as done (a replay) or waits for this answer.
      const [successor] = await tx.$queryRaw<
        {
          id: bigint;
          token_hash: string;
          rotated_to: string | null;
          revoked_at: Date | null;
          expires_at: Date;
          scopes: string[];
          jti: string;
        }[]
      >`SELECT id, token_hash, rotated_to, revoked_at, expires_at, scopes, jti
          FROM mcp_oauth_refresh_tokens
         WHERE token_hash = ${held.rotated_to} AND family_id = ${row.familyId}
         FOR UPDATE`;
      if (!successor) return { kind: "refused" };
      if (!successor.rotated_to) {
        // NOTE: The successor was revoked (a disconnect, a replay caught on another token) or
        // expired: the connection already ended, nothing to answer with and nothing to revoke.
        if (expired || successor.revoked_at || successor.expires_at <= now)
          return { kind: "refused" };
        const derived = successorSecret(params.refreshToken);
        // NOTE: An unused successor that is not the one derived from this token (the previous
        // image rotated it during a rolling upgrade) cannot be handed out. This token lost a race,
        // it is not a replay, so it is refused without cutting the live connection.
        if (!constantTimeEqual(successor.token_hash, sha256(derived)))
          return { kind: "refused" };
        const role = await roleIn(tx, row.userId, row.tenantId);
        if (role === null) return { kind: "refused" };
        const scopes = grantableScopes(successor.scopes, role);
        const access = await issueAccessToken({
          clientId: row.clientId,
          userId: row.userId,
          tenantId: row.tenantId,
          role,
          scopes,
          resource: mcpResourceId(),
          notAfter: successor.expires_at,
          base: tx,
        });
        return {
          kind: "reissued",
          sinceRotationMs: held.revoked_at
            ? now.getTime() - held.revoked_at.getTime()
            : null,
          pair: {
            accessToken: access.token,
            refreshToken: derived,
            expiresIn: access.expiresIn,
            scopes,
            tokenType: "Bearer",
          },
        };
      }
      // The successor was used: this token is two or more generations behind, and either
      // the attacker or the legitimate client holds a copy with no telling which, so the family's
      // refresh tokens die and so does every live access token of the user for this client (an
      // access token minted by a reuse is not tied to a refresh row, and it lives an hour).
      const family = await tx.mcpOAuthRefreshToken.updateMany({
        where: {
          familyId: row.familyId,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: { revokedAt: now },
      });
      // A family with nothing live left already ended (a disconnect, an earlier replay, or its last
      // token ran out, which leaves no `revoked_at`): the client's access tokens now belong to a
      // grant approved since, which this token never held.
      if (family.count === 0) return { kind: "refused" };
      await tx.mcpOAuthAccessToken.updateMany({
        where: { userId: row.userId, clientId: row.clientId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { kind: "replayed" };
    },
  );
  const context = {
    clientId: row.clientId,
    userId: String(row.userId),
    tenantId: row.tenantId === null ? null : String(row.tenantId),
    familyId: row.familyId,
    ip: params.caller?.ip ?? null,
    userAgent: params.caller?.userAgent ?? null,
  };
  // The log reads the chain after the answer is decided and does not hold the response.
  if (outcome.kind === "reissued") {
    void chainCounts(base, row.id)
      .catch(() => null)
      .then((counts) =>
        logger.info(
          {
            ...context,
            generation: counts?.position ?? null,
            generationsBehind: 1,
            sinceRotationMs: outcome.sinceRotationMs,
          },
          "MCP OAuth: a rotated refresh token was presented again before its successor was used; answered with the same successor",
        ),
      );
    return outcome.pair;
  }
  if (outcome.kind === "replayed") {
    void chainCounts(base, row.id)
      .catch(() => null)
      .then((counts) =>
        logger.warn(
          {
            ...context,
            generation: counts?.position ?? null,
            generationsBehind: counts?.behind ?? null,
          },
          "MCP OAuth: a refresh token behind a used successor was presented; the family was revoked",
        ),
      );
    throw new AppError("invalid_grant", 400);
  }
  if (outcome.kind === "refused") throw new AppError("invalid_grant", 400);
  return outcome.pair;
}
