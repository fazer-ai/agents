import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { deleteClient, revokeToken } from "@/modules/mcp/oauth/admin";
import { disconnectClient } from "@/modules/mcp/oauth/connections";
import { upsertApproval } from "@/modules/mcp/oauth/consent";
import {
  createAuthorizationCode,
  createCodeWithoutConsent,
  exchangeAuthorizationCode,
  refreshAccessToken,
  type TokenResponse,
} from "@/modules/mcp/oauth/grant";
import { verifyAccessToken } from "@/modules/mcp/oauth/tokens";
import { dbProbeFailed } from "@/tests/db-gate";
import { personData } from "@/tests/utils/person";
import { until } from "@/tests/utils/poll";

// A revocation (a disconnect, an operator's token revocation, a client delete) against an
// authorization code: issued and not exchanged, being exchanged, or being issued. Each race stops one
// side at a named write inside its transaction, so the order under test is the one that ran.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const connect = () =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString: suUrl }) });
let dbUp = false;
let su: PrismaClient | undefined;
if (suUrl) {
  try {
    su = connect();
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

const PREFIX = `ccr-${process.pid}`;
const REDIRECT = "https://client.example/cb";
const VERIFIER = randomBytes(32).toString("base64url");
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const INVALID_GRANT = { message: "invalid_grant", statusCode: 400 };

let tenantId = 0n;
let userId = 0n;
let otherUserId = 0n;
let clients = 0;

async function newClient(): Promise<string> {
  const clientId = `${PREFIX}-${++clients}`;
  await suDb.mcpOAuthClient.create({
    data: {
      clientId,
      name: "Code client",
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["mcp:read"],
    },
  });
  await upsertApproval(userId, clientId, ["mcp:read"], suDb);
  return clientId;
}

const codeFields = (clientId: string, of: bigint) => ({
  clientId,
  userId: of,
  tenantId,
  redirectUri: REDIRECT,
  scopes: ["mcp:read"],
  codeChallenge: CHALLENGE,
  codeChallengeMethod: "S256",
});

const issueCode = (clientId: string, of = userId) =>
  suDb.$transaction((tx) =>
    createAuthorizationCode({ ...codeFields(clientId, of), base: tx }),
  );

const exchange = (clientId: string, code: string, base = suDb) =>
  exchangeAuthorizationCode({
    code,
    clientId,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
    base,
  });

async function works(clientId: string, pair: TokenResponse) {
  const access = (await verifyAccessToken(pair.accessToken, suDb)) !== null;
  const refresh = await refreshAccessToken({
    refreshToken: pair.refreshToken,
    clientId,
    base: suDb,
  }).then(
    () => true,
    () => false,
  );
  return { access, refresh };
}
const DEAD = { access: false, refresh: false };
const LIVE = { access: true, refresh: true };

type Revoke = (clientId: string, base?: PrismaClient) => Promise<unknown>;
const admin = () => ({ tenantId: null, userId, role: "SUPER_ADMIN" }) as const;
const person = () => ({ tenantId, userId, role: "TENANT_ADMIN" }) as const;

const disconnect: Revoke = (clientId, base = suDb) =>
  disconnectClient(person(), clientId, base);
const revoke: Revoke = async (clientId, base = suDb) => {
  const { jti } = await suDb.mcpOAuthAccessToken.findFirstOrThrow({
    where: { clientId, userId },
    orderBy: { id: "asc" },
  });
  await revokeToken(admin(), jti, base);
};
const remove: Revoke = (clientId, base = suDb) =>
  deleteClient(admin(), clientId, base);

const REVOCATIONS: [string, Revoke][] = [
  ["a disconnect", disconnect],
  ["an operator's token revocation", revoke],
  ["the deletion of the client", remove],
];

// A client whose next write of `model`, inside whatever transaction, stops until `release`.
function stopAt(model: "McpOAuthAccessToken" | "AuditLog") {
  const base = connect();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let arrive: () => void = () => {};
  const arrived = new Promise<void>((r) => {
    arrive = r;
  });
  const db = base.$extends({
    query: {
      $allModels: {
        async create({ model: written, args, query }) {
          if (written === model) {
            arrive();
            await gate;
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
  return { db, arrived, release, close: () => base.$disconnect() };
}

// Resolves once `act` finished or some session of this database waits on another one's lock.
async function settledOrWaiting(act: Promise<unknown>): Promise<boolean> {
  let settled = false;
  act.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await until("the call to finish or to wait on a lock", async () => {
    if (settled) return true;
    const [r] = await suDb.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    return (r?.n ?? 0) > 0;
  });
  return settled;
}

describe.skipIf(!dbUp)("mcp oauth: a revocation and a pending code", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "CodeRevocation", slug: PREFIX },
    });
    tenantId = t.id;
    const mk = async (name: string) =>
      (
        await suDb.user.create({
          data: personData({
            tenantId,
            email: `${PREFIX}-${name}@example.com`,
            role: "TENANT_ADMIN",
            passwordHash: "x",
          }),
        })
      ).id;
    userId = await mk("a");
    otherUserId = await mk("b");
  });

  afterAll(async () => {
    const ours = { clientId: { startsWith: `${PREFIX}-` } };
    await suDb.auditLog.deleteMany({ where: { actorId: userId } });
    await suDb.mcpOAuthRefreshToken.deleteMany({ where: ours });
    await suDb.mcpOAuthAccessToken.deleteMany({ where: ours });
    await suDb.mcpOAuthAuthorizationCode.deleteMany({ where: ours });
    await suDb.mcpOAuthClientApproval.deleteMany({ where: ours });
    await suDb.mcpOAuthClient.deleteMany({ where: ours });
    await suDb.user.deleteMany({
      where: { id: { in: [userId, otherUserId] } },
    });
    await suDb.tenant.deleteMany({ where: { id: tenantId } });
    await suDb.$disconnect();
  });

  for (const [name, act] of REVOCATIONS) {
    test(`${name} ends a code issued before it`, async () => {
      const clientId = await newClient();
      await exchange(clientId, await issueCode(clientId));
      const code = await issueCode(clientId);
      await act(clientId);
      await expect(exchange(clientId, code)).rejects.toMatchObject(
        INVALID_GRANT,
      );
      const open = await suDb.mcpOAuthAuthorizationCode.count({
        where: { clientId, consumedAt: null },
      });
      expect(open).toBe(0);
    });

    test(`${name} that starts during an exchange ends the tokens it issued`, async () => {
      const clientId = await newClient();
      await exchange(clientId, await issueCode(clientId));
      const code = await issueCode(clientId);
      const paused = stopAt("McpOAuthAccessToken");
      try {
        const exchanging = exchange(clientId, code, paused.db);
        await paused.arrived;
        const revoking = act(clientId);
        const waited = !(await settledOrWaiting(revoking));
        paused.release();
        const pair = await exchanging;
        await revoking;
        expect(await works(clientId, pair)).toEqual(DEAD);
        expect(waited).toBe(true);
      } finally {
        paused.release();
        await paused.close();
      }
    });

    test(`an exchange that starts during ${name} is refused`, async () => {
      const clientId = await newClient();
      await exchange(clientId, await issueCode(clientId));
      const code = await issueCode(clientId);
      const paused = stopAt("AuditLog");
      try {
        const revoking = act(clientId, paused.db);
        await paused.arrived;
        const exchanging = exchange(clientId, code);
        const waited = !(await settledOrWaiting(exchanging));
        paused.release();
        await revoking;
        await expect(exchanging).rejects.toMatchObject(INVALID_GRANT);
        expect(waited).toBe(true);
      } finally {
        paused.release();
        await paused.close();
      }
    });
  }

  for (const [name, act] of REVOCATIONS.slice(0, 2)) {
    test(`a code issued after ${name} works`, async () => {
      const clientId = await newClient();
      await exchange(clientId, await issueCode(clientId));
      await act(clientId);
      const pair = await exchange(clientId, await issueCode(clientId));
      expect(await works(clientId, pair)).toEqual(LIVE);
    });

    test(`${name} leaves the codes of another person and of another app`, async () => {
      const clientId = await newClient();
      const otherClient = await newClient();
      await exchange(clientId, await issueCode(clientId));
      const theirs = await issueCode(clientId, otherUserId);
      const elsewhere = await issueCode(otherClient);
      await act(clientId);
      expect(await works(clientId, await exchange(clientId, theirs))).toEqual(
        LIVE,
      );
      expect(
        await works(otherClient, await exchange(otherClient, elsewhere)),
      ).toEqual(LIVE);
    });
  }

  test("the deletion of the client ends the codes of every person on it", async () => {
    const clientId = await newClient();
    const theirs = await issueCode(clientId, otherUserId);
    await remove(clientId);
    await expect(exchange(clientId, theirs)).rejects.toMatchObject(
      INVALID_GRANT,
    );
  });

  test("a code of a client that no longer exists is refused", async () => {
    const clientId = await newClient();
    const code = await issueCode(clientId);
    await suDb.mcpOAuthClient.delete({ where: { clientId } });
    await expect(exchange(clientId, code)).rejects.toMatchObject(INVALID_GRANT);
  });

  test("a disconnect that starts while a code is being issued ends it", async () => {
    const clientId = await newClient();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let issued: (code: string) => void = () => {};
    const isIssued = new Promise<string>((r) => {
      issued = r;
    });
    const approving = suDb.$transaction(async (tx) => {
      issued(
        await createAuthorizationCode({
          ...codeFields(clientId, userId),
          base: tx,
        }),
      );
      await gate;
    });
    try {
      const code = await isIssued;
      const disconnecting = disconnect(clientId);
      const waited = !(await settledOrWaiting(disconnecting));
      release();
      await approving;
      await disconnecting;
      await expect(exchange(clientId, code)).rejects.toMatchObject(
        INVALID_GRANT,
      );
      expect(waited).toBe(true);
    } finally {
      release();
      await approving;
    }
  });

  test("a remembered approval that a disconnect is forgetting issues no code", async () => {
    const clientId = await newClient();
    const params = { ...codeFields(clientId, userId), base: suDb };
    const remembered = { ...params, firstParty: false };
    expect(await createCodeWithoutConsent(remembered)).toBeString();
    const paused = stopAt("AuditLog");
    try {
      const disconnecting = disconnect(clientId, paused.db);
      await paused.arrived;
      const issuing = createCodeWithoutConsent(remembered);
      const waited = !(await settledOrWaiting(issuing));
      paused.release();
      await disconnecting;
      expect(await issuing).toBeNull();
      expect(waited).toBe(true);
    } finally {
      paused.release();
      await paused.close();
    }
    // A trusted client needs no approval, so its next code is a new connection.
    expect(
      await createCodeWithoutConsent({ ...params, firstParty: true }),
    ).toBeString();
  });

  test("a remembered approval issues no code for a scope it does not cover", async () => {
    const clientId = await newClient();
    expect(
      await createCodeWithoutConsent({
        ...codeFields(clientId, userId),
        scopes: ["mcp:read", "mcp:write"],
        firstParty: false,
        base: suDb,
      }),
    ).toBeNull();
  });

  test("an operator's token revocation ends every session of that person on the app", async () => {
    const clientId = await newClient();
    const pairs = [
      await exchange(clientId, await issueCode(clientId)),
      await exchange(clientId, await issueCode(clientId)),
    ];
    const theirs = await exchange(
      clientId,
      await issueCode(clientId, otherUserId),
    );
    await revoke(clientId);
    for (const pair of pairs) expect(await works(clientId, pair)).toEqual(DEAD);
    expect(await works(clientId, theirs)).toEqual(LIVE);
  });

  for (const [name, act] of REVOCATIONS.slice(0, 2)) {
    test(`${name} waits for the deletion of the client`, async () => {
      const clientId = await newClient();
      await exchange(clientId, await issueCode(clientId));
      const paused = stopAt("AuditLog");
      try {
        const removing = remove(clientId, paused.db);
        await paused.arrived;
        const revoking = act(clientId);
        await until("the revocation to wait on the client row", async () => {
          const [r] = await suDb.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database()
               AND cardinality(pg_blocking_pids(pid)) > 0
               AND query LIKE '%mcp_oauth_clients%FOR SHARE%'`;
          return (r?.n ?? 0) > 0;
        });
        paused.release();
        await removing;
        await revoking;
      } finally {
        paused.release();
        await paused.close();
      }
    });
  }

  // The previous image disconnects without the grant lock, and deletes the approval first.
  test("an exchange waits for a disconnect holding only the approval row", async () => {
    const clientId = await newClient();
    const code = await issueCode(clientId);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let deleted: () => void = () => {};
    const isDeleted = new Promise<void>((r) => {
      deleted = r;
    });
    const holding = suDb.$transaction(async (tx) => {
      await tx.mcpOAuthClientApproval.deleteMany({
        where: { clientId, userId },
      });
      deleted();
      await gate;
    });
    try {
      await isDeleted;
      const exchanging = exchange(clientId, code);
      expect(await settledOrWaiting(exchanging)).toBe(false);
      release();
      await holding;
      await exchanging;
    } finally {
      release();
      await holding;
    }
  });

  test("an exchange that fails to write its tokens leaves the code usable and no token behind", async () => {
    const clientId = await newClient();
    const code = await issueCode(clientId);
    const failing = suDb.$extends({
      query: {
        mcpOAuthRefreshToken: {
          create: async () => {
            throw new Error("the write failed");
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(exchange(clientId, code, failing)).rejects.toThrow(
      "the write failed",
    );
    expect(await suDb.mcpOAuthAccessToken.count({ where: { clientId } })).toBe(
      0,
    );
    const pair = await exchange(clientId, code);
    expect(await works(clientId, pair)).toEqual(LIVE);
  });

  test("a code presented by several exchanges at once is accepted once", async () => {
    const clientId = await newClient();
    const code = await issueCode(clientId);
    const bases = Array.from({ length: 6 }, connect);
    const all = await Promise.allSettled(
      bases.map((base) => exchange(clientId, code, base)),
    ).finally(() => Promise.all(bases.map((b) => b.$disconnect())));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of all)
      if (r.status === "rejected")
        expect(r.reason).toMatchObject(INVALID_GRANT);
    expect(await suDb.mcpOAuthRefreshToken.count({ where: { clientId } })).toBe(
      1,
    );
  });

  test("an expired code is refused", async () => {
    const clientId = await newClient();
    const code = await issueCode(clientId);
    await suDb.mcpOAuthAuthorizationCode.updateMany({
      where: { clientId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(exchange(clientId, code)).rejects.toMatchObject(INVALID_GRANT);
  });

  test("the trail counts the codes a revocation ended, and not the ones that had expired", async () => {
    const rowOf = (action: string, clientId: string) =>
      suDb.auditLog.findMany({
        where: { actorId: userId, action, target: `client:${clientId}` },
      });
    const clientId = await newClient();
    await suDb.mcpOAuthClientApproval.deleteMany({ where: { clientId } });
    await issueCode(clientId);
    await suDb.mcpOAuthAuthorizationCode.updateMany({
      where: { clientId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await disconnect(clientId);
    expect(await rowOf("mcp_client.disconnect", clientId)).toEqual([]);

    await issueCode(clientId);
    await disconnect(clientId);
    const [disconnected] = await rowOf("mcp_client.disconnect", clientId);
    expect(disconnected?.tenantId).toBe(tenantId);
    expect(disconnected?.after).toMatchObject({ endedCodes: 1 });

    await exchange(clientId, await issueCode(clientId));
    await issueCode(clientId);
    await revoke(clientId);
    const [revoked] = await suDb.auditLog.findMany({
      where: { actorId: userId, action: "mcp_token.revoke" },
      orderBy: { id: "desc" },
      take: 1,
    });
    expect(revoked?.after).toMatchObject({ endedCodes: 1 });

    await issueCode(clientId);
    await issueCode(clientId, otherUserId);
    await remove(clientId);
    const [deleted] = await rowOf("mcp_client.delete", clientId);
    expect(deleted?.before).toMatchObject({ endedCodes: 2 });
  });
});
