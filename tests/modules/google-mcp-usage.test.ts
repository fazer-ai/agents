import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import type { GoogleMcpCallRecord } from "@/modules/integrations/google-mcp/client";
import {
  type GoogleCredentialProblem,
  type GoogleMcpUsageEvent,
  readGoogleCredentialIssues,
  readGoogleMcpUsage,
  recordGoogleMcpUsage,
} from "@/modules/integrations/google-mcp/usage";
import { dbProbeFailed } from "@/tests/db-gate";

// The per-credential count of calls to Google's MCP servers and the standing problem config health
// reads from it, on the test database under the runtime role (RLS on).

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
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
let otherTenant = 0n;
const entries: bigint[] = [];

function call(
  outcome: GoogleMcpCallRecord["outcome"],
  over: Partial<GoogleMcpCallRecord> = {},
  write?: GoogleMcpUsageEvent["write"],
): GoogleMcpUsageEvent {
  return {
    record: {
      product: "calendar",
      endpoint: "v1self",
      tool: "list_events",
      outcome,
      ...over,
    },
    ...(write ? { write } : {}),
  };
}

// Under the tenant's scope, as config health reads it.
const issuesOf = (ids: bigint[], now: Date) =>
  runScopedOn(appDb, { tenantId, userId: null, role: "TENANT_ADMIN" }, (db) =>
    readGoogleCredentialIssues(db, tenantId, ids, now),
  );

const T0 = new Date("2099-03-10T12:00:00Z");
const later = (min: number) => new Date(T0.getTime() + min * 60_000);

async function entry(tenant: bigint): Promise<bigint> {
  const e = await suDb.vaultEntry.create({
    data: {
      tenantId: tenant,
      name: `g-${entries.length}-${process.pid}`,
      kind: "google_oauth",
      secret: "x",
    },
    select: { id: true },
  });
  entries.push(e.id);
  return e.id;
}

beforeAll(async () => {
  if (!dbUp) return;
  tenantId = (
    await suDb.tenant.create({
      data: { name: "GMCP-USAGE", slug: `gmcp-usage-${process.pid}` },
    })
  ).id;
  otherTenant = (
    await suDb.tenant.create({
      data: { name: "GMCP-USAGE-2", slug: `gmcp-usage2-${process.pid}` },
    })
  ).id;
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.tenant.deleteMany({
    where: { id: { in: [tenantId, otherTenant] } },
  });
});

