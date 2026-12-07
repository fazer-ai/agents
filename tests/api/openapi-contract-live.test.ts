import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import { SignJWT } from "jose";
import { PrismaClient } from "@/../generated/prisma/client";
import config from "@/config";
import { dbProbeFailed } from "@/tests/db-gate";

// The published spec against the app's real answers, over real rows: an empty list, a creation, the
// filled list, the record, its deletion, and every published GET that takes no path parameter. The
// preload (tests/openapi-contract.ts) fails any 2xx whose status, media type or body the spec does
// not describe, with objects closed, so each call here either keeps the spec or rejects.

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

const originalPrisma = (await import("@/api/lib/prisma")).default;
mock.module("@/api/lib/prisma", () => ({ default: app }));
afterAll(() => {
  mock.module("@/api/lib/prisma", () => ({ default: originalPrisma }));
});

const server = (await import("@/app")).default;
const spec = JSON.parse(
  readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as { paths: Record<string, Record<string, unknown>> };

const tag = `contract-${process.pid}`;
let tenantId = 0n;
let userId = 0n;
let cookie = "";

function req(path: string, init: RequestInit = {}): Request {
  return new BunRequest(`http://localhost/api${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie,
      "x-tenant-id": String(tenantId),
    },
  });
}

// The answer, or the contract message when the preload refused it.
async function call(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: unknown } | { contract: string }> {
  try {
    const res = await server.handle(req(path, init));
    const text = await res.text();
    const json = res.headers.get("content-type")?.includes("json");
    return { status: res.status, body: json && text ? JSON.parse(text) : text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("openapi contract:")) return { contract: message };
    throw err;
  }
}

async function ok(path: string, init?: RequestInit) {
  const out = await call(path, init);
  if ("contract" in out) throw new Error(out.contract);
  return out;
}

describe.skipIf(!dbUp)("the published spec against the app's answers", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "Contract tenant", slug: tag },
        select: { id: true },
      })
    ).id;
    const passwordHash = await Bun.password.hash(tag, {
      algorithm: "bcrypt",
      cost: 4,
    });
    userId = (
      await suDb.user.create({
        data: { email: `${tag}@x.test`, passwordHash, lastLoginAt: new Date() },
        select: { id: true },
      })
    ).id;
    await suDb.tenantUser.create({
      data: { tenantId, userId, role: "TENANT_ADMIN" },
    });
    const token = await new SignJWT({
      userId: userId.toString(),
      email: `${tag}@x.test`,
      role: "TENANT_ADMIN",
      tenantId: tenantId.toString(),
      pwd: (await import("@/api/lib/auth")).passwordFingerprint(passwordHash),
    })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    cookie = `fazerai_auth_token=${token}`;
  });

  afterAll(async () => {
    // the tenant's rows go with it (ON DELETE CASCADE), the user is removed by id
    if (tenantId !== 0n)
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    if (userId !== 0n)
      await suDb.$executeRawUnsafe(`DELETE FROM users WHERE id = ${userId}`);
    await suDb.$disconnect();
    await app?.$disconnect();
  });

  test("an agent's list empty and filled, its creation, its record and its deletion", async () => {
    const empty = await ok("/v1/agents");
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ agents: [], total: 0 });

    const created = await ok("/v1/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Contract agent" }),
    });
    expect(created.status).toBeGreaterThanOrEqual(200);
    expect(created.status).toBeLessThan(300);
    const id = String((created.body as { agent: { id: unknown } }).agent.id);

    const filled = await ok("/v1/agents");
    expect(filled.body).toMatchObject({ total: 1 });
    expect((await ok(`/v1/agents/${id}`)).status).toBe(200);

    const deleted = await ok(`/v1/agents/${id}`, {
      method: "DELETE",
      body: JSON.stringify({ confirmName: "Contract agent", password: tag }),
    });
    expect(deleted.status).toBeGreaterThanOrEqual(200);
    expect(deleted.status).toBeLessThan(300);
    expect((await ok("/v1/agents")).body).toMatchObject({ agents: [] });
  });

  test("every published GET without a path parameter keeps the spec", async () => {
    // a credential route spends the IP-shared guessing budget the auth tests count on
    const { isCredentialRequest } = await import("@/api/middlewares/rateLimit");
    const paths = Object.keys(spec.paths).filter(
      (path) =>
        spec.paths[path]?.get &&
        !path.includes("{") &&
        !isCredentialRequest(new Request(`http://localhost/api${path}`)),
    );
    const refused: string[] = [];
    let answered = 0;
    for (const path of paths) {
      const out = await call(path);
      if ("contract" in out) refused.push(out.contract);
      else if (out.status >= 200 && out.status < 300) answered++;
    }
    expect(refused).toEqual([]);
    // most of them answer a 2xx, so the sweep checks bodies and not only refusals
    expect(answered).toBeGreaterThan(paths.length / 2);
  }, 60_000);
});
