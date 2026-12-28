import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Elysia } from "elysia";
import { decodeJwt, SignJWT } from "jose";
import { PrismaClient } from "@/../generated/prisma/client";
import config from "@/config";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";
import { dbProbeFailed } from "@/tests/db-gate";

// How long a session lasts (docs/auth.md): GET /auth/me extends it while it is used. Against real
// rows, through the app's own routes. Time passes by moving every instant of a real token back and
// signing it again, so no test waits.

const { BunRequest, BunResponse } = globalThis as unknown as {
  BunRequest: typeof Request;
  BunResponse: typeof Response;
};

const suUrl = process.env.MIGRATION_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let appDb: PrismaClient | undefined;
if (suUrl && appUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    appDb = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await appDb.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

const originalPrisma = (await import("@/api/lib/prisma")).default;
mock.module("@/api/lib/prisma", () => ({ default: appDb }));
afterAll(() => {
  mock.module("@/api/lib/prisma", () => ({ default: originalPrisma }));
});

const server = (await import("@/app")).default;
const { authPlugin } = await import("@/api/lib/auth");

const COOKIE = "fazerai_auth_token";
const LEGACY_COOKIE = "secretaria_v4_auth_token";
const DAY = 24 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);
const tag = `slide2187-${process.pid}`;
const email = `${tag}@example.com`;
const PASSWORD = "the-password-2187";
let tenantId = 0n;
let otherTenant = 0n;
let userId = 0n;
let passwordHash = "";

type Claims = Record<string, unknown> & { exp: number; jti: string };
const claimsOf = (token: string) => decodeJwt(token) as Claims;
const sign = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(config.jwtSecret));

async function aged(token: string, days: number): Promise<string> {
  const claims: Record<string, unknown> = { ...claimsOf(token) };
  for (const key of ["iat", "exp", "start", "auth_time"]) {
    const value = claims[key];
    if (typeof value === "number") claims[key] = value - days * DAY;
  }
  return sign(claims);
}

const minter = new Elysia()
  .use(authPlugin)
  .post("/mint", async ({ setAuthCookie }) => ({
    token: await setAuthCookie(
      {
        id: userId,
        email,
        name: null,
        googleId: null,
        role: "AGENT",
        tenantId,
      },
      passwordHash,
      { method: "password" },
    ),
  }));

async function signIn(): Promise<string> {
  const res = await minter.handle(
    new BunRequest("http://localhost/mint", { method: "POST" }),
  );
  return ((await res.json()) as { token: string }).token;
}

