import { Prisma } from "@/../generated/prisma/client";
import { ANSWER_WINDOW_HOURS_MAX } from "@/modules/proactive-messages/definition";
import { publicFailureReason } from "@/modules/proactive-messages/failure-reason";
import { deleteStep, type SweepPassOf } from "@/modules/retention/sweep-pass";

// The content retention of events (docs/logs.md, "Content retention"): past the period set on the
// integration that received an event, or on the webhook subscription it was sent to, the sweep
// (src/modules/flowlog/retention.ts) clears what the event carried and keeps the row, so a replay of it
// still answers `duplicate`. The period counts from when the event arrived. With none set, nothing is
// cleared.

const olderThan = (column: Prisma.Sql, days: Prisma.Sql, now: Date) =>
  Prisma.sql`${column} < ${now}::timestamp - make_interval(days => ${days})`;

// Slack on the end of the answer window, for a tap that checked the window right before it closed and
// reads the data right after.
const WINDOW_GRACE = Prisma.sql`interval '1 hour'`;

// The dispatch `p` is done with its data: the answer window, in which a tap reads it, is over. Its end
// is written right before the send, so it stands for a send the channel has not confirmed too. A
// dispatch that has none and may still open one is held for as long as the longest window, from its last
// write: the send can go out long after the event arrived.
const windowOver = (now: Date) => Prisma.sql`
  COALESCE(
    p.answer_until,
    CASE WHEN p.status IN ('queued', 'sending') OR p.record_secret IS NOT NULL
         THEN p.updated_at + make_interval(hours => ${ANSWER_WINDOW_HOURS_MAX}::int)
    END,
    '-infinity'::timestamp) < ${now}::timestamp - ${WINDOW_GRACE}`;

/** The payload of up to `rows` inbound deliveries past their integration's period. */
export function clearInboundContent(rows: number, now: Date): Prisma.Sql {
  return Prisma.sql`
    UPDATE inbound_deliveries SET payload = '{}'::jsonb, content_cleared_at = ${now}
     WHERE id = ANY(ARRAY(
       SELECT d.id
         FROM integration_instances i
         JOIN inbound_deliveries d ON d.integration_instance_id = i.id
        WHERE i.content_retention_days IS NOT NULL
          AND d.content_cleared_at IS NULL
          AND d.status IN ('PROCESSED', 'FAILED')
          AND ${olderThan(Prisma.sql`d.received_at`, Prisma.sql`i.content_retention_days`, now)}
          AND NOT EXISTS (
                SELECT 1 FROM proactive_dispatches p
                 WHERE p.integration_instance_id = i.id
                   AND p.inbound_delivery_id = d.id
                   AND NOT (${windowOver(now)}))
        LIMIT ${rows}))`;
}

const outboundExpired = (now: Date) => Prisma.sql`
       SELECT d.id
         FROM webhook_subscriptions s
         JOIN outbound_webhook_deliveries d ON d.subscription_id = s.id
        WHERE s.content_retention_days IS NOT NULL
          AND d.content_cleared_at IS NULL
          AND d.status IN ('DELIVERED', 'DEAD')
          AND ${olderThan(Prisma.sql`d.created_at`, Prisma.sql`s.content_retention_days`, now)}`;

/** The payload of up to `rows` finished outbound deliveries past their subscription's period. */
export function clearOutboundContent(rows: number, now: Date): Prisma.Sql {
  // The status is repeated outside: a dead delivery requeued between the select and the update is
  // re-checked under its row lock and keeps its payload.
  return Prisma.sql`
    UPDATE outbound_webhook_deliveries SET payload = '{}'::jsonb, content_cleared_at = ${now}
     WHERE id = ANY(ARRAY(${outboundExpired(now)}
        LIMIT ${rows}))
       AND status IN ('DELIVERED', 'DEAD')`;
}

