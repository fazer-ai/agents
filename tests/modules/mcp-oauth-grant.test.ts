import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { revokeToken } from "@/modules/mcp/oauth/admin";
import { disconnectClient } from "@/modules/mcp/oauth/connections";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshAccessToken,
} from "@/modules/mcp/oauth/grant";
import { lockGrant } from "@/modules/mcp/oauth/grant-lock";
import { verifyAccessToken } from "@/modules/mcp/oauth/tokens";
import { dbProbeFailed } from "@/tests/db-gate";
import { personData } from "@/tests/utils/person";
import { until } from "@/tests/utils/poll";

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

async function mintCode(
  verifier: string,
  scopes: string[] = ["mcp:read"],
): Promise<string> {
  return createAuthorizationCode({
    clientId: CLIENT,
    userId,
    tenantId,
    redirectUri: REDIRECT,
    scopes,
    codeChallenge: challenge(verifier),
    codeChallengeMethod: "S256",
    base: suDb,
  });
}

async function registerClient(clientId: string): Promise<void> {
  await suDb.mcpOAuthClient.create({
    data: {
      clientId,
      name: "Grant client",
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["mcp:read", "mcp:write"],
    },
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
    await registerClient(CLIENT);
  });

  afterAll(async () => {
    if (userId)
      await suDb.auditLog.deleteMany({
        where: { actorId: userId, action: "mcp_token.revoke" },
      });
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_refresh_tokens WHERE client_id = '${CLIENT}'`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_access_tokens WHERE client_id = '${CLIENT}'`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM mcp_oauth_authorization_codes WHERE client_id = '${CLIENT}'`,
    );
    await suDb.mcpOAuthClient.deleteMany({ where: { clientId: CLIENT } });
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
    await expect(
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
    await expect(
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
    await expect(
      exchangeAuthorizationCode({
        code,
        clientId: CLIENT,
        redirectUri: REDIRECT,
        codeVerifier: verifier,
        base: suDb,
      }),
    ).rejects.toThrow();
  });

  async function grant(scopes?: string[]) {
    const verifier = randomBytes(32).toString("base64url");
    const code = await mintCode(verifier, scopes);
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

  async function backendPid(tx: Pick<PrismaClient, "$queryRaw">) {
    const [r] = await tx.$queryRaw<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    return r?.pid ?? 0;
  }

  // Whether some session is waiting on a lock the backend `pid` holds.
  async function blockedBy(pid: number) {
    const [r] = await suDb.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    return (r?.n ?? 0) > 0;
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

  test("a stale token of a family that already ended is refused without touching a grant approved since", async () => {
    const a = await grant();
    const b = await refresh(a.refreshToken);
    const c = await refresh(b.refreshToken);
    // A disconnect revokes what is live (C); A and B stay rotated, B's successor was used.
    await suDb.mcpOAuthRefreshToken.updateMany({
      where: {
        familyId: (await rowOf(a.refreshToken)).familyId,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    await suDb.mcpOAuthAccessToken.updateMany({
      where: { userId, clientId: CLIENT, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const fresh = await grant();
    await expect(refresh(a.refreshToken)).rejects.toThrow();
    await expect(refresh(b.refreshToken)).rejects.toThrow();
    await expect(refresh(c.refreshToken)).rejects.toThrow();
    expect((await verifyAccessToken(fresh.accessToken, suDb))?.userId).toBe(
      userId,
    );
    const next = await refresh(fresh.refreshToken);
    expect(next.refreshToken).not.toBe(fresh.refreshToken);
  });

  test("a refresh waits for a revocation of the same user and client holding the grant lock", async () => {
    const first = await grant();
    const holder = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl as string }),
    });
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let holderPid = 0;
    const held = holder.$transaction(async (tx) => {
      await lockGrant(tx, CLIENT, userId);
      holderPid = await backendPid(tx);
      locked();
      await released;
      // The revocation commits with the lock: the refresh behind it must see it.
      await tx.mcpOAuthRefreshToken.updateMany({
        where: { userId, clientId: CLIENT, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    try {
      await isLocked;
      let settled = false;
      const pending = refresh(first.refreshToken).finally(() => {
        settled = true;
      });
      pending.catch(() => {});
      await until(
        "the call to finish or to wait on the held lock",
        async () => settled || (await blockedBy(holderPid)),
      );
      expect(settled).toBe(false);
      release();
      await held;
      await expect(pending).rejects.toThrow();
    } finally {
      release();
      await held.catch(() => {});
      await holder.$disconnect();
    }
  });

  // Holds the grant lock of (CLIENT, user) in another connection and reports whether `act`
  // finished while it was held.
  async function finishesUnderGrantLock(act: () => Promise<unknown>) {
    const holder = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl as string }),
    });
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let holderPid = 0;
    const held = holder.$transaction(async (tx) => {
      await lockGrant(tx, CLIENT, userId);
      holderPid = await backendPid(tx);
      locked();
      await released;
    });
    try {
      await isLocked;
      let settled = false;
      const pending = act().finally(() => {
        settled = true;
      });
      pending.catch(() => {});
      await until(
        "the call to finish or to wait on the held lock",
        async () => settled || (await blockedBy(holderPid)),
      );
      const under = settled;
      release();
      await held;
      await pending;
      return under;
    } finally {
      release();
      await held.catch(() => {});
      await holder.$disconnect();
    }
  }

  test("a disconnect and an operator revoke take the same grant lock as a refresh", async () => {
    await grant();
    expect(
      await finishesUnderGrantLock(() =>
        disconnectClient(
          { tenantId, userId, role: "TENANT_ADMIN" },
          CLIENT,
          suDb,
        ),
      ),
    ).toBe(false);
    const live = await grant();
    const { jti } = await suDb.mcpOAuthRefreshToken.findUniqueOrThrow({
      where: {
        tokenHash: createHash("sha256").update(live.refreshToken).digest("hex"),
      },
    });
    expect(
      await finishesUnderGrantLock(() =>
        revokeToken({ tenantId: null, userId, role: "SUPER_ADMIN" }, jti, suDb),
      ),
    ).toBe(false);
  });

  test("a refresh waits for a client delete holding the client row", async () => {
    const first = await grant();
    const holder = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl as string }),
    });
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let holderPid = 0;
    const held = holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM mcp_oauth_clients WHERE client_id = ${CLIENT} FOR UPDATE`;
      holderPid = await backendPid(tx);
      locked();
      await released;
    });
    try {
      await isLocked;
      let settled = false;
      const pending = refresh(first.refreshToken).finally(() => {
        settled = true;
      });
      pending.catch(() => {});
      await until(
        "the call to finish or to wait on the held lock",
        async () => settled || (await blockedBy(holderPid)),
      );
      expect(settled).toBe(false);
      release();
      await held;
      await pending;
    } finally {
      release();
      await held.catch(() => {});
      await holder.$disconnect();
    }
  });

  test("a refresh after a demotion hands out only the scopes the new role may hold", async () => {
    const first = await grant(["mcp:read", "mcp:write"]);
    expect(first.scopes).toEqual(["mcp:read", "mcp:write"]);
    const rotated = await refresh(first.refreshToken);
    try {
      await suDb.tenantUser.updateMany({
        where: { userId, tenantId },
        data: { role: "AGENT" },
      });
      const retried = await refresh(first.refreshToken);
      expect(retried.scopes).toEqual(["mcp:read"]);
      expect(
        (await verifyAccessToken(retried.accessToken, suDb))?.scopes,
      ).toEqual(["mcp:read"]);
      const next = await refresh(rotated.refreshToken);
      expect(next.scopes).toEqual(["mcp:read"]);
      expect((await rowOf(next.refreshToken)).scopes).toEqual(["mcp:read"]);
    } finally {
      await suDb.tenantUser.updateMany({
        where: { userId, tenantId },
        data: { role: "TENANT_ADMIN" },
      });
    }
  });

  test("an expired token that never rotated is refused", async () => {
    const a = await grant();
    await suDb.mcpOAuthRefreshToken.update({
      where: { id: (await rowOf(a.refreshToken)).id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(refresh(a.refreshToken)).rejects.toThrow();
    expect((await rowOf(a.refreshToken)).rotatedTo).toBeNull();
  });

  test("an expired ancestor behind a used successor is a replay, and an expired one with an unused successor gets nothing", async () => {
    const a = await grant();
    const b = await refresh(a.refreshToken);
    await suDb.mcpOAuthRefreshToken.update({
      where: { id: (await rowOf(a.refreshToken)).id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // B unused: A expired gets nothing, and B keeps working.
    await expect(refresh(a.refreshToken)).rejects.toThrow();
    const c = await refresh(b.refreshToken);
    // B used now: A is two generations behind, a replay.
    await expect(refresh(a.refreshToken)).rejects.toThrow();
    await expect(refresh(c.refreshToken)).rejects.toThrow();
  });

  test("a stale token of a family that ended by expiry is refused without touching a grant approved since", async () => {
    const a = await grant();
    const b = await refresh(a.refreshToken);
    const c = await refresh(b.refreshToken);
    const familyId = (await rowOf(a.refreshToken)).familyId;
    // Nobody revoked C: it only ran out, so its `revoked_at` is still null.
    await suDb.mcpOAuthRefreshToken.updateMany({
      where: { familyId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const fresh = await grant();
    await expect(refresh(a.refreshToken)).rejects.toThrow();
    await expect(refresh(c.refreshToken)).rejects.toThrow();
    expect((await verifyAccessToken(fresh.accessToken, suDb))?.userId).toBe(
      userId,
    );
    const next = await refresh(fresh.refreshToken);
    expect(next.refreshToken).not.toBe(fresh.refreshToken);
  });

  test("revoking the same token again, or disconnecting again, ends a refresh token the first time missed", async () => {
    const operator = { tenantId: null, userId, role: "SUPER_ADMIN" } as const;
    const person = { tenantId, userId, role: "TENANT_ADMIN" } as const;
    const jtiOf = async (refreshToken: string) =>
      (await rowOf(refreshToken)).jti;
    const first = await grant();
    const jti = await jtiOf(first.refreshToken);
    // The revocation that missed the rotation: the access token is gone, its successor is live.
    const missed = await refresh(first.refreshToken);
    await suDb.mcpOAuthAccessToken.updateMany({
      where: { jti },
      data: { revokedAt: new Date() },
    });
    await revokeToken(operator, jti, suDb);
    await expect(refresh(missed.refreshToken)).rejects.toThrow();

    // No remembered approval for this person and client.
    const second = await grant();
    const result = await disconnectClient(person, CLIENT, suDb);
    expect(result.removedApproval).toBe(false);
    await expect(refresh(second.refreshToken)).rejects.toThrow();
    expect(await verifyAccessToken(second.accessToken, suDb)).toBeNull();
  });

  test("a token left behind by the delete of its client is refused", async () => {
    const first = await grant();
    // The delete missed this row: it stays unrevoked, with no client behind it.
    await suDb.mcpOAuthClient.delete({ where: { clientId: CLIENT } });
    try {
      await expect(refresh(first.refreshToken)).rejects.toThrow();
      expect((await rowOf(first.refreshToken)).rotatedTo).toBeNull();
    } finally {
      await registerClient(CLIENT);
    }
    const next = await refresh(first.refreshToken);
    expect(next.refreshToken).not.toBe(first.refreshToken);
  });

  test("a refresh waits for a disconnect that takes no grant lock but deletes the approval", async () => {
    const first = await grant();
    await suDb.mcpOAuthClientApproval.create({
      data: { userId, clientId: CLIENT, scopes: ["mcp:read"] },
    });
    const holder = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl as string }),
    });
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let holderPid = 0;
    const held = holder.$transaction(async (tx) => {
      await tx.mcpOAuthClientApproval.deleteMany({
        where: { userId, clientId: CLIENT },
      });
      holderPid = await backendPid(tx);
      locked();
      await released;
      await tx.mcpOAuthRefreshToken.updateMany({
        where: { userId, clientId: CLIENT, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    try {
      await isLocked;
      let settled = false;
      const pending = refresh(first.refreshToken).finally(() => {
        settled = true;
      });
      pending.catch(() => {});
      await until(
        "the refresh to finish or to wait on the deleted approval",
        async () => settled || (await blockedBy(holderPid)),
      );
      expect(settled).toBe(false);
      release();
      await held;
      await expect(pending).rejects.toThrow();
    } finally {
      release();
      await held.catch(() => {});
      await holder.$disconnect();
      await suDb.mcpOAuthClientApproval.deleteMany({
        where: { userId, clientId: CLIENT },
      });
    }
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
