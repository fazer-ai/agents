import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { MAX_DB_ID } from "@/lib/db-id";
import {
  AppError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { assertUsableCount, badQueryParam } from "@/lib/query-param";
import {
  asSuperAdminOn,
  runScopedOn,
  SCOPED_TX_OPTIONS,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { emitDeliveryRequeued } from "@/modules/flowlog/webhook";
import { pausedUntilNow, resumeSubscription } from "./pause";

// THE DELIVERY LEDGER AS A SUPPORTED SURFACE: the operator's side of the table whose worker side is
// `worker.ts`, so nobody has to read `outbound_webhook_deliveries` directly: the table is not a
// supported surface, since `attempts` and `lastError` are the worker's and change with it.
//
// The payload never crosses this surface: it does NOT go through the PII scrub `execution_logs` rows
// get, and the subscriber already has it. A ledger answers whether the event arrived, not what was
// in it; the dead-delivery alert line follows the same rule.

export interface WebhookDeliveryDto {
  id: string;
  subscriptionId: string;
  // Whether the subscription is currently enabled, and it is here rather than one join away for a
  // reason: the worker's claim joins `enabled = true`, so a delivery belonging to a disabled
  // subscription sits at PENDING and is never picked up. Without this field a requeue into a
  // disabled subscription looks exactly like a requeue that did nothing.
  subscriptionEnabled: boolean;
  // Until when the subscription is paused after its credential was refused; null when it is not. The
  // same reason as above: a delivery of a paused subscription waits at PENDING.
  subscriptionPausedUntil: string | null;
  event: string;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  lastError: string | null;
  // Set when the POST went out UNSIGNED although the subscription names a signing secret. It rides
  // on DELIVERED rows too, and that is the point: the receiver rejecting an unsigned
  // request does it in ITS log, so without this field the ledger shows a clean 2xx history for
  // deliveries nobody is accepting.
  unsignedReason: string | null;
  // When the content retention cleared its payload; such a delivery can no longer be requeued.
  contentClearedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListDeliveriesOpts {
  status?: string;
  subscriptionId?: bigint;
  event?: string;
  since?: Date;
  until?: Date;
  limit?: number;
  // Keyset: return rows with id < cursor.
  cursor?: bigint;
}

export interface ListDeliveriesResult {
  items: WebhookDeliveryDto[];
  // Pass back as `cursor` to fetch the next (older) page; null when no more rows.
  nextCursor: string | null;
}

// Every column except `payload`. Written as an explicit projection rather than an omit so that a
// column added to the model later does not silently join this surface.
const SELECT = {
  id: true,
  subscriptionId: true,
  event: true,
  status: true,
  attempts: true,
  nextAttemptAt: true,
  deliveredAt: true,
  lastError: true,
  unsignedReason: true,
  contentClearedAt: true,
  createdAt: true,
  updatedAt: true,
  subscription: { select: { enabled: true, pausedUntil: true } },
} as const;

type DeliveryRow = Prisma.OutboundWebhookDeliveryGetPayload<{
  select: typeof SELECT;
}>;

// The four statuses an OUTBOUND delivery can actually hold. `WebhookDeliveryStatus` also carries
// `FAILED`, which only the inbound side writes: accepting it here would answer "no rows" to a
// filter that can never match, so it is refused as an unknown status instead.
export const OUTBOUND_DELIVERY_STATUSES = [
  "PENDING",
  "SENDING",
  "DELIVERED",
  "DEAD",
] as const;
export type OutboundDeliveryStatus =
  (typeof OUTBOUND_DELIVERY_STATUSES)[number];

export function isOutboundDeliveryStatus(
  s: string,
): s is OutboundDeliveryStatus {
  return (OUTBOUND_DELIVERY_STATUSES as readonly string[]).includes(s);
}

function toDto(r: DeliveryRow): WebhookDeliveryDto {
  return {
    id: String(r.id),
    subscriptionId: String(r.subscriptionId),
    subscriptionEnabled: r.subscription.enabled,
    subscriptionPausedUntil:
      pausedUntilNow(r.subscription.pausedUntil)?.toISOString() ?? null,
    event: r.event,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null,
    deliveredAt: r.deliveredAt?.toISOString() ?? null,
    lastError: r.lastError,
    unsignedReason: r.unsignedReason,
    contentClearedAt: r.contentClearedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

// The RANGE of the filters lives here, not in the controller, so MCP is held to the same rule: its
// `since`/`until` arrive as `new Date(string)` and its `limit` as a plain number, and both reach
// Prisma and throw on a value the caller got wrong. A 500 for a caller's typo is the wrong answer
// however the call arrived.
function assertUsableFilters(opts: ListDeliveriesOpts): void {
  for (const key of ["since", "until"] as const) {
    const d = opts[key];
    if (d && Number.isNaN(d.getTime())) badQueryParam(key);
  }
  assertUsableCount(opts.limit, "limit");
}

// An event name is free text (the closed set lives in OUTBOUND_EVENTS, and a delivery can outlive
// an event being retired), so the only thing to refuse here is the empty one.
function assertUsableEvent(e: string): void {
  if (e === "") badQueryParam("event");
}

function assertKnownStatus(s: string): OutboundDeliveryStatus {
  if (!isOutboundDeliveryStatus(s)) {
    throw new AppError(
      `unknown delivery status: ${s}`,
      400,
      "errors.unknownDeliveryStatus",
      { status: s },
      "status",
    );
  }
  return s;
}

// The ids of one page of a tenant's deliveries in one status, newest first, read as the fleet: under the
// tenant policy a status never reaches an index (docs/tenancy.md), and a page of a rare one walks the
// tenant's whole history before it gives up. The tenant is named here because no policy adds it.
// The status is a RANGE on (status, id), never an equality: with `status = X` the order is `id` alone,
// an index without the status serves it too, and the planner, blind to how rare a status is, picks that one.
function deliveryIdsByStatusSql(
  tenantId: bigint,
  status: OutboundDeliveryStatus,
  opts: Omit<ListDeliveriesOpts, "status" | "limit">,
  rows: number,
): Prisma.Sql {
  const value = Prisma.sql`${status}::"WebhookDeliveryStatus"`;
  const filters = [
    ...(opts.since ? [Prisma.sql`created_at >= ${opts.since}::timestamp`] : []),
    ...(opts.until ? [Prisma.sql`created_at <= ${opts.until}::timestamp`] : []),
    ...(opts.subscriptionId !== undefined
      ? [Prisma.sql`subscription_id = ${opts.subscriptionId}`]
      : []),
    ...(opts.event !== undefined ? [Prisma.sql`event = ${opts.event}`] : []),
  ];
  return Prisma.sql`
    SELECT id FROM outbound_webhook_deliveries
     WHERE ${Prisma.join(
       [
         Prisma.sql`tenant_id = ${tenantId}`,
         Prisma.sql`status >= ${value}`,
         Prisma.sql`(status, id) < (${value}, ${opts.cursor ?? MAX_DB_ID})`,
         ...filters,
       ],
       " AND ",
     )}
     ORDER BY status DESC, id DESC
     LIMIT ${rows}`;
}

export async function listWebhookDeliveries(
  ctx: TenantContext,
  opts: ListDeliveriesOpts = {},
  base: PrismaClient = basePrisma,
): Promise<ListDeliveriesResult> {
  assertUsableFilters(opts);
  const take = Math.min(opts.limit ?? 50, 200);
  // `!== undefined`, never truthiness: a filter the caller SENT is a filter, and an empty one is
  // unusable rather than absent. `status: ""` under a truthiness check answers a request for one
  // status with every status, which is the same widening the id parsers refuse one layer up, and
  // this is the layer MCP arrives at, so the rule has to live here to hold for both.
  const status =
    opts.status !== undefined ? assertKnownStatus(opts.status) : undefined;
  if (opts.event !== undefined) assertUsableEvent(opts.event);
  if (status !== undefined)
    return listDeliveriesByStatus(ctx, status, opts, take, base);
  const createdAt: Prisma.DateTimeFilter = {};
  if (opts.since) createdAt.gte = opts.since;
  if (opts.until) createdAt.lte = opts.until;
  const where: Prisma.OutboundWebhookDeliveryWhereInput = {
    ...(opts.since || opts.until ? { createdAt } : {}),
    ...(opts.subscriptionId !== undefined
      ? { subscriptionId: opts.subscriptionId }
      : {}),
    ...(opts.event !== undefined ? { event: opts.event } : {}),
    ...(opts.cursor !== undefined ? { id: { lt: opts.cursor } } : {}),
  };
  const rows = await runScopedOn(base, ctx, async (db) => {
    // The primary key serves this order too, and by default it looks as cheap as `(tenant_id, id)` for a
    // tenant with a large share of the table: the planner assumes its rows are spread evenly, and the
    // page walks past everything other tenants wrote since. A dearer row makes it count the ones it
    // would discard. No JIT, which those costs would otherwise turn on.
    await db.$executeRaw`SELECT set_config('cpu_tuple_cost', '10', true), set_config('jit', 'off', true)`;
    return db.outboundWebhookDelivery.findMany({
      where,
      orderBy: { id: "desc" },
      take: take + 1, // one extra row tells us whether a next page exists
      select: SELECT,
    });
  });
  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  return {
    items: page.map(toDto),
    nextCursor: hasMore ? String(page[page.length - 1]?.id) : null,
  };
}

// How many times a page reads on for the rows it lost between its two reads, and how many ids each of
// those asks for at least: a page that loses a few rows is filled by its second read.
const MAX_READS = 5;
const REFILL_IDS = 50;

// The one read that finds a tenant's rows as the fleet for that tenant's own caller (docs/tenancy.md).
// The fleet read answers ids alone, and they are read again under the tenant policy, the status
// included. The page, the cursor and whether there is a next one come from those rows only, so if the
// first read ever lost its tenant it would find other tenants' ids and none of it would leave here.
async function listDeliveriesByStatus(
  ctx: TenantContext,
  status: OutboundDeliveryStatus,
  opts: ListDeliveriesOpts,
  take: number,
  base: PrismaClient,
): Promise<ListDeliveriesResult> {
  const { tenantId } = ctx;
  if (tenantId === null) throw new TenantTargetRequiredError();
  // One deadline for the page, however many reads it takes. The transactions follow one another, so a
  // page never holds two connections.
  const budget = {
    ...SCOPED_TX_OPTIONS,
    deadline: Date.now() + SCOPED_TX_OPTIONS.timeout,
  };
  const rows: DeliveryRow[] = [];
  let { cursor } = opts;
  for (let read = 0; read < MAX_READS; read++) {
    // One extra row tells whether a next page exists.
    const missing = take + 1 - rows.length;
    const limit = read === 0 ? missing : Math.max(missing, REFILL_IDS);
    const from = { ...opts, cursor };
    const ids = await asSuperAdminOn(
      base,
      async (db) => {
        // With a rare `event` the planner expects one row, and sorts it out of the worker's
        // `(status, next_attempt_at)`, which holds that status for EVERY tenant. Without a sort, the
        // index in this order is the only plan.
        await db.$executeRaw`SELECT set_config('enable_sort', 'off', true), set_config('enable_incremental_sort', 'off', true)`;
        const found = await db.$queryRaw<{ id: bigint }[]>(
          deliveryIdsByStatusSql(tenantId, status, from, limit),
        );
        return found.map((r) => r.id);
      },
      budget,
    );
    const visible = await runScopedOn(
      base,
      ctx,
      (db) =>
        db.outboundWebhookDelivery.findMany({
          where: { id: { in: ids }, status },
          orderBy: { id: "desc" },
          select: SELECT,
        }),
      budget,
    );
    rows.push(...visible);
    if (rows.length > take) {
      const page = rows.slice(0, take);
      return {
        items: page.map(toDto),
        nextCursor: String(page[page.length - 1]?.id),
      };
    }
    if (ids.length < limit) return { items: rows.map(toDto), nextCursor: null };
    cursor = ids[ids.length - 1];
  }
  // A short page would read as the end of the list, and saying there is more would repeat what only the
  // fleet read knows.
  throw new Error(
    `a page of webhook deliveries could not be filled in ${MAX_READS} reads: the rows found kept leaving the status`,
  );
}

export async function getWebhookDelivery(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<WebhookDeliveryDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.outboundWebhookDelivery.findFirst({ where: { id }, select: SELECT }),
  );
  // RLS makes a foreign id indistinguishable from a missing one, which is the point.
  if (!row)
    throw new NotFoundError(
      "webhook delivery not found",
      "errors.webhookDeliveryNotFound",
    );
  return toDto(row);
}

// PUT A DEAD DELIVERY BACK IN THE WORKER'S QUEUE.
//
// `attempts` and `firstAttemptAt` start over, or the retry limits would kill the row again on its first
// post, and a pause of the subscription ends. `lastError` is kept, as on any row retrying at PENDING;
// the count it died at is in the log line emitted here.
// DEAD is the ONLY requeueable status, guarded in the update's own `where`: a SENDING row has a POST
// in flight, and a DELIVERED one would re-send data the receiver already took.
// The audit row is written HERE, inside the lock, so its `before` is the state this call acted on.
export async function requeueWebhookDelivery(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<WebhookDeliveryDto> {
  const { row, before } = await runScopedOn(base, ctx, async (db) => {
    // `FOR UPDATE` is the design, not an optimisation: another operator and the WORKER both
    // write this row, and without the lock the status refused on and the count logged could be
    // stale by the time they are said. RLS is active here, so a foreign id selects nothing (404).
    // The subscription's row first, in the order deleting it takes them: the resume below writes it.
    await db.$queryRaw`
      SELECT 1 FROM webhook_subscriptions
      WHERE id = (SELECT subscription_id FROM outbound_webhook_deliveries WHERE id = ${id})
      FOR UPDATE
    `;
    const locked = await db.$queryRaw<
      Array<{ status: string; attempts: number; cleared: boolean }>
    >`
      SELECT status::text AS status, attempts,
             content_cleared_at IS NOT NULL AS cleared
      FROM outbound_webhook_deliveries
      WHERE id = ${id}
      FOR UPDATE
    `;
    const current = locked[0];
    if (!current)
      throw new NotFoundError(
        "webhook delivery not found",
        "errors.webhookDeliveryNotFound",
      );
    if (current.status !== "DEAD")
      throw new AppError(
        `only a dead delivery can be requeued (this one is ${current.status})`,
        409,
        "errors.webhookDeliveryNotDead",
        { status: current.status },
        "status",
      );
    if (current.cleared)
      throw new AppError(
        "this delivery's content was cleared by the retention period of its subscription, so there is nothing left to send",
        409,
        "errors.webhookDeliveryContentCleared",
      );
    const requeued = await db.outboundWebhookDelivery.update({
      where: { id },
      data: {
        status: "PENDING",
        attempts: 0,
        nextAttemptAt: null,
        firstAttemptAt: null,
      },
      select: { subscriptionId: true },
    });
    await resumeSubscription(db, requeued.subscriptionId);
    const updated = await db.outboundWebhookDelivery.findUniqueOrThrow({
      where: { id },
      select: SELECT,
    });
    await auditMutation(db, ctx, {
      action: "webhook_delivery.requeue",
      target: `webhook_delivery:${id}`,
      // The LOCKED read, not the constant "DEAD" the guard above proved it to be. The two are the
      // same value and only one of them is evidence.
      before: { status: current.status, attempts: current.attempts },
      after: { status: updated.status, attempts: updated.attempts },
    });
    return {
      row: updated,
      before: { status: current.status, attempts: current.attempts },
    };
  });
  if (!row)
    throw new NotFoundError(
      "webhook delivery not found",
      "errors.webhookDeliveryNotFound",
    );
  const dto = toDto(row);
  if (ctx.tenantId !== null) {
    emitDeliveryRequeued({
      tenantId: ctx.tenantId,
      deliveryId: id,
      // biome-ignore lint/plugin/no-bigint-cast: a subscription id off the DTO of the row this function just updated.
      subscriptionId: BigInt(dto.subscriptionId),
      event: dto.event,
      attemptsBefore: before.attempts,
      subscriptionEnabled: dto.subscriptionEnabled,
      base,
    });
  }
  return dto;
}