// happy-dom's Response hides Set-Cookie, so the route answers with Bun's own.
async function call(
  path: string,
  cookie: string,
  init: { method?: string; body?: unknown; hidden?: boolean } = {},
) {
  const own = { Response: globalThis.Response, Headers: globalThis.Headers };
  Object.assign(globalThis, {
    Response: BunResponse,
    Headers: new BunResponse().headers.constructor,
  });
  let response: Response;
  try {
    response = await server.handle(
      new BunRequest(`http://localhost/api${path}`, {
        method: init.method ?? "GET",
        headers: {
          cookie: cookie.includes("=") ? cookie : `${COOKIE}=${cookie}`,
          ...(init.hidden ? { [PAGE_HIDDEN_HEADER]: "1" } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      }),
    );
  } finally {
    Object.assign(globalThis, own);
  }
  const line = response.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${COOKIE}=`));
  const [, value, maxAge] = line?.match(/=([^;]*); Max-Age=(\d+)/) ?? [];
  return {
    response,
    cookie: value || null,
    maxAge: Number(maxAge ?? Number.NaN),
  };
}

async function me(cookie: string, hidden = false) {
  const { response, ...written } = await call("/auth/me", cookie, { hidden });
  const body = (await response.json()) as { user: unknown };
  return { signedIn: body.user != null, ...written };
}
const logout = (token: string) =>
  call("/auth/logout", token, { method: "POST" });
const near = (actual: number, expected: number) =>
  expect(Math.abs(actual - expected)).toBeLessThan(60);

describe.skipIf(!dbUp)("a session in use is extended", () => {
  beforeAll(async () => {
    passwordHash = await Bun.password.hash(PASSWORD, {
      algorithm: "bcrypt",
      cost: 4,
    });
    const tenant = (slug: string) =>
      suDb.tenant.create({
        data: { name: slug, slug },
        select: { id: true },
      });
    tenantId = (await tenant(tag)).id;
    otherTenant = (await tenant(`${tag}-other`)).id;
    userId = (
      await suDb.user.create({
        data: { email, passwordHash },
        select: { id: true },
      })
    ).id;
    await suDb.tenantUser.create({ data: { tenantId, userId, role: "AGENT" } });
  });

  afterAll(async () => {
    if (userId) await suDb.$executeRaw`DELETE FROM users WHERE id = ${userId}`;
    for (const t of [tenantId, otherTenant].filter((t) => t !== 0n)) {
      await suDb.$executeRaw`DELETE FROM audit_logs WHERE tenant_id = ${t}`;
      await suDb.$executeRaw`DELETE FROM invitations WHERE tenant_id = ${t}`;
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${t}`;
    }
    await suDb.$disconnect();
    await appDb?.$disconnect();
  });

  test("a new session lasts 30 days, and reading it on the same day writes no cookie", async () => {
    const session = await signIn();
    near(claimsOf(session).exp, now() + 30 * DAY);
    expect(await me(session)).toMatchObject({ signedIn: true, cookie: null });
  });

  test("past a day it is extended as the same session, with the same sign-in", async () => {
    const session = await aged(await signIn(), 20);
    const { cookie, maxAge } = await me(session);
    const { exp, ...after } = claimsOf(cookie as string);
    near(exp, now() + 30 * DAY);
    near(maxAge, 30 * DAY);
    const { exp: _exp, iat: _iat, ...before } = claimsOf(session);
    expect(after).toMatchObject(before);
    expect(await me(cookie as string)).toMatchObject({
      signedIn: true,
      cookie: null,
    });
  });

  test("a page in the background reads the session without extending it", async () => {
    const session = await aged(await signIn(), 20);
    expect(await me(session, true)).toMatchObject({
      signedIn: true,
      cookie: null,
    });
  });

  test("used every 20 days it ends 180 days after the sign-in", async () => {
    let session = await signIn();
    for (let days = 20; days <= 160; days += 20) {
      session = await aged(session, 20);
      session = (await me(session)).cookie ?? session;
    }
    near(claimsOf(session).exp, now() + 20 * DAY);
    expect(await me(await aged(session, 21))).toMatchObject({
      signedIn: false,
      cookie: null,
    });
  });

  test("the last extension reaches the 180 days even when it is under a day, and only once", async () => {
    // Last extended 149.5 days after the sign-in, and read again at 150.4.
    const signedIn = await aged(await signIn(), 20);
    let session = (await me(signedIn)).cookie as string;
    for (const days of [20, 20, 20, 20, 20, 20, 9.5]) {
      session = (await me(await aged(session, days))).cookie as string;
    }
    session = await aged(session, 0.9);
    const { cookie } = await me(session);
    near(claimsOf(cookie as string).exp, now() + 29.6 * DAY);
    expect(await me(cookie as string)).toMatchObject({
      signedIn: true,
      cookie: null,
    });
  });

  test("logging out with the older copy ends the extended one, until past its end", async () => {
    const older = await aged(await signIn(), 25);
    const extended = (await me(older)).cookie as string;
    await logout(older);
    expect((await me(extended)).signedIn).toBe(false);
    const row = await suDb.endedSession.findUniqueOrThrow({
      where: { jti: claimsOf(older).jti },
    });
    expect(row.expiresAt.getTime() / 1000).toBeGreaterThan(
      claimsOf(extended).exp,
    );
    expect(await me(older)).toMatchObject({ signedIn: false, cookie: null });
  });

  test("a 7-day session from before stays signed in, under the old cookie name too, and its 180 days count from its sign-in", async () => {
    const { start: _start, ...claims } = claimsOf(await signIn());
    const issued = now() - 6 * DAY;
    const old = await sign({ ...claims, iat: issued, exp: issued + 7 * DAY });
    for (const cookie of [old, `${LEGACY_COOKIE}=${old}`]) {
      const read = await me(cookie);
      expect(read.signedIn).toBe(true);
      const after = claimsOf(read.cookie as string);
      near(after.exp, now() + 30 * DAY);
      expect(after.start).toBe(issued);
    }
  });

  test("a session no logout could name keeps its own end", async () => {
    const { jti: _jti, start: _start, ...claims } = claimsOf(await signIn());
    const issued = now() - 6 * DAY;
    const unnamed = await sign({
      ...claims,
      iat: issued,
      exp: issued + 7 * DAY,
    });
    expect(await me(unnamed)).toMatchObject({ signedIn: true, cookie: null });
  });

  test("accepting an invitation signed in does not restart the 180 days", async () => {
    const { createInvite } = await import(
      "@/api/features/invitations/invitation.service"
    );
    const { token } = await createInvite(
      { tenantId: null, userId, role: "SUPER_ADMIN" },
      { tenantId: otherTenant, email, role: "AGENT" },
      suDb,
    );
    const session = await aged(await signIn(), 20);
    const { cookie } = await call("/auth/accept-invite", session, {
      method: "POST",
      body: { token },
    });
    const after = claimsOf(cookie as string);
    expect(after.start).toBe(claimsOf(session).start);
    near(after.exp, now() + 30 * DAY);
  });

  // Last: it changes the account's password.
  test("a password change does not restart the 180 days, and a new sign-in does", async () => {
    let session = await aged(await signIn(), 29);
    session = (await me(session)).cookie as string;
    const { response, cookie } = await call("/auth/password", session, {
      method: "PATCH",
      body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-new` },
    });
    expect(response.status).toBe(200);
    expect(claimsOf(cookie as string).start).toBe(claimsOf(session).start);
    const again = await call("/auth/login", cookie as string, {
      method: "POST",
      body: { email, password: `${PASSWORD}-new` },
    });
    near(claimsOf(again.cookie as string).start as number, now());
  });
});
