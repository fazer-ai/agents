import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { emitOutbound } from "@/modules/webhooks/outbound/service";
import { deleteWebhookSubscription } from "@/modules/webhooks/outbound/subscriptions";
import { dbProbeFailed } from "@/tests/db-gate";
import { until } from "@/tests/utils/poll";

// Deleting a webhook that holds more deliveries than one transaction has time to delete: it stops
// receiving before the first batch, the batches are each a commit of their own, and a deletion stopped
// at any point is taken up by the same call.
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
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

let tenantId = 0n;
const ctx = (): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

async function webhookWith(deliveries: number): Promise<bigint> {
  const { id } = await suDb.webhookSubscription.create({
    data: {
      tenantId,
      url: "https://example.com/hook",
      events: ["conversation.created"],
    },
  });
  await suDb.$executeRaw`
    INSERT INTO outbound_webhook_deliveries
      (tenant_id, subscription_id, event, status, updated_at)
    SELECT ${tenantId}, ${id}, 'conversation.created',
           (ARRAY['DELIVERED', 'DEAD', 'PENDING'])[1 + g % 3]::"WebhookDeliveryStatus", now()
      FROM generate_series(1, ${deliveries}::int) g`;
  return id;
}

const left = (subscriptionId: bigint) =>
  suDb.outboundWebhookDelivery.count({ where: { subscriptionId } });
const stored = (id: bigint) =>
  suDb.webhookSubscription.findUnique({ where: { id } });
const trail = async (id: bigint) =>
  (
    await suDb.auditLog.findMany({
      where: { tenantId, target: `webhook:${id}` },
      orderBy: { id: "asc" },
      select: { action: true },
    })
  ).map((r) => r.action);

const FIXED = { batchRows: 100, targetBatchMs: 0, pauseMs: 0 };

describe.skipIf(!dbUp)("deleting a webhook with many deliveries", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "WHDEL", slug: `whdel-${process.pid}` },
    });
    tenantId = t.id;
  });
  afterAll(async () => {
    if (tenantId)
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${tenantId}`;
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("its deliveries of every status go, and another webhook's stay", async () => {
    const other = await webhookWith(30);
    const id = await webhookWith(250);
    await deleteWebhookSubscription(ctx(), id, appDb, FIXED);
    expect(await stored(id)).toBeNull();
    expect(await left(id)).toBe(0);
    expect(await left(other)).toBe(30);
    expect((await stored(other))?.enabled).toBe(true);
    expect(await trail(id)).toEqual(["webhook.update", "webhook.delete"]);
  });

  test("out of time, it stays disabled with fewer deliveries, and the same call ends it", async () => {
    const id = await webhookWith(250);
    // The pause after the first batch outlasts the pass.
    const err = await deleteWebhookSubscription(ctx(), id, appDb, {
      ...FIXED,
      passMs: 200,
      pauseMs: 250,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(409);
    expect((err as AppError).translationKey).toBe(
      "errors.webhookDeleteUnfinished",
    );
    expect((await stored(id))?.enabled).toBe(false);
    expect(await left(id)).toBe(150);
    expect(await trail(id)).toEqual(["webhook.update"]);

    await deleteWebhookSubscription(ctx(), id, appDb, FIXED);
    expect(await stored(id)).toBeNull();
    expect(await left(id)).toBe(0);
    expect(await trail(id)).toEqual(["webhook.update", "webhook.delete"]);
  });

  test("it receives nothing new before the first batch, and what was already on its way goes with it", async () => {
    const id = await webhookWith(10);
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Parks the first batch on one of its rows.
    const holder = suDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT 1 FROM outbound_webhook_deliveries WHERE subscription_id = ${id} FOR UPDATE`;
        locked.resolve();
        await release.promise;
      },
      { timeout: 30_000 },
    );
    holder.catch(locked.reject);
    await locked.promise;
    const deletion = deleteWebhookSubscription(ctx(), id, appDb, FIXED);
    try {
      await until("the first batch parked on a held delivery", async () => {
        const [found] = await suDb.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE '%DELETE FROM outbound_webhook_deliveries%'`;
        return (found?.n ?? 0n) > 0n;
      });
      expect((await stored(id))?.enabled).toBe(false);
      expect(
        await runScopedOn(appDb, ctx(), (db) =>
          emitOutbound(db, tenantId, "conversation.created", {}),
        ),
      ).toBe(
        await suDb.webhookSubscription.count({
          where: { tenantId, enabled: true },
        }),
      );
      expect(await left(id)).toBe(10);
      // An event that read the webhook while it was still enabled.
      await suDb.outboundWebhookDelivery.create({
        data: { tenantId, subscriptionId: id, event: "conversation.created" },
      });
    } finally {
      release.resolve();
      await holder;
    }
    await deletion;
    expect(await stored(id)).toBeNull();
    expect(await left(id)).toBe(0);
  });

  test("a batch cut short by another deletion does not leave the rest to the last transaction", async () => {
    const id = await webhookWith(250);
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Another deletion has taken the 40 oldest rows and not committed yet.
    const other = suDb.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          DELETE FROM outbound_webhook_deliveries WHERE id = ANY(ARRAY(
            SELECT id FROM outbound_webhook_deliveries
             WHERE subscription_id = ${id} ORDER BY id LIMIT 40))`;
        locked.resolve();
        await release.promise;
      },
      { timeout: 30_000 },
    );
    other.catch(locked.reject);
    await locked.promise;
    const sent: string[] = [];
    const watched = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
      log: [{ emit: "event", level: "query" }],
    });
    watched.$on("query", (e) => {
      if (e.query.includes("DELETE FROM outbound_webhook_deliveries"))
        sent.push(e.query);
    });
    try {
      const deletion = deleteWebhookSubscription(ctx(), id, watched, FIXED);
      try {
        await until("the first batch parked on a taken row", async () => {
          const [found] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query LIKE '%DELETE FROM outbound_webhook_deliveries%'`;
          return (found?.n ?? 0n) > 0n;
        });
      } finally {
        release.resolve();
        await other;
      }
      await deletion;
    } finally {
      await watched.$disconnect();
    }
    // 60 of the first 100, then 100, then the last 50.
    expect(sent.length).toBe(3);
    expect(await stored(id)).toBeNull();
    expect(await left(id)).toBe(0);
  });

  test("a second deletion of the same webhook finds nothing", async () => {
    const id = await webhookWith(1);
    await deleteWebhookSubscription(ctx(), id, appDb);
    const err = await deleteWebhookSubscription(ctx(), id, appDb).catch(
      (e) => e,
    );
    expect((err as AppError).statusCode).toBe(404);
    expect(await trail(id)).toEqual(["webhook.update", "webhook.delete"]);
  });
});
