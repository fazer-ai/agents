import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import {
  type ListDeliveriesOpts,
  listWebhookDeliveries,
  OUTBOUND_DELIVERY_STATUSES,
} from "@/modules/webhooks/outbound/deliveries";
import { dbProbeFailed } from "@/tests/db-gate";

// A page of the delivery list filtered by status costs a page, however rare the status is in the tenant's
// history. Read under the tenant policy, or with the status as an equality, a rare one walks the whole
// history. With no status, a page costs a page however many rows other tenants wrote since. What is
// asserted is the rows Postgres READS, not the time: the statements the list sends are captured and
// replayed, in the same transaction shape, under EXPLAIN ANALYZE.
const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
const TABLE = "outbound_webhook_deliveries";

function loggingClient(connectionString: string) {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log: [{ emit: "event", level: "query" }],
  });
}

let dbUp = false;
let su: PrismaClient | undefined;
let app: ReturnType<typeof loggingClient> | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = loggingClient(appUrl);
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;
const appDb = app as ReturnType<typeof loggingClient>;

const BULK = 30_000;
const RARE = 5;
// A page of 50, one row more to learn there is a next, read once for the ids and once for the rows.
const PAGE_ROWS = 2 * 51;

let sent: { query: string; params: string }[] = [];
// Mostly delivered, with a few rows of each other status, older than all of them.
let healthy = 0n;
// Mostly dead, with a few delivered ones: the receiver has been down for long.
let broken = 0n;
let healthySub = 0n;

const ctxOf = (tenantId: bigint): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

interface PlanNode {
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
}

function rowsRead(node: PlanNode): number {
  const own =
    node["Relation Name"] === TABLE
      ? (node["Actual Rows"] +
          (node["Rows Removed by Filter"] ?? 0) +
          (node["Rows Removed by Index Recheck"] ?? 0)) *
        node["Actual Loops"]
      : 0;
  return own + (node.Plans ?? []).reduce((n, p) => n + rowsRead(p), 0);
}

// Ids past 2^53 are kept as text, which Postgres reads back into the parameter's own type.
const paramsOf = (json: string): unknown[] =>
  JSON.parse(json.replace(/(?<=[[,])(\d{16,})(?=[,\]])/g, '"$1"'));

async function rowsReadBy(tenantId: bigint, opts: ListDeliveriesOpts) {
  sent = [];
  const page = await listWebhookDeliveries(ctxOf(tenantId), opts, appDb);
  const statements = sent;
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  // As a server has it by default; the suite's clients connect with it off (tests/db-jit.ts).
  await client.query("SET jit = on");
  let read = 0;
  let found = -1;
  let jit = false;
  // Prisma logs a transaction's COMMIT and not its BEGIN, without which the tenant set for it is lost.
  let open = false;
  try {
    for (const { query, params } of statements) {
      if (!open) await client.query("BEGIN");
      open = query !== "COMMIT";
      if (!query.includes(TABLE)) {
        await client.query(query, paramsOf(params));
        continue;
      }
      const { rows } = await client.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
        paramsOf(params),
      );
      const explained = rows[0]["QUERY PLAN"][0];
      const plan: PlanNode = explained.Plan;
      jit ||= explained.JIT !== undefined;
      read += rowsRead(plan);
      found = plan["Actual Rows"];
    }
  } finally {
    await client.end();
  }
  // The replay reads what the list read: one that lost its tenant finds nothing and costs nothing.
  expect(found).toBeGreaterThanOrEqual(page.items.length);
  return { page, read, jit };
}

async function seedTenant(
  name: string,
  rare: readonly string[],
  bulk: string,
  rows: number,
): Promise<bigint> {
  const { id } = await suDb.tenant.create({
    data: { name, slug: `${name}-${process.pid}` },
  });
  const sub = await suDb.webhookSubscription.create({
    data: {
      tenantId: id,
      url: "https://example.com/hook",
      events: ["heartbeat"],
      enabled: false,
    },
  });
  const insert = (status: string, rows: number) =>
    suDb.$executeRaw`
      INSERT INTO outbound_webhook_deliveries
        (tenant_id, subscription_id, event, status, delivered_at, updated_at)
      SELECT ${id}, ${sub.id}, 'heartbeat', ${status}::"WebhookDeliveryStatus",
             CASE WHEN ${status} = 'DELIVERED' THEN now() END, now()
        FROM generate_series(1, ${rows}::int)`;
  for (const status of rare) await insert(status, RARE);
  await insert(bulk, rows);
  return id;
}

