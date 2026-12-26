import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { SsrfError } from "@/lib/ssrf";
import { asSuperAdminOn, type TenantContext } from "@/lib/tenancy";
import {
  DEFAULT_TOKEN_SECONDS,
  ensureAccessToken,
  readExpiresIn,
  requestAccessToken,
  TokenRequestError,
} from "@/modules/vault/access-token";
import {
  createPendingVaultEntry,
  createVaultEntry,
  listVaultEntryInfos,
  testStoredVaultEntry,
  testVaultValue,
  updateVaultEntry,
} from "@/modules/vault/service";
import type { TokenConfig } from "@/modules/vault/token-config";
import { dbProbeFailed } from "@/tests/db-gate";

// A credential that obtains its own token (docs/integrations.md): the request it makes, and the one
// row per entry that keeps every process on the same token.

const KIND = "oauth_client_credentials";
const CLIENT = {
  clientId: "client-abc-123",
  clientSecret: "s3cr3t/+= value~9",
};
const URL_ = "https://auth.example.com/oauth/token";
const cfg = (over: Partial<TokenConfig> = {}): TokenConfig => ({
  tokenUrl: URL_,
  scope: null,
  params: {},
  clientAuth: "body",
  tokenPrefix: null,
  ...over,
});

interface Sent {
  url: string;
  headers: Record<string, string>;
  form: Record<string, string>;
  redirect: RequestInit["redirect"];
}

// A token endpoint that numbers its tokens, so a test can tell a new one from a stored one.
function tokenServer(
  answer: (n: number) => { status?: number; body: unknown } = (n) => ({
    body: { access_token: `tok-${n}`, expires_in: 3600 },
  }),
  hold: number | ((n: number) => Promise<unknown>) = 0,
) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      redirect: init.redirect,
      form: Object.fromEntries(new URLSearchParams(String(init.body))),
    });
    const { status = 200, body } = answer(sent.length);
    if (typeof hold === "function") await hold(sent.length);
    else if (hold) await new Promise((r) => setTimeout(r, hold));
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status },
    );
  }) as unknown as typeof fetch;
  return { sent, fetchImpl, assertSafe: async (u: string) => new URL(u) };
}

async function failureOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    if (err instanceof TokenRequestError) return err;
    throw err;
  }
  throw new Error("the token request did not fail");
}

