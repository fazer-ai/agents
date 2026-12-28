import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@/../generated/prisma/client";
import config from "@/config";
import { runScopedOn } from "@/lib/tenancy";
import { sweepFlowlog } from "@/modules/flowlog/retention";
import { requeueWebhookDelivery } from "@/modules/webhooks/outbound/deliveries";
import { outboundDeliveryPass } from "@/modules/webhooks/outbound/retention";
import { dbProbeFailed } from "@/tests/db-gate";

// The retention of finished outbound webhook deliveries (docs/logs.md, "Retention"), against the real
// database as the app role, through the sweep that runs it.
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

const LOG_DAYS = config.flowlog.retentionDays;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
// An hour on each side of a period, in days.
const HOUR = 1 / 24;

type Status = "PENDING" | "SENDING" | "DELIVERED" | "DEAD";

describe.skipIf(!dbUp)("retention of finished outbound deliveries", () => {
  let tenantId = 0n;
  let otherTenantId = 0n;

  beforeAll(async () => {
    const tenant = (name: string) =>
      suDb.tenant.create({
        data: { name, slug: `${name}-${process.pid}` },
        select: { id: true },
      });
    tenantId = (await tenant("outbound-ret")).id;
    otherTenantId = (await tenant("outbound-ret-other")).id;
  });

  afterAll(async () => {
    for (const id of [tenantId, otherTenantId])
      if (id) await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${id}`;
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const subscription = (
    contentRetentionDays: number | null,
    owner = tenantId,
  ) =>
    suDb.webhookSubscription.create({
      data: {
        tenantId: owner,
        url: "https://example.com/hook",
        events: ["conversation.handoff", "heartbeat"],
        contentRetentionDays,
      },
    });

  // A delivery created `created` days ago that reached `status` `ended` days ago, as the worker leaves
  // it: only a delivered one carries `delivered_at`.
  const delivery = async (
    sub: { id: bigint; tenantId: bigint },
    status: Status,
    ended: number,
    o: { event?: string; created?: number } = {},
  ) =>
    (
      await suDb.outboundWebhookDelivery.create({
        data: {
          tenantId: sub.tenantId,
          subscriptionId: sub.id,
          event: o.event ?? "conversation.handoff",
          payload: { a: 1 },
          status,
          createdAt: daysAgo(o.created ?? ended),
          updatedAt: daysAgo(ended),
          deliveredAt: status === "DELIVERED" ? daysAgo(ended) : null,
        },
        select: { id: true },
      })
    ).id;

  const sweep = () => sweepFlowlog(appDb, tenantId, { pauseMs: 0 });

  // Which of the named deliveries a sweep leaves.
  async function survivors(ids: Record<string, bigint>): Promise<string[]> {
    const left = new Set(
      (
        await suDb.outboundWebhookDelivery.findMany({
          where: { id: { in: Object.values(ids) } },
          select: { id: true },
        })
      ).map((r) => r.id),
    );
    return Object.keys(ids).filter((k) => left.has(ids[k] as bigint));
  }

  test("a delivered heartbeat goes after 7 days, every other finished delivery after the log's period", async () => {
    const s = await subscription(null);
    const hb = { event: "heartbeat" };
    const ids = {
      heartbeatIn: await delivery(s, "DELIVERED", 7 - HOUR, hb),
      heartbeatOut: await delivery(s, "DELIVERED", 7 + HOUR, hb),
      deadHeartbeatIn: await delivery(s, "DEAD", LOG_DAYS - HOUR, hb),
      deadHeartbeatOut: await delivery(s, "DEAD", LOG_DAYS + HOUR, hb),
      deliveredIn: await delivery(s, "DELIVERED", LOG_DAYS - HOUR),
      deliveredOut: await delivery(s, "DELIVERED", LOG_DAYS + HOUR),
      deadIn: await delivery(s, "DEAD", LOG_DAYS - HOUR),
      deadOut: await delivery(s, "DEAD", LOG_DAYS + HOUR),
    };
    expect((await sweep()).done).toBe(true);
    expect(await survivors(ids)).toEqual([
      "heartbeatIn",
      "deadHeartbeatIn",
      "deliveredIn",
      "deadIn",
    ]);
  });

  test("a delivery still to finish stays however old, and the period counts from the end, not the creation", async () => {
    const s = await subscription(null);
    const old = LOG_DAYS * 10;
    const ids = {
      pending: await delivery(s, "PENDING", old),
      sending: await delivery(s, "SENDING", old),
      diedToday: await delivery(s, "DEAD", 0, { created: old }),
      deliveredToday: await delivery(s, "DELIVERED", 0, { created: old }),
    };
    await sweep();
    expect(await survivors(ids)).toEqual(Object.keys(ids));
  });

  test("a longer content period of the subscription keeps its deliveries that long, a shorter one changes nothing", async () => {
    const long = await subscription(LOG_DAYS + 30);
    const short = await subscription(1);
    const hb = { event: "heartbeat" };
    const ids = {
      longIn: await delivery(long, "DEAD", LOG_DAYS + 29),
      longOut: await delivery(long, "DEAD", LOG_DAYS + 31),
      longHeartbeat: await delivery(long, "DELIVERED", LOG_DAYS + 29, hb),
      shortIn: await delivery(short, "DEAD", LOG_DAYS - 1),
      shortHeartbeat: await delivery(short, "DELIVERED", 6, hb),
    };
    // Twice: the first pass clears the content of the short one, which must not count as its end.
    await sweep();
    await sweep();
    expect(await survivors(ids)).toEqual([
      "longIn",
      "longHeartbeat",
      "shortIn",
      "shortHeartbeat",
    ]);
  });

  test("a sweep reaches its own workspace only", async () => {
    const theirs = await subscription(null, otherTenantId);
    const ids = { theirs: await delivery(theirs, "DEAD", LOG_DAYS + 5) };
    await sweep();
    expect(await survivors(ids)).toEqual(["theirs"]);
  });

  test("a backlog behind rows it must keep drains page by page, over as many passes as it takes", async () => {
    const s = await subscription(null);
    const kept = await delivery(s, "PENDING", LOG_DAYS + 5);
    await suDb.$executeRaw`
      INSERT INTO outbound_webhook_deliveries
        (tenant_id, subscription_id, event, status, created_at, updated_at)
      SELECT ${tenantId}, ${s.id}, 'x',
             (CASE WHEN g <= 300 THEN 'PENDING' ELSE 'DEAD' END)::"WebhookDeliveryStatus",
             ${daysAgo(LOG_DAYS + 5)}, ${daysAgo(LOG_DAYS + 5)}
        FROM generate_series(1, 1000) g`;
    const count = (status: Status) =>
      suDb.outboundWebhookDelivery.count({
        where: { subscriptionId: s.id, status },
      });
    // No time for a second batch, so each pass is one page and the next one goes on from it.
    const passes: boolean[] = [];
    while (passes.length < 60 && !passes.at(-1))
      passes.push(
        (
          await sweepFlowlog(appDb, tenantId, {
            batchRows: 100,
            targetBatchMs: 0,
            pauseMs: 5,
            passMs: 5,
          })
        ).done,
      );
    expect(passes.at(-1)).toBe(true);
    expect(passes.length).toBeGreaterThan(3);
    expect(await count("DEAD")).toBe(0);
    expect(await count("PENDING")).toBe(301);
    expect(await survivors({ kept })).toEqual(["kept"]);
    // The next sweep begins from the oldest row again, so one it kept goes once its time comes.
    await suDb.$executeRaw`
      UPDATE outbound_webhook_deliveries SET status = 'DEAD' WHERE id = ${kept}`;
    await sweep();
    expect(await survivors({ kept })).toEqual([]);
  });

  test("a dead delivery being requeued while the sweep runs is neither waited on nor deleted", async () => {
    const s = await subscription(null);
    const id = await delivery(s, "DEAD", LOG_DAYS + 5);
    await suDb.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE outbound_webhook_deliveries SET status = 'PENDING' WHERE id = ${id}`;
      expect((await sweep()).done).toBe(true);
    });
    await sweep();
    expect(await survivors({ id })).toEqual(["id"]);
  });

  test("a requeue of a delivery deleted by age answers as an id that does not exist", async () => {
    const s = await subscription(null);
    const id = await delivery(s, "DEAD", LOG_DAYS + 5);
    await sweep();
    await expect(
      requeueWebhookDelivery(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        id,
        appDb,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  // Joined to the page, the table was read whole for each large page, and once per row examined when
  // the planner's statistics were older than its rows: a page of 100 then ran out of its 5 s.
  test("a page reads its own rows, not the whole table", async () => {
    const owner = await suDb.tenant.create({
      data: { name: "outbound-plan", slug: `outbound-plan-${process.pid}` },
      select: { id: true },
    });
    try {
      const s = await subscription(null, owner.id);
      const total = 20_000;
      const page = 1000;
      await suDb.$executeRaw`
        INSERT INTO outbound_webhook_deliveries
          (tenant_id, subscription_id, event, status, created_at, updated_at)
        SELECT ${owner.id}, ${s.id}, 'x', 'DEAD', ${daysAgo(LOG_DAYS + 5)}, ${daysAgo(LOG_DAYS + 5)}
          FROM generate_series(1, ${total}::int)`;
      await suDb.$executeRawUnsafe("ANALYZE outbound_webhook_deliveries");
      const { step } = outboundDeliveryPass({
        tenantId: owner.id,
        now: new Date(),
        logDays: LOG_DAYS,
        logCutoff: daysAgo(LOG_DAYS),
      });
      type Node = {
        "Node Type": string;
        "Actual Rows": number;
        "Actual Loops": number;
        Plans?: Node[];
      };
      let plan: Node | undefined;
      await runScopedOn(
        appDb,
        { tenantId: owner.id, userId: null, role: "TENANT_ADMIN" },
        (db) =>
          step(
            {
              $queryRaw: async (sql: Prisma.Sql) => {
                const [r] = await db.$queryRaw<
                  { "QUERY PLAN": [{ Plan: Node }] }[]
                >(Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
                plan = r?.["QUERY PLAN"][0].Plan;
                return [{ examined: 0, deleted: 0, last: null }];
              },
            } as unknown as Prisma.TransactionClient,
            page,
          ),
      );
      const read = (n: Node): number =>
        (/Index|Seq/.test(n["Node Type"])
          ? n["Actual Rows"] * n["Actual Loops"]
          : 0) + (n.Plans ?? []).reduce((sum, c) => sum + read(c), 0);
      expect(plan).toBeDefined();
      // The page's rows are gone, so the plan read is of a page that ran.
      expect(
        await suDb.outboundWebhookDelivery.count({
          where: { tenantId: owner.id },
        }),
      ).toBe(total - page);
      expect(read(plan as Node)).toBeLessThan(5 * page);
    } finally {
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${owner.id}`;
    }
  });
});