/** Whether `clearOutboundContent` still has rows to clear. */
export const outboundContentLeft = (now: Date): Prisma.Sql =>
  Prisma.sql`SELECT EXISTS(${outboundExpired(now)}) AS more`;

// A reason that is already one of the codes `publicFailureReason` answers with.
const PUBLIC_REASON = "^([a-z_]+|channel_error:[0-9]{1,7}|missing_field: .*)$";

// A dispatch whose inbound delivery is still to finish keeps what it holds: the run that recovers it
// reads the send record to know whether the message went out.
const dispatchExpired = (now: Date) => Prisma.sql`
      FROM integration_instances i
      JOIN proactive_dispatches p ON p.integration_instance_id = i.id
     WHERE i.content_retention_days IS NOT NULL
       AND ${olderThan(Prisma.sql`p.created_at`, Prisma.sql`i.content_retention_days`, now)}
       AND ${windowOver(now)}
       AND NOT EXISTS (
             SELECT 1 FROM inbound_deliveries d
              WHERE d.id = p.inbound_delivery_id AND d.status NOT IN ('PROCESSED', 'FAILED'))
       AND (p.record_secret IS NOT NULL
         OR p.reason !~ ${PUBLIC_REASON}
         OR EXISTS (
              SELECT 1 FROM proactive_taps t
               WHERE t.dispatch_id = p.id
                 AND (t.detail IS NOT NULL OR t.reply_text IS NOT NULL OR t.answer_text IS NOT NULL)))`;

/** Whether `clearDispatchContent` still has rows to clear. */
export const dispatchContentLeft = (now: Date): Prisma.Sql =>
  Prisma.sql`SELECT EXISTS(SELECT 1 ${dispatchExpired(now)}) AS more`;

// What up to `rows` proactive dispatches past their integration's period still hold: the channel's
// sentence, reduced to its public code, the send record, and what their taps ran and answered. Found by
// the content itself and not by a mark, since a late report or a slow action can write after a pass.
export async function clearDispatchContent(
  db: Prisma.TransactionClient,
  rows: number,
  now: Date,
): Promise<number> {
  const found = await db.$queryRaw<{ id: bigint; reason: string | null }[]>`
    SELECT p.id, p.reason ${dispatchExpired(now)}
     LIMIT ${rows}
       FOR UPDATE OF p`;
  if (found.length === 0) return 0;
  const ids = found.map((r) => r.id);
  await db.proactiveTap.updateMany({
    where: { dispatchId: { in: ids } },
    data: { detail: null, replyText: null, answerText: null },
  });
  await db.proactiveDispatch.updateMany({
    where: { id: { in: ids }, recordSecret: { not: null } },
    data: { recordSecret: null },
  });
  const byReason = new Map<string, bigint[]>();
  for (const r of found) {
    if (r.reason === null) continue;
    const reason = publicFailureReason(r.reason);
    if (reason !== r.reason)
      byReason.set(reason, [...(byReason.get(reason) ?? []), r.id]);
  }
  for (const [reason, group] of byReason)
    await db.proactiveDispatch.updateMany({
      where: { id: { in: group } },
      data: { reason },
    });
  return found.length;
}

/** The passes of the sweep that clear content, in the order it runs them. */
export const CONTENT_PASSES: readonly [string, SweepPassOf][] = [
  [
    "content of inbound_deliveries",
    ({ now }) => ({
      step: deleteStep((rows) => clearInboundContent(rows, now)),
    }),
  ],
  [
    "content of proactive_dispatches",
    ({ now }) => ({
      step: async (db, rows) => {
        const n = await clearDispatchContent(db, rows, now);
        return { examined: n, deleted: n };
      },
      rowsLeft: dispatchContentLeft(now),
    }),
  ],
  [
    "content of outbound_webhook_deliveries",
    ({ now }) => ({
      step: deleteStep((rows) => clearOutboundContent(rows, now)),
      rowsLeft: outboundContentLeft(now),
    }),
  ],
];
