import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshAccessToken,
} from "@/modules/mcp/oauth/grant";
import { verifyAccessToken } from "@/modules/mcp/oauth/tokens";
import { dbProbeFailed } from "@/tests/db-gate";
import { personData } from "@/tests/utils/person";

const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
if (suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

const CLIENT = `gc-${process.pid}`;
const REDIRECT = "https://client.example/cb";
let tenantId = 0n;
let userId = 0n;

function challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function mintCode(verifier: string): Promise<string> {
  return createAuthorizationCode({
    clientId: CLIENT,
    userId,
    tenantId,
    redirectUri: REDIRECT,
    scopes: ["mcp:read"],
    codeChallenge: challenge(verifier),
    codeChallengeMethod: "S256",
    base: suDb,
  });
}

describe.skipIf(!dbUp)("mcp oauth grant (PKCE + refresh rotation)", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "GrantT", slug: `grant-${process.pid}` },
    });
    tenantId = t.id;
    const u = await suDb.user.create({
      data: personData({
        tenantId,
        email: `grant-${process.pid}@example.com`,
        role: "TENANT_ADMIN",
        passwordHash: "x",
      }),
    });
    userId = u.id;
  });

  afterAll(async () => {
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_refresh_tokens WHERE client_id = '${CLIENT}'`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_access_tokens WHERE client_id = '${CLIENT}'`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_authorization_codes WHERE client_id = '${CLIENT}'`,
    );
    if (userId)
      await suDb.$executeRawUnsafe(`DELETE FROM users WHERE id = ${userId}`);
    if (tenantId)
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    await suDb.$disconnect();
  });

  test("code → token exchange with correct PKCE yields a usable access token", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const code = await mintCode(verifier);
    const res = await exchangeAuthorizationCode({
      code,
      clientId: CLIENT,
      redirectUri: REDIRECT,
      codeVerifier: verifier,
      base: suDb,
    });
    expect(res.tokenType).toBe("Bearer");
    expect(res.scopes).toEqual(["mcp:read"]);
    const principal = await verifyAccessToken(res.accessToken, suDb);
    expect(principal?.userId).toBe(userId);
  });

  test("wrong PKCE verifier is rejected", async () => {
    const code = await mintCode(randomBytes(32).toString("base64url"));
    expect(
      exchangeAuthorizationCode({
        code,
        clientId: CLIENT,
        redirectUri: REDIRECT,
        codeVerifier: "the-wrong-verifier",
        base: suDb,
      }),
    ).rejects.toThrow();
  });

  test("redirect_uri mismatch is rejected", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const code = await mintCode(verifier);
    expect(
      exchangeAuthorizationCode({
        code,
        clientId: CLIENT,
        redirectUri: "https://evil.example/cb",
        codeVerifier: verifier,
        base: suDb,
      }),
    ).rejects.toThrow();
  });

  test("an authorization code is single-use", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const code = await mintCode(verifier);
    await exchangeAuthorizationCode({
      code,
      clientId: CLIENT,
      redirectUri: REDIRECT,
      codeVerifier: verifier,
      base: suDb,
    });
    expect(
      exchangeAuthorizationCode({
        code,
        clientId: CLIENT,
        redirectUri: REDIRECT,
        codeVerifier: verifier,
        base: suDb,
      }),
    ).rejects.toThrow();
  });

  async function grant() {
    const verifier = randomBytes(32).toString("base64url");
    const code = await mintCode(verifier);
    return exchangeAuthorizationCode({
      code,
      clientId: CLIENT,
      redirectUri: REDIRECT,
      codeVerifier: verifier,
      base: suDb,
    });
  }

  function refresh(refreshToken: string) {
    return refreshAccessToken({ refreshToken, clientId: CLIENT, base: suDb });
  }

  function rowOf(refreshToken: string) {
    return suDb.mcpOAuthRefreshToken.findUniqueOrThrow({
      where: {
        tokenHash: createHash("sha256").update(refreshToken).digest("hex"),
      },
    });
  }

  test("an access token lives one hour", async () => {
    const first = await grant();
    expect(first.expiresIn).toBe(3600);
    const rotated = await refresh(first.refreshToken);
    expect(rotated.expiresIn).toBe(3600);
  });

  test("a rotated token presented again before its successor is used gets that same successor and a working access token", async () => {
    const first = await grant();
    const rotated = await refresh(first.refreshToken);
    expect(rotated.refreshToken).not.toBe(first.refreshToken);
    // The response was lost and the client retries with the token it still holds.
    const retried = await refresh(first.refreshToken);
    expect(retried.refreshToken).toBe(rotated.refreshToken);
    expect(retried.accessToken).not.toBe(rotated.accessToken);
    expect((await verifyAccessToken(retried.accessToken, suDb))?.userId).toBe(
      userId,
    );
    // The chain did not branch: the successor still rotates normally.
    const next = await refresh(rotated.refreshToken);
    expect(next.refreshToken).not.toBe(rotated.refreshToken);
  });

  test("concurrent refreshes with the same token all succeed with one successor", async () => {
    const first = await grant();
    const family = (await rowOf(first.refreshToken)).familyId;
    // One client per caller: separate connections, as separate app processes would have.
    const clients = Array.from(
      { length: 6 },
      () =>
        new PrismaClient({
          adapter: new PrismaPg({ connectionString: suUrl as string }),
        }),
    );
    const all = await Promise.all(
      clients.map((base) =>
        refreshAccessToken({
          refreshToken: first.refreshToken,
          clientId: CLIENT,
          base,
        }),
      ),
    ).finally(() => Promise.all(clients.map((c) => c.$disconnect())));
    expect(new Set(all.map((r) => r.refreshToken)).size).toBe(1);
    const rows = await suDb.mcpOAuthRefreshToken.count({
      where: { familyId: family },
    });
    expect(rows).toBe(2);
  });

  test("a token behind a used successor is a replay and revokes the family", async () => {
    const first = await grant();
    const second = await refresh(first.refreshToken);
    const third = await refresh(second.refreshToken);
    await expect(refresh(first.refreshToken)).rejects.toThrow();
    await expect(refresh(third.refreshToken)).rejects.toThrow();
    expect(await verifyAccessToken(third.accessToken, suDb)).toBeNull();
  });

  test("a revoked token presented again is refused without touching a grant approved since", async () => {
    const old = await grant();
    const oldNext = await refresh(old.refreshToken);
    // A disconnect revokes the family: the rotated token's successor is revoked, not used.
    await suDb.mcpOAuthRefreshToken.updateMany({
      where: {
        familyId: (await rowOf(old.refreshToken)).familyId,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    const fresh = await grant();
    await expect(refresh(old.refreshToken)).rejects.toThrow();
    await expect(refresh(oldNext.refreshToken)).rejects.toThrow();
    expect((await verifyAccessToken(fresh.accessToken, suDb))?.userId).toBe(
      userId,
    );
    const next = await refresh(fresh.refreshToken);
    expect(next.refreshToken).not.toBe(fresh.refreshToken);
  });

  test("a rotated token whose successor was not derived from it is refused without revoking the live successor", async () => {
    const first = await grant();
    const rotated = await refresh(first.refreshToken);
    // What the previous image leaves behind when it wins the race in a rolling upgrade: a random
    // successor, linked by its hash.
    const random = randomBytes(32).toString("base64url");
    const randomHash = createHash("sha256").update(random).digest("hex");
    const succ = await rowOf(rotated.refreshToken);
    await suDb.mcpOAuthRefreshToken.update({
      where: { id: succ.id },
      data: { tokenHash: randomHash },
    });
    await suDb.mcpOAuthRefreshToken.update({
      where: { id: (await rowOf(first.refreshToken)).id },
      data: { rotatedTo: randomHash },
    });
    await expect(refresh(first.refreshToken)).rejects.toThrow();
    const next = await refresh(random);
    expect(next.refreshToken).not.toBe(random);
  });
});