describe("the token request", () => {
  test("sends the client in the form, with the scope and the extra parameters", async () => {
    const s = tokenServer();
    const got = await requestAccessToken(
      "client_credentials",
      cfg({ scope: "read write", params: { audience: "https://api.x/" } }),
      CLIENT,
      s,
    );
    expect(got).toEqual({ token: "tok-1", expiresIn: 3600 });
    expect(s.sent[0]?.form).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      scope: "read write",
      audience: "https://api.x/",
    });
    expect(s.sent[0]?.headers.authorization).toBeUndefined();
    // The client goes to the address the entry names and to no other.
    expect(s.sent[0]?.redirect).toBe("error");
  });

  test("sends the client as form-encoded HTTP Basic and leaves it out of the body", async () => {
    const s = tokenServer();
    await requestAccessToken(
      "client_credentials",
      cfg({ clientAuth: "basic" }),
      CLIENT,
      s,
    );
    const pair = Buffer.from("client-abc-123:s3cr3t%2F%2B%3D+value%7E9");
    expect(s.sent[0]?.headers.authorization).toBe(
      `Basic ${pair.toString("base64")}`,
    );
    expect(s.sent[0]?.form).toEqual({ grant_type: "client_credentials" });
  });

  test("a refusal carries the status and the OAuth code, never what the endpoint quoted", async () => {
    const refused = await failureOf(
      requestAccessToken(
        "client_credentials",
        cfg(),
        CLIENT,
        tokenServer(() => ({
          status: 401,
          body: {
            error: "invalid_client",
            error_description: `bad ${CLIENT.clientSecret}`,
          },
        })),
      ),
    );
    expect(refused.failure).toEqual({
      code: "token_rejected",
      status: 401,
      oauthError: "invalid_client",
    });
    expect(JSON.stringify([refused.message, refused])).not.toContain(
      CLIENT.clientSecret,
    );
    const echoed = await failureOf(
      requestAccessToken(
        "client_credentials",
        cfg(),
        { clientId: "app", clientSecret: "plainsecret" },
        tokenServer(() => ({ status: 400, body: { error: "plainsecret" } })),
      ),
    );
    expect(echoed.failure.oauthError).toBeNull();
    const prose = await failureOf(
      requestAccessToken(
        "client_credentials",
        cfg(),
        CLIENT,
        tokenServer(() => ({
          status: 400,
          body: { error: "client s3cr3t was not recognized" },
        })),
      ),
    );
    expect(prose.failure.oauthError).toBeNull();
  });

  test("tells an unusable answer, a refused URL and an unreachable host apart", async () => {
    const code = async (deps: Parameters<typeof requestAccessToken>[3]) =>
      (
        await failureOf(
          requestAccessToken("client_credentials", cfg(), CLIENT, deps),
        )
      ).failure.code;
    expect(await code(tokenServer(() => ({ body: "<html>" })))).toBe(
      "token_invalid_response",
    );
    // A line break would let the endpoint write headers of the API request.
    expect(
      await code(tokenServer(() => ({ body: { access_token: "a\nb" } }))),
    ).toBe("token_invalid_response");
    expect(
      await code(
        tokenServer(() => ({ body: { error: "shop_not_permitted" } })),
      ),
    ).toBe("token_rejected");
    expect(
      await code({
        assertSafe: async () => {
          throw new SsrfError("private address");
        },
      }),
    ).toBe("token_blocked_url");
    expect(
      await code({
        assertSafe: async () => undefined,
        fetchImpl: (async () => {
          throw new TypeError("connection refused");
        }) as unknown as typeof fetch,
      }),
    ).toBe("token_unreachable");
  });

  test("reads a lifetime sent as a number or a string, and defaults one that is absent or junk", () => {
    expect([3600, "7200", 0].map(readExpiresIn)).toEqual([3600, 7200, 0]);
    expect([undefined, "soon", "", -5, null].map(readExpiresIn)).toEqual(
      Array(5).fill(DEFAULT_TOKEN_SECONDS),
    );
  });
});

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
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