describe.skipIf(!dbUp)("the delivery list reads its page", () => {
  beforeAll(async () => {
    appDb.$on("query", (e) => {
      sent.push({ query: e.query, params: e.params });
    });
    healthy = await seedTenant(
      "wdlc-healthy",
      ["DEAD", "PENDING", "SENDING"],
      "DELIVERED",
      // Two thirds of the table: the share at which the primary key looks like the cheaper order.
      2 * BULK,
    );
    const sub = await suDb.webhookSubscription.findFirstOrThrow({
      where: { tenantId: healthy },
      select: { id: true },
    });
    healthySub = sub.id;
    broken = await seedTenant(
      "wdlc-broken",
      ["DELIVERED", "PENDING"],
      "DEAD",
      BULK,
    );
    await suDb.$executeRaw`
      UPDATE outbound_webhook_deliveries SET event = 'conversion'
       WHERE id = (SELECT min(id) FROM outbound_webhook_deliveries
                    WHERE tenant_id = ${healthy} AND status = 'DEAD')`;
    await suDb.$executeRawUnsafe(`ANALYZE ${TABLE}`);
  });

  afterAll(async () => {
    for (const id of [healthy, broken])
      if (id) await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${id}`;
    await su?.$disconnect();
    await app?.$disconnect();
  });

  const tenants = { healthy: () => healthy, broken: () => broken };
  const expected: [keyof typeof tenants, string, number][] = [
    ["healthy", "DEAD", RARE],
    ["healthy", "PENDING", RARE],
    ["healthy", "SENDING", RARE],
    ["healthy", "DELIVERED", 50],
    ["broken", "DEAD", 50],
    ["broken", "PENDING", RARE],
    ["broken", "SENDING", 0],
    ["broken", "DELIVERED", RARE],
  ];
  test.each(expected)(
    "%s workspace, status %s",
    async (name, status, listed) => {
      const { page, read } = await rowsReadBy(tenants[name](), { status });
      expect(page.items).toHaveLength(listed);
      expect(new Set(page.items.map((d) => d.status)).size).toBe(
        listed === 0 ? 0 : 1,
      );
      expect(read).toBeLessThanOrEqual(PAGE_ROWS);
    },
  );

  test("a page in the middle of the history reads no more than the first", async () => {
    const first = await listWebhookDeliveries(
      ctxOf(broken),
      { status: "DEAD", limit: 1 },
      appDb,
    );
    const cursor =
      BigInt(first.nextCursor as string) - BigInt(Math.floor(BULK / 2));
    const { page, read } = await rowsReadBy(broken, { status: "DEAD", cursor });
    expect(page.items[0]?.id).toBe(String(cursor - 1n));
    expect(page.items).toHaveLength(50);
    expect(read).toBeLessThanOrEqual(PAGE_ROWS);
  });

  // The other tenant holds nearly every dead row of the instance.
  test("an event few rows have reads this tenant's rows of the status, not everybody's", async () => {
    const { page, read } = await rowsReadBy(healthy, {
      status: "DEAD",
      event: "conversion",
    });
    expect(page.items).toHaveLength(1);
    expect(read).toBeLessThanOrEqual(RARE + 1);
  });

  // The other tenant wrote every row newer than this one's.
  test.each([
    ["no filter", () => ({})],
    ["an event most rows have", () => ({ event: "heartbeat" })],
    ["a date most rows pass", () => ({ since: new Date(0) })],
    ["a subscription", () => ({ subscriptionId: healthySub })],
  ] as [string, () => ListDeliveriesOpts][])(
    "without a status, %s: the page starts at this tenant's newest row",
    async (_name, opts) => {
      const { page, read } = await rowsReadBy(healthy, opts());
      expect(page.items).toHaveLength(50);
      expect(read).toBeLessThanOrEqual(PAGE_ROWS / 2);
    },
  );

  test("without a status, a page whose cursor is newer than this tenant's rows", async () => {
    const newest = await listWebhookDeliveries(ctxOf(broken), {}, appDb);
    const { page, read } = await rowsReadBy(healthy, {
      cursor: BigInt(newest.items[0]?.id as string),
    });
    expect(page.items).toHaveLength(50);
    expect(read).toBeLessThanOrEqual(PAGE_ROWS / 2);
  });

  test("without a status, an event few rows have reads this tenant's rows and nobody else's", async () => {
    const { page, read, jit } = await rowsReadBy(healthy, {
      event: "conversion",
    });
    expect(page.items).toHaveLength(1);
    expect(read).toBeLessThanOrEqual(2 * BULK + 3 * RARE);
    // The costs the list sets are high enough to turn it on.
    expect(jit).toBe(false);
  });

  // They would steer every later statement of the connection the pool hands back.
  test("the planner settings end with the list's own transaction", async () => {
    const one = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl, max: 1 }),
    });
    const settings = () => one.$queryRaw`
      SELECT name, setting FROM pg_settings
       WHERE name IN ('cpu_tuple_cost', 'jit', 'enable_sort', 'enable_incremental_sort')
       ORDER BY name`;
    try {
      const before = await settings();
      expect(before).toHaveLength(4);
      await listWebhookDeliveries(ctxOf(healthy), {}, one);
      await listWebhookDeliveries(ctxOf(healthy), { status: "DEAD" }, one);
      expect(await settings()).toEqual(before);
    } finally {
      await one.$disconnect();
    }
  });

  test("every status the filter accepts is covered above", () => {
    expect(new Set(expected.map(([, s]) => s))).toEqual(
      new Set(OUTBOUND_DELIVERY_STATUSES),
    );
  });
});