describe.skipIf(!dbUp)("google mcp usage", () => {
  test("counts every call per UTC day, failures included, newest day first", async () => {
    const id = await entry(tenantId);
    const ref = `vault:${id}`;
    await recordGoogleMcpUsage(tenantId, ref, call("ok"), appDb, T0);
    await recordGoogleMcpUsage(tenantId, ref, call("unavailable"), appDb, T0);
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call("ok"),
      appDb,
      later(24 * 60),
    );
    expect(
      await readGoogleMcpUsage(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        id,
        7,
        appDb,
        later(24 * 60),
      ),
    ).toEqual([
      { day: "2099-03-11", calls: 1, failures: 0 },
      { day: "2099-03-10", calls: 2, failures: 1 },
    ]);
    expect(
      await readGoogleMcpUsage(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        id,
        1,
        appDb,
        later(24 * 60),
      ),
    ).toEqual([{ day: "2099-03-11", calls: 1, failures: 0 }]);
  });

  test("a question put to a person is a call Google answered, not a failure", async () => {
    const id = await entry(tenantId);
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${id}`,
      call("approval_requested", { endpoint: "v1", tool: "create_event" }),
      appDb,
      T0,
    );
    expect(
      await readGoogleMcpUsage(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        id,
        1,
        appDb,
        T0,
      ),
    ).toEqual([{ day: "2099-03-10", calls: 1, failures: 0 }]);
    expect(await issuesOf([id], T0)).toEqual([]);
  });

  test("a call without a vault credential, or one that cannot be written, is dropped without throwing", async () => {
    await recordGoogleMcpUsage(tenantId, null, call("ok"), appDb, T0);
    await recordGoogleMcpUsage(tenantId, "not-a-ref", call("ok"), appDb, T0);
    // Another tenant's entry: RLS refuses the row, and the tool call that already happened is not failed.
    const foreign = await entry(otherTenant);
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${foreign}`,
      call("ok"),
      appDb,
      T0,
    );
    expect(
      await suDb.googleMcpCallCount.count({ where: { vaultEntryId: foreign } }),
    ).toBe(0);
  });

  test("each access refusal names its fix, and a later answered call clears it", async () => {
    const cases: Array<[GoogleMcpUsageEvent, GoogleCredentialProblem]> = [
      [call("unauthorized"), "token_refused"],
      [call("forbidden", { reason: "SERVICE_DISABLED" }), "service_disabled"],
      [
        call("forbidden", { reason: "accessNotConfigured" }),
        "service_disabled",
      ],
      [call("forbidden"), "access_denied"],
      [call("admin_blocked"), "admin_blocked"],
    ];
    for (const [ev, want] of cases) {
      const id = await entry(tenantId);
      await recordGoogleMcpUsage(
        tenantId,
        `vault:${id}`,
        call("ok"),
        appDb,
        T0,
      );
      await recordGoogleMcpUsage(tenantId, `vault:${id}`, ev, appDb, later(1));
      const issues = await issuesOf([id], later(2));
      expect([want, issues.map((i) => i.problem)]).toEqual([want, [want]]);
      // A tool error still means Google accepted the token and ran the tool.
      await recordGoogleMcpUsage(
        tenantId,
        `vault:${id}`,
        call("tool_error"),
        appDb,
        later(3),
      );
      expect(await issuesOf([id], later(4))).toEqual([]);
    }
  });

  test("a timeout or a rate limit says nothing about the credential", async () => {
    const id = await entry(tenantId);
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${id}`,
      call("unauthorized"),
      appDb,
      T0,
    );
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${id}`,
      call("unavailable"),
      appDb,
      later(1),
    );
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${id}`,
      call("rate_limited"),
      appDb,
      later(2),
    );
    expect((await issuesOf([id], later(3))).map((i) => i.problem)).toEqual([
      "token_refused",
    ]);
  });

  test("a write the agent policy refused stands until a write is accepted, across days", async () => {
    const id = await entry(tenantId);
    const ref = `vault:${id}`;
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call(
        "approval_required",
        { tool: "create_event" },
        { ok: false, cause: "agent_policy" },
      ),
      appDb,
      T0,
    );
    // A successful READ the next day does not clear a write refusal.
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call("ok"),
      appDb,
      later(24 * 60),
    );
    const issues = await issuesOf([id], later(24 * 60 + 1));
    expect(issues).toEqual([
      { vaultEntryId: id, problem: "agent_policy", at: T0 },
    ]);
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call("ok", { tool: "create_event" }, { ok: true }),
      appDb,
      later(24 * 60 + 2),
    );
    expect(await issuesOf([id], later(24 * 60 + 3))).toEqual([]);
  });

  test("a refusal older than the window no longer counts", async () => {
    const id = await entry(tenantId);
    await recordGoogleMcpUsage(
      tenantId,
      `vault:${id}`,
      call("unauthorized"),
      appDb,
      T0,
    );
    expect(await issuesOf([id], later(8 * 24 * 60))).toEqual([]);
    expect(await issuesOf([id], later(6 * 24 * 60))).toHaveLength(1);
  });

  test("an access refusal wins over a write refusal", async () => {
    const id = await entry(tenantId);
    const ref = `vault:${id}`;
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call(
        "approval_required",
        { tool: "create_event" },
        { ok: false, cause: "agent_policy" },
      ),
      appDb,
      T0,
    );
    await recordGoogleMcpUsage(
      tenantId,
      ref,
      call("unauthorized"),
      appDb,
      later(1),
    );
    expect((await issuesOf([id], later(2))).map((i) => i.problem)).toEqual([
      "token_refused",
    ]);
  });
});
