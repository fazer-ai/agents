import { Prisma } from "@/../generated/prisma/client";
import type { SweepPassOf } from "@/modules/retention/sweep-pass";
import type { OutboundEvent } from "@/modules/webhooks/outbound/events";

// How long a delivered heartbeat is kept. It says the instance was alive at a minute nobody asks about
// a week later, and it is most of the table: one a minute per subscription.
export const HEARTBEAT_RETENTION_DAYS = 7;

const HEARTBEAT: OutboundEvent = "heartbeat";

// Where each tenant's walk stands: the last id a page examined. In process, so a restart begins again
// from the oldest row, which costs pages, not rows.
const cursors = new Map<string, bigint>();

// A finished delivery leaves once its period has passed since it finished: the flow log's, less for a
// delivered heartbeat, and the subscription's content period when that is longer, since an operator who
// asked to keep the payload that long means the delivery too. `updated_at` is when a dead one died: the
// worker's write of DEAD is the last one a dead row takes, and the content retention does not touch it.
// The page bounds the rows EXAMINED, so rows the pass must keep are walked once and not once per batch.
// The page reaches the table as an array and never as a join: joined, it read the workspace's rows once
// per row examined on a table the statistics did not know yet, and the whole table on a large page.
// SKIP LOCKED leaves a row being requeued, or going with its subscription, to the next sweep.
export const outboundDeliveryPass: SweepPassOf = ({
  tenantId,
  now,
  logDays,
}) => ({
  step: async (db, rows) => {
    const key = String(tenantId);
    const [r] = await db.$queryRaw<
      { examined: number; deleted: number; last: bigint | null }[]
    >(Prisma.sql`
      WITH page AS MATERIALIZED (
        SELECT d.id FROM outbound_webhook_deliveries d
         WHERE d.tenant_id = ${tenantId} AND d.id > ${cursors.get(key) ?? 0n}
         ORDER BY d.id
         LIMIT ${rows}),
      gone AS (
        DELETE FROM outbound_webhook_deliveries WHERE id = ANY(ARRAY(
          SELECT d.id
            FROM outbound_webhook_deliveries d
            JOIN webhook_subscriptions s ON s.id = d.subscription_id
           WHERE d.id = ANY(ARRAY(SELECT id FROM page))
             AND d.status IN ('DELIVERED', 'DEAD')
             AND (CASE WHEN d.status = 'DELIVERED'
                       THEN COALESCE(d.delivered_at, d.updated_at)
                       ELSE d.updated_at END)
                 < ${now}::timestamp - make_interval(days => GREATEST(
                     CASE WHEN d.status = 'DELIVERED' AND d.event = ${HEARTBEAT}
                          THEN LEAST(${HEARTBEAT_RETENTION_DAYS}::int, ${logDays}::int)
                          ELSE ${logDays}::int END,
                     COALESCE(s.content_retention_days, 0)))
             FOR UPDATE OF d SKIP LOCKED))
        RETURNING 1)
      SELECT (SELECT count(*) FROM page)::int AS examined,
             (SELECT count(*) FROM gone)::int AS deleted,
             (SELECT max(id) FROM page) AS last`);
    if (!r) throw new Error("outbound retention: the page returned no row");
    const { examined, deleted, last } = r;
    return {
      examined,
      deleted,
      // The caller's to call once the page's transaction commits: a page rolled back is examined again.
      advance: () => {
        if (examined < rows || last === null) cursors.delete(key);
        else cursors.set(key, last);
      },
    };
  },
});
