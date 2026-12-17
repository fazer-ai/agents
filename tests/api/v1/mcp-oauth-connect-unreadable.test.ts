import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { SignJWT } from "jose";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import config from "@/config";
import type { McpOAuthCredential } from "@/modules/vault/mcp-oauth";
import { dbProbeFailed } from "@/tests/db-gate";
import { encryptedUnderAnotherKey } from "@/tests/utils/foreign-key-blob";
import { personData } from "@/tests/utils/person";

// Connect on an mcp_oauth entry the current ENCRYPTION_KEY cannot decrypt, through the routes: the
// sealed blob is left as it is while the consent is pending, and the callback replaces it with what
// the consent returned. A readable entry keeps the old behaviour (Connect persists the registered
// client before the consent), which is the control that the route under test is the one that ran.

const BunRequest = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

const suUrl = process.env.MIGRATION_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (suUrl && appUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

// The app's own client on the test database, restored as the PROPERTY at the end (see
// biome-plugins/no-module-mock-live-namespace.grit).
const originalPrisma = (await import("@/api/lib/prisma")).default;
mock.module("@/api/lib/prisma", () => ({ default: app }));
afterAll(() => {
  mock.module("@/api/lib/prisma", () => ({ default: originalPrisma }));
});

const server = (await import("@/app")).default;

const USER_ID = 9_520_511n;
const SERVER = "http://hub.test/api/mcp";
let tenantId = 0n;
let cookie = "";
let savedAllowPrivate = false;
const realFetch = globalThis.fetch;
const outbound: string[] = [];

// The MCP server's discovery, registration and token endpoints, by URL.
function stubServer(): void {
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    outbound.push(url);
    if (url.endsWith("/.well-known/oauth-protected-resource"))
      return Response.json({
        resource: SERVER,
        authorization_servers: ["http://hub.test"],
      });
    if (url.endsWith("/.well-known/oauth-authorization-server"))
      return Response.json({
        issuer: "http://hub.test",
        authorization_endpoint: "http://hub.test/authorize",
        token_endpoint: "http://hub.test/token",
        registration_endpoint: "http://hub.test/register",
        scopes_supported: ["mcp:read"],
        code_challenge_methods_supported: ["S256"],
      });
    if (url.endsWith("/register"))
      return Response.json(
        { client_id: "client-new", token_endpoint_auth_method: "none" },
        { status: 201 },
      );
    if (url.endsWith("/token"))
      return Response.json({
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
        scope: "mcp:read",
      });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

async function entry(secret: string): Promise<bigint> {
  return (
    await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: `oauth-${Math.random().toString(36).slice(2)}`,
        kind: "mcp_oauth",
        baseUrl: SERVER,
        secret,
      },
      select: { id: true },
    })
  ).id;
}

const secretOf = async (id: bigint) =>
  (
    await suDb.vaultEntry.findUniqueOrThrow({
      where: { id },
      select: { secret: true },
    })
  ).secret;

async function authorize(id: bigint): Promise<{ status: number; url: string }> {
  const res = await server.handle(
    new BunRequest(`http://localhost/api/v1/vault/${id}/oauth/mcp/authorize`, {
      method: "POST",
      headers: { cookie, "x-tenant-id": String(tenantId) },
    }),
  );
  const body = (await res.json()) as { url?: string };
  return { status: res.status, url: body.url ?? "" };
}

async function callback(authorizeUrl: string): Promise<number> {
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  const res = await server.handle(
    new BunRequest(
      `http://localhost/api/v1/oauth/mcp/callback?code=code-1&state=${encodeURIComponent(state)}`,
      { headers: { cookie } },
    ),
  );
  return res.status;
}

describe.skipIf(!dbUp)(
  "mcp_oauth Connect on a credential sealed under another key",
  () => {
    beforeAll(async () => {
      tenantId = (
        await suDb.tenant.create({
          data: { name: "OAuthRotated", slug: `oauth-rotated-${process.pid}` },
        })
      ).id;
      const passwordHash = await (
        await import("@/api/features/auth/auth.service")
      ).hashPassword("rotated-password-9520");
      await suDb.user.create({
        data: personData({
          id: USER_ID,
          tenantId,
          email: `p${USER_ID}@rotated.test`,
          passwordHash,
          role: "TENANT_ADMIN",
        }),
      });
      cookie = `fazerai_auth_token=${await new SignJWT({
        userId: USER_ID.toString(),
        email: `p${USER_ID}@rotated.test`,
        role: "TENANT_ADMIN",
        tenantId: tenantId.toString(),
        pwd: (await import("@/api/lib/auth")).passwordFingerprint(passwordHash),
      })
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode(config.jwtSecret))}`;
      savedAllowPrivate = config.ssrf.allowPrivateTargets;
      config.ssrf.allowPrivateTargets = true;
      stubServer();
    });

    afterAll(async () => {
      globalThis.fetch = realFetch;
      config.ssrf.allowPrivateTargets = savedAllowPrivate;
      if (!dbUp) return;
      await suDb.$executeRawUnsafe(`DELETE FROM users WHERE id = ${USER_ID}`);
      await suDb.$executeRawUnsafe(
        `DELETE FROM vault_entries WHERE tenant_id = ${tenantId}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
      await suDb.$disconnect();
      await app?.$disconnect();
    });

    test("the sealed blob stays until the callback, which replaces it with the new consent", async () => {
      const sealed = encryptedUnderAnotherKey({
        clientId: "client-old",
        accessToken: "at-old",
        refreshToken: "rt-old",
      });
      const id = await entry(sealed);
      const started = await authorize(id);
      expect(started.status).toBe(200);
      expect(started.url.startsWith("http://hub.test/authorize?")).toBe(true);
      expect((await secretOf(id)) === sealed).toBe(true);

      expect(await callback(started.url)).toBe(200);
      const cred = decryptJson<McpOAuthCredential>(await secretOf(id));
      expect({
        clientId: cred.clientId,
        accessToken: cred.accessToken,
        refreshToken: cred.refreshToken,
        tokenEndpoint: cred.tokenEndpoint,
      }).toEqual({
        clientId: "client-new",
        accessToken: "at-new",
        refreshToken: "rt-new",
        tokenEndpoint: "http://hub.test/token",
      });
    });

    test("a readable entry still keeps the registered client from Connect on", async () => {
      const id = await entry(
        (await import("@/api/lib/crypto")).encryptJson({}),
      );
      const started = await authorize(id);
      expect(started.status).toBe(200);
      expect(decryptJson<McpOAuthCredential>(await secretOf(id)).clientId).toBe(
        "client-new",
      );
    });
  },
);