describe.if(dbUp)("the stored token", () => {
  const appDb = app as PrismaClient;
  const suDb = su as PrismaClient;
  let tenantId = 0n;
  let otherId = 0n;
  const ctx = (tenant = tenantId): TenantContext => ({
    tenantId: tenant,
    userId: null,
    role: "TENANT_ADMIN",
  });
  let id = 0n;
  let seq = 0;

  beforeAll(async () => {
    const slug = `vat-${process.pid}-${Date.now()}`;
    await asSuperAdminOn(suDb, async (db) => {
      const a = await db.tenant.create({ data: { name: slug, slug } });
      const b = await db.tenant.create({
        data: { name: `${slug}-b`, slug: `${slug}-b` },
      });
      tenantId = a.id;
      otherId = b.id;
    });
  });
  afterAll(async () => {
    await suDb.$executeRaw`DELETE FROM tenants WHERE id IN (${tenantId}, ${otherId})`;
    await su?.$disconnect();
    await app?.$disconnect();
  });
  beforeEach(async () => {
    ({ id } = await createVaultEntry(
      ctx(),
      {
        name: `cred-${++seq}`,
        kind: KIND,
        value: CLIENT,
        oauth: { tokenUrl: URL_ },
      },
      undefined,
      undefined,
      appDb,
    ));
  });

  const get = (
    s: ReturnType<typeof tokenServer>,
    opts: { rejected?: string; at?: number } = {},
  ) =>
    ensureAccessToken(ctx(), id, appDb, {
      ...s,
      rejected: opts.rejected,
      now: opts.at === undefined ? undefined : () => opts.at as number,
    });
  const row = () =>
    suDb.vaultAccessToken.findUnique({ where: { vaultEntryId: id } });
  const info = async () => {
    const all = await listVaultEntryInfos(ctx(), appDb);
    return all.find((e) => e.id === String(id));
  };

  test("is stored encrypted and reused until a little before it expires", async () => {
    const s = tokenServer();
    const t0 = Date.now();
    expect(await get(s, { at: t0 })).toBe("tok-1");
    expect((await row())?.token).not.toContain("tok-1");
    expect(await get(s, { at: t0 + 54 * 60_000 })).toBe("tok-1");
    expect(s.sent).toHaveLength(1);
    // Five minutes before the end of a one-hour token.
    expect(await get(s, { at: t0 + 56 * 60_000 })).toBe("tok-2");
    expect(s.sent).toHaveLength(2);
  });

  test("a short token is kept for nine tenths of its life, not renewed on every call", async () => {
    const s = tokenServer((n) => ({
      body: { access_token: `tok-${n}`, expires_in: 100 },
    }));
    const t0 = Date.now();
    await get(s, { at: t0 });
    expect(await get(s, { at: t0 + 80_000 })).toBe("tok-1");
    expect(await get(s, { at: t0 + 95_000 })).toBe("tok-2");
  });

  test("callers at the same moment share one request", async () => {
    const s = tokenServer(undefined, 200);
    const got = await Promise.all(Array.from({ length: 8 }, () => get(s)));
    expect(new Set(got)).toEqual(new Set(["tok-1"]));
    expect(s.sent).toHaveLength(1);
  });

  test("callers at the same moment share one failure too", async () => {
    // A caller that arrives after the failure asks again, so the answer waits for all five to have
    // read the row and gone for the claim: the second transaction each one opens.
    const opened = Array.from({ length: 5 }, () => 0);
    const all = Promise.withResolvers<void>();
    const s = tokenServer(
      () => ({ status: 401, body: { error: "invalid_client" } }),
      () => all.promise,
    );
    const got = await Promise.allSettled(
      opened.map((_, i) =>
        ensureAccessToken(
          ctx(),
          id,
          new Proxy(appDb, {
            get(target, key) {
              if (key === "$extends") {
                opened[i] = (opened[i] as number) + 1;
                if (opened.every((n) => n >= 2)) all.resolve();
              }
              return Reflect.get(target, key, target);
            },
          }),
          s,
        ),
      ),
    );
    expect(got.every((r) => r.status === "rejected")).toBe(true);
    expect(s.sent).toHaveLength(1);
  });

  test("a rejected token is renewed once, however many callers were refused with it", async () => {
    const s = tokenServer(undefined, 100);
    await get(s);
    const got = await Promise.all(
      Array.from({ length: 4 }, () => get(s, { rejected: "tok-1" })),
    );
    expect(new Set(got)).toEqual(new Set(["tok-2"]));
    expect(s.sent).toHaveLength(2);
    // Refused with a token somebody already replaced.
    expect(await get(s, { rejected: "tok-1" })).toBe("tok-2");
    expect(s.sent).toHaveLength(2);
  });

  test("a renewal that fails keeps the token that has not expired, and says so", async () => {
    const s = tokenServer((n) =>
      n === 1
        ? { body: { access_token: "tok-1", expires_in: 3600 } }
        : { status: 503, body: "down" },
    );
    const t0 = Date.now();
    await get(s, { at: t0 });
    expect(await get(s, { at: t0 + 57 * 60_000 })).toBe("tok-1");
    expect((await info())?.token).toMatchObject({
      state: "failed",
      lastError: { code: "token_rejected", status: 503, oauthError: null },
    });
    const err = await failureOf(get(s, { at: t0 + 61 * 60_000 }));
    expect(err.failure.status).toBe(503);
  });

  test("a call that holds a working token does not wait for a renewal that hangs", async () => {
    const release = Promise.withResolvers<void>();
    const s = tokenServer(undefined, async (n) =>
      n === 1 ? undefined : release.promise,
    );
    const t0 = Date.now();
    await get(s, { at: t0 });
    const at = t0 + 57 * 60_000;
    const began = performance.now();
    const all = await Promise.all([get(s, { at }), get(s, { at })]);
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(all).toEqual(["tok-1", "tok-1"]);
    expect(s.sent).toHaveLength(2);
    // It went on by itself, and the next call has what it brought.
    release.resolve();
    for (let i = 0; i < 100 && (await row())?.leaseUntil; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(await get(s, { at })).toBe("tok-2");
  });

  test("a failed renewal is not repeated at once while the token still works", async () => {
    const s = tokenServer((n) =>
      n === 2
        ? { status: 503, body: "down" }
        : { body: { access_token: `tok-${n}`, expires_in: 3600 } },
    );
    const t0 = Date.now();
    await get(s, { at: t0 });
    const at = t0 + 57 * 60_000;
    expect(await get(s, { at })).toBe("tok-1");
    expect(await get(s, { at: at + 5_000 })).toBe("tok-1");
    expect(s.sent).toHaveLength(2);
    expect(await get(s, { at: at + 11_000 })).toBe("tok-3");
  });

  test("a token the API refused is never the fallback of a failed renewal", async () => {
    const s = tokenServer((n) =>
      n === 1
        ? { body: { access_token: "tok-1", expires_in: 3600 } }
        : { status: 401, body: { error: "invalid_client" } },
    );
    await get(s);
    const err = await failureOf(get(s, { rejected: "tok-1" }));
    expect(err.failure.oauthError).toBe("invalid_client");
  });

  test("a new client or new settings discard the token, a rename does not", async () => {
    const s = tokenServer();
    await get(s);
    await updateVaultEntry(ctx(), id, { name: `renamed-${seq}` }, appDb);
    await updateVaultEntry(ctx(), id, { oauth: { tokenUrl: URL_ } }, appDb);
    expect(await get(s)).toBe("tok-1");
    await updateVaultEntry(
      ctx(),
      id,
      { value: { ...CLIENT, clientSecret: "another" } },
      appDb,
    );
    expect((await info())?.token?.state).toBe("none");
    expect(await get(s)).toBe("tok-2");
    expect(s.sent[1]?.form.client_secret).toBe("another");
    await updateVaultEntry(
      ctx(),
      id,
      { oauth: { tokenUrl: "https://other.example.com/token" } },
      appDb,
    );
    expect(await get(s)).toBe("tok-3");
    expect(s.sent[2]?.url).toBe("https://other.example.com/token");
  });

  test("an edit during a renewal is not overwritten by the token of the old client", async () => {
    const s = tokenServer(undefined, 400);
    const running = get(s);
    while (s.sent.length === 0) await new Promise((r) => setTimeout(r, 10));
    await updateVaultEntry(
      ctx(),
      id,
      { value: { ...CLIENT, clientSecret: "another" } },
      appDb,
    );
    await running;
    expect(await get(s)).toBe("tok-2");
    expect(s.sent[1]?.form.client_secret).toBe("another");
  });

  test("a renewal that outlived its claim does not replace the token of the one that followed", async () => {
    const first = Promise.withResolvers<void>();
    const s = tokenServer(undefined, (n) =>
      n === 1 ? first.promise : Promise.resolve(),
    );
    const slow = get(s);
    while (s.sent.length === 0) await new Promise((r) => setTimeout(r, 10));
    await updateVaultEntry(
      ctx(),
      id,
      { value: { ...CLIENT, clientSecret: "another" } },
      appDb,
    );
    expect(await get(s)).toBe("tok-2");
    first.resolve();
    await slow;
    expect(await get(s)).toBe("tok-2");
    expect(s.sent).toHaveLength(2);
  });

  test("a claim whose process died is taken over once it lapses", async () => {
    await suDb.$executeRaw`
      INSERT INTO vault_access_tokens (vault_entry_id, tenant_id, lease_id, lease_until)
      VALUES (${id}, ${tenantId}, 'dead', timezone('utc', now()) + interval '1 second')`;
    const s = tokenServer();
    const started = Date.now();
    expect(await get(s)).toBe("tok-1");
    expect(Date.now() - started).toBeGreaterThan(700);
  });

  test("another tenant cannot use the credential", async () => {
    const s = tokenServer();
    await get(s);
    expect(await ensureAccessToken(ctx(otherId), id, appDb, s)).toBeNull();
    expect(s.sent).toHaveLength(1);
  });

  test("the listing tells the settings and the state, and nothing secret", async () => {
    const s = tokenServer();
    expect((await info())?.token?.state).toBe("none");
    await get(s);
    const entry = await info();
    expect(entry?.oauth).toEqual(cfg());
    expect(entry?.token).toMatchObject({ state: "valid", lastError: null });
    const text = JSON.stringify(entry);
    for (const v of ["tok-1", CLIENT.clientId, CLIENT.clientSecret])
      expect(text).not.toContain(v);
  });

  test("the test of a stored credential renews its token and reports a refusal by code", async () => {
    const s = tokenServer((n) =>
      n < 3
        ? { body: { access_token: `tok-${n}`, expires_in: 3600 } }
        : { status: 401, body: { error: "invalid_client" } },
    );
    await get(s);
    const ref = `vault:${id}`;
    const ok = await testStoredVaultEntry(ctx(), ref, null, s, appDb);
    expect(ok).toMatchObject({ testable: true, ok: true });
    expect(await get(s)).toBe("tok-2");
    const bad = await testStoredVaultEntry(ctx(), ref, null, s, appDb);
    expect(bad).toEqual({
      testable: true,
      ok: false,
      code: "token_rejected",
      status: 401,
      oauthError: "invalid_client",
    });
  });

  test("a pending entry keeps its settings, needs the client to work and a token URL to be filled", async () => {
    const pending = await createPendingVaultEntry(
      ctx(),
      {
        name: `pend-${seq}`,
        kind: KIND,
        paramName: "X-Access-Token",
        oauth: { tokenUrl: URL_, scope: "read" },
      },
      appDb,
    );
    const s = tokenServer();
    expect(await ensureAccessToken(ctx(), pending.id, appDb, s)).toBeNull();
    expect(
      await testStoredVaultEntry(ctx(), pending.ref, null, s, appDb),
    ).toEqual({ testable: true, ok: false, code: "missing_secret" });
    expect(s.sent).toHaveLength(0);
    await updateVaultEntry(ctx(), pending.id, { value: CLIENT }, appDb);
    expect(await ensureAccessToken(ctx(), pending.id, appDb, s)).toBe("tok-1");
    expect(s.sent[0]?.form.scope).toBe("read");

    const bare = await createPendingVaultEntry(
      ctx(),
      { name: `bare-${seq}`, kind: KIND },
      appDb,
    );
    await expect(
      updateVaultEntry(ctx(), bare.id, { value: CLIENT }, appDb),
    ).rejects.toMatchObject({ field: "oauth.tokenUrl" });
  });

  test("the audit row names what changed without the path, the values or the client", async () => {
    await updateVaultEntry(
      ctx(),
      id,
      {
        oauth: {
          tokenUrl: "https://auth.example.com/tenant-key-77/token",
          params: { audience: "private-value-88" },
        },
      },
      appDb,
    );
    const rows = await suDb.auditLog.findMany({ where: { tenantId } });
    const text = JSON.stringify(rows, (_, v) =>
      typeof v === "bigint" ? String(v) : v,
    );
    expect(text).toContain("https://auth.example.com");
    expect(text).toContain("audience");
    for (const v of [
      "tenant-key-77",
      "private-value-88",
      CLIENT.clientId,
      CLIENT.clientSecret,
    ])
      expect(text).not.toContain(v);
  });
});

describe("the write boundary", () => {
  const ctx: TenantContext = {
    tenantId: 1n,
    userId: null,
    role: "TENANT_ADMIN",
  };

  test("refuses settings it could not use, naming the field", async () => {
    const field = async (oauth: unknown, kind = KIND) => {
      const err = await createVaultEntry(ctx, {
        name: "x",
        kind,
        value: kind === KIND ? CLIENT : "plain-token",
        oauth: oauth as TokenConfig,
      }).then(
        () => null,
        (e: { field?: string }) => e,
      );
      return err?.field;
    };
    expect(await field(undefined)).toBe("oauth.tokenUrl");
    expect(await field({ tokenUrl: "ftp://x.example/t" })).toBe(
      "oauth.tokenUrl",
    );
    expect(await field({ tokenUrl: "https://u:p@x.example/t" })).toBe(
      "oauth.tokenUrl",
    );
    // Stored readable, so the client's own fields have no other way in.
    expect(
      await field({ tokenUrl: URL_, params: { Client_Secret: "s" } }),
    ).toBe("oauth.params");
    expect(await field({ tokenUrl: URL_, clientAuth: "jwt" })).toBe(
      "oauth.clientAuth",
    );
    expect(await field({ tokenUrl: URL_, tokenPrefix: "a\r\nX: b" })).toBe(
      "oauth.tokenPrefix",
    );
    expect(await field({ tokenUrl: URL_ }, "bearer_token")).toBe("oauth");
  });

  test("the test of an unsaved credential asks for a token", async () => {
    const s = tokenServer();
    const r = await testVaultValue(KIND, CLIENT, null, s, null, {
      tokenUrl: URL_,
    });
    expect(r).toMatchObject({ testable: true, ok: true });
    expect(s.sent).toHaveLength(1);
  });
});
