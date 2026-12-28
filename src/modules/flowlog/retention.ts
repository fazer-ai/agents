import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { isPrismaTransactionError, postgresCodeOf } from "@/lib/pg-error";
import { asSuperAdminOn, runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  ledgerRetentionCutoffs,
  ledgerRetentionStep,
} from "@/modules/chatwoot/ledger-retention";
import { expiredDoneJobs } from "@/modules/scheduler/done-retention";
import {
  type ClaimedJob,
  enqueueJob,
  enqueueJobUnlessClaimed,
} from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  clearDispatchContent,
  clearInboundContent,
  clearOutboundContent,
  dispatchContentLeft,
  outboundContentLeft,
} from "@/modules/webhooks/content-retention";

// Retention sweep for the high-write execution_logs table (+ terminal alert_deliveries, the turn
// limit's delivered turns, the settled Chatwoot delivery ledger, the agents' kept full turn detail,
// the scheduler's finished jobs, and the content of events past the period set for it). One FLOWLOG_SWEEP job per tenant, armed at boot and self-rearming every
// 24h (a reschedule does NOT consume an attempt). Deletes run RLS-scoped to the job's tenant, one
// bounded batch per transaction, so each batch commits on its own and a pass that stops keeps what it
// deleted. A pass runs for at most SWEEP_PASS_MS; a backlog it leaves is taken by the next run,
// SWEEP_CATCHUP_MS later, until the table is back within the window.

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A table starts at SWEEP_START_ROWS per batch, and each full batch sizes the next by its own time,
// aiming at SWEEP_TARGET_BATCH_MS: twice the rows at most when it ran fast, half at least when it ran
// slow, between SWEEP_MIN_BATCH_ROWS and SWEEP_BATCH_ROWS. The batch is sized by what it costs, so
// it does not have to run out of time to learn its size: a statement cancelled by its budget is a
// timeout the database screen counts and alerts on. A timeout still halves the batch, as the
// exception it should be.
export const SWEEP_BATCH_ROWS = 5000;
const SWEEP_START_ROWS = 1000;
const SWEEP_MIN_BATCH_ROWS = 100;
const SWEEP_TARGET_BATCH_MS = 1000;
// The shared scheduler lane awaits every handler it claimed before its next tick, so a pass is held to
// what one transaction was allowed before, and a backlog drains over many short passes.
export const SWEEP_PASS_MS = 5 * 1000;
export const SWEEP_CATCHUP_MS = 30 * 1000;
// A pause between batches: housekeeping, so it leaves the write bandwidth to the turns.
const SWEEP_PAUSE_MS = 100;
const TURN_DELIVERY_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
// The proactive breaker's automatic limit reads the largest 24h of the last 30 days from these rows.
const PROACTIVE_DELIVERY_RETENTION_MS = 31 * 24 * 60 * 60 * 1000;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export interface SweepOptions {
  /** The first batch's size. */
  batchRows?: number;
  /** The time a batch aims at; 0 keeps every batch at `batchRows`. */
  targetBatchMs?: number;
  passMs?: number;
  pauseMs?: number;
}

// The batch size each tenant's table settled on, so the next pass starts there. Kept per process; a
// restart starts again at SWEEP_START_ROWS.
const batchSizes = new Map<string, number>();
// The tables each tenant's current sweep has not finished yet, in order, so a catch-up pass takes up
// where the last one stopped and never checks again a table the same sweep already finished.
const tablesLeft = new Map<string, number[]>();

/** Test-only: forget the batch sizes and the tables each tenant's sweep has left. Production never calls it. */
export function forgetSweepBatchSizesForTest(): void {
  batchSizes.clear();
  tablesLeft.clear();
}

/** Test-only: the batch size a tenant's table settled on (`<tenantId>:<table index>`). */
export function sweepBatchSizeForTest(key: string): number | undefined {
  return batchSizes.get(key);
}

// The size of the batch after a full one of `size` rows that took `ms`.
export function nextBatchSize(
  size: number,
  ms: number,
  targetMs = SWEEP_TARGET_BATCH_MS,
): number {
  if (targetMs <= 0) return size;
  const factor = Math.min(2, Math.max(0.5, targetMs / Math.max(ms, 1)));
  return Math.min(
    SWEEP_BATCH_ROWS,
    Math.max(SWEEP_MIN_BATCH_ROWS, Math.round(size * factor)),
  );
}

// One batch of a table: how many rows it examined, which decides whether the table is done, and how
// many of them it deleted. For a plain delete the two are the same number.
type Step = (
  db: Prisma.TransactionClient,
  rows: number,
) => Promise<{ examined: number; deleted: number; advance?: () => void }>;

function deleteStep(batch: (rows: number) => Prisma.Sql): Step {
  return async (db, rows) => {
    const n = await db.$executeRaw(batch(rows));
    return { examined: n, deleted: n };
  };
}

interface TableSweep {
  deleted: number;
  done: boolean;
  timeouts: number;
}

// Deletes, one transaction per batch, the rows `step(n)` examines up to n at a time, until a batch
// examines fewer than n (done) or the pass deadline passes (not done). A batch that runs out of time (statement
// timeout, lock timeout, or the transaction outliving its budget) is retried at half the size, down to
// SWEEP_MIN_BATCH_ROWS, in this pass if time is left and in the next one otherwise.
async function deleteInBatches(
  base: PrismaClient,
  ctx: TenantContext,
  key: string,
  step: Step,
  deadline: number,
  o: Required<SweepOptions>,
  // Asked when a batch comes back short, for a table whose outer predicate can keep a picked row: a
  // short batch then does not prove the table is empty.
  rowsLeft?: Prisma.Sql,
): Promise<TableSweep> {
  let deleted = 0;
  let timeouts = 0;
  let size = batchSizes.get(key) ?? o.batchRows;
  while (Date.now() < deadline) {
    let n: number;
    const started = Date.now();
    try {
      const r = await runScopedOn(base, ctx, (db) => step(db, size));
      // Committed: only now may a step that keeps a position move it on.
      r.advance?.();
      n = r.examined;
      deleted += r.deleted;
    } catch (error) {
      if (!ranOutOfTime(error) || size <= SWEEP_MIN_BATCH_ROWS) throw error;
      timeouts++;
      size = Math.max(SWEEP_MIN_BATCH_ROWS, Math.floor(size / 2));
      batchSizes.set(key, size);
      continue;
    }
    if (n < size) {
      const more =
        rowsLeft !== undefined &&
        (
          await runScopedOn(base, ctx, (db) =>
            db.$queryRaw<{ more: boolean }[]>(rowsLeft),
          )
        )[0]?.more === true;
      if (!more) return { deleted, done: true, timeouts };
      continue;
    }
    size = nextBatchSize(size, Date.now() - started, o.targetBatchMs);
    batchSizes.set(key, size);
    if (o.pauseMs > 0) await new Promise((r) => setTimeout(r, o.pauseMs));
  }
  return { deleted, done: false, timeouts };
}

function ranOutOfTime(error: unknown): boolean {
  const code = postgresCodeOf(error);
  return (
    code === "57014" || code === "55P03" || isPrismaTransactionError(error)
  );
}

// One pass over the tables. `done` is false when the deadline cut it short with rows left.
export async function sweepFlowlog(
  base: PrismaClient,
  tenantId: bigint,
  opts: SweepOptions = {},
): Promise<TableSweep> {
  const o: Required<SweepOptions> = {
    batchRows: opts.batchRows ?? SWEEP_START_ROWS,
    targetBatchMs: opts.targetBatchMs ?? SWEEP_TARGET_BATCH_MS,
    passMs: opts.passMs ?? SWEEP_PASS_MS,
    pauseMs: opts.pauseMs ?? SWEEP_PAUSE_MS,
  };
  const deadline = Date.now() + o.passMs;
  const ctx = sysCtx(tenantId);
  const cutoff = new Date(
    Date.now() - config.flowlog.retentionDays * 86_400_000,
  );
  const now = new Date();
  const expiredDone = expiredDoneJobs(now);
  const turnCutoff = new Date(Date.now() - TURN_DELIVERY_RETENTION_MS);
  const proactiveCutoff = new Date(
    Date.now() - PROACTIVE_DELIVERY_RETENTION_MS,
  );
  const ledger = ledgerRetentionCutoffs();
  // `id = ANY(ARRAY(...))`, never `id IN (...)`: the array is computed once, and the delete walks the
  // primary key. Planned as a semi join, the IN form rescanned the tenant's rows once per row picked:
  // 29 s for a batch of 100 over 700k expired rows, measured under RLS.
  // A pass whose outer predicate can keep a row the inner select picked (a text whose expiry a
  // concurrent write moved forward, a job re-armed) carries the read that re-asks a short batch before
  // the table is called done, beside its own delete so the two cannot fall out of step.
  const passes: (
    | ((rows: number) => Prisma.Sql)
    | { batch: (rows: number) => Prisma.Sql; rowsLeft: Prisma.Sql }
    | { step: Step; rowsLeft?: Prisma.Sql }
  )[] = [
    (rows) => Prisma.sql`
      DELETE FROM execution_logs WHERE id = ANY(ARRAY(
        SELECT id FROM execution_logs WHERE created_at < ${cutoff} LIMIT ${rows}))`,
    // Terminal alert deliveries (a row the worker will never touch again) past the cutoff.
    (rows) => Prisma.sql`
      DELETE FROM alert_deliveries WHERE id = ANY(ARRAY(
        SELECT id FROM alert_deliveries
         WHERE status IN ('DELIVERED', 'DEAD') AND created_at < ${cutoff} LIMIT ${rows}))`,
    // NOTE: The turn limit counts the last hour and the proactive limit the last day, so a reply's
    // row goes once two days have passed, whatever the log retention is. A proactive row stays a
    // month, since the breaker's automatic limit is the largest day of the last thirty.
    (rows) => Prisma.sql`
      DELETE FROM agent_turn_deliveries WHERE id = ANY(ARRAY(
        SELECT id FROM agent_turn_deliveries
         WHERE (NOT proactive AND delivered_at < ${turnCutoff})
            OR delivered_at < ${proactiveCutoff}
         LIMIT ${rows}))`,
    {
      step: (db, rows) => ledgerRetentionStep(db, tenantId, rows, ledger),
    },
    // NOTE: An agent's full turn detail leaves at the expiry each row was written with (the
    // agent's own days, never past this cutoff), not at `FLOWLOG_RETENTION_DAYS`. Pointers first,
    // then texts: a text's expiry is the latest of its pointers', so by the time it is due no pointer
    // to it is left. Each is a range over its own `(tenant_id, expires_at)` index, never a join, and
    // the outer predicate is repeated so a text whose expiry a concurrent write just moved forward
    // is re-checked under its row lock and kept.
    (rows) => Prisma.sql`
      DELETE FROM full_detail_refs WHERE id = ANY(ARRAY(
        SELECT id FROM full_detail_refs WHERE expires_at < ${now} LIMIT ${rows}))
        AND expires_at < ${now}`,
    {
      batch: (rows) => Prisma.sql`
        DELETE FROM full_detail_contents WHERE id = ANY(ARRAY(
          SELECT id FROM full_detail_contents WHERE expires_at < ${now} LIMIT ${rows}))
          AND expires_at < ${now}`,
      rowsLeft: Prisma.sql`SELECT EXISTS(SELECT 1 FROM full_detail_contents WHERE expires_at < ${now}) AS more`,
    },
    // NOTE: The scheduler's finished jobs past their kind's window (src/modules/scheduler/done-retention.ts).
    // The outer predicate is repeated so a row re-armed between the select and the delete is
    // re-checked under its row lock and kept: it is PENDING again, and somebody is waiting on it.
    {
      batch: (rows) => Prisma.sql`
        DELETE FROM scheduler_jobs WHERE id = ANY(ARRAY(
          SELECT id FROM scheduler_jobs WHERE ${expiredDone} LIMIT ${rows}))
          AND ${expiredDone}`,
      rowsLeft: Prisma.sql`SELECT EXISTS(SELECT 1 FROM scheduler_jobs WHERE ${expiredDone}) AS more`,
    },
    // The content of events, cleared and not deleted, for the integrations and webhook subscriptions
    // that set a period (src/modules/webhooks/content-retention.ts).
    (rows) => clearInboundContent(rows, now),
    {
      step: async (db, rows) => {
        const n = await clearDispatchContent(db, rows, now);
        return { examined: n, deleted: n };
      },
      rowsLeft: dispatchContentLeft(now),
    },
    {
      batch: (rows) => clearOutboundContent(rows, now),
      rowsLeft: outboundContentLeft(now),
    },
  ];
  // A sweep is done when each table has come back within the window once, over as many passes as it
  // takes: a pass works only the tables the sweep has left, from the one the last pass stopped on. So
  // a table that spends the budget (a backlog, or a slow check) keeps neither the tables after it from
  // being swept nor the sweep from ever finishing.
  const tenantKey = String(tenantId);
  const left = tablesLeft.get(tenantKey) ?? [...passes.keys()];
  let deleted = 0;
  let timeouts = 0;
  while (left.length > 0) {
    const i = left[0] as number;
    const pass = passes[i] as (typeof passes)[number];
    const r = await deleteInBatches(
      base,
      ctx,
      `${tenantId}:${i}`,
      typeof pass === "function"
        ? deleteStep(pass)
        : "step" in pass
          ? pass.step
          : deleteStep(pass.batch),
      deadline,
      o,
      typeof pass === "function" ? undefined : pass.rowsLeft,
    );
    deleted += r.deleted;
    timeouts += r.timeouts;
    if (!r.done) {
      tablesLeft.set(tenantKey, left);
      return { deleted, done: false, timeouts };
    }
    left.shift();
  }
  tablesLeft.delete(tenantKey);
  return { deleted, done: true, timeouts };
}

let handlerOptionsForTest: SweepOptions = {};
/** Test-only: the options the job handler passes to `sweepFlowlog`. Production never calls it. */
export function setSweepOptionsForTest(opts: SweepOptions): void {
  handlerOptionsForTest = opts;
}

export async function flowlogSweepHandler(
  job: ClaimedJob,
  base: PrismaClient,
): Promise<JobResult> {
  const { deleted, done, timeouts } = await sweepFlowlog(
    base,
    job.tenantId,
    handlerOptionsForTest,
  );
  if (timeouts > 0)
    logger.warn(
      { tenantId: String(job.tenantId), timeouts },
      "flowlog sweep: a batch ran out of time and was cut to half its size",
    );
  if (!done)
    logger.info(
      { tenantId: String(job.tenantId), deleted },
      "flowlog sweep: pass ran out of time with a backlog left; running again shortly",
    );
  return {
    outcome: "reschedule",
    runAt: new Date(Date.now() + (done ? SWEEP_INTERVAL_MS : SWEEP_CATCHUP_MS)),
  };
}

let registered = false;
export function registerFlowlogRetentionHandler(): void {
  if (registered) return;
  registerJobHandler("FLOWLOG_SWEEP", flowlogSweepHandler);
  registered = true;
}

// How long after boot the sweep runs. A boot re-arm overwrites `run_at`, so a day out here meant an
// instance restarted more often than daily never ran its sweep, and a restart during a drain left the
// rest for the next day.
export const SWEEP_BOOT_DELAY_MS = 10 * 60 * 1000;

// Arms the per-tenant retention sweep (idempotent — enqueueJob upserts one live row per
// (tenant, kind, dedupeKey), re-arming run_at) SWEEP_BOOT_DELAY_MS out.
const sweepJob = (tenantId: bigint) => ({
  tenantId,
  kind: "FLOWLOG_SWEEP" as const,
  dedupeKey: "flowlog-sweep",
  // NOTE: One perpetual row per tenant, same shape as the follow-up sweep: a completed pass
  // clears the budget, and a boot re-arming it must not.
  rearm: "same-work" as const,
  runAt: new Date(Date.now() + SWEEP_BOOT_DELAY_MS),
});

export async function ensureFlowlogSweep(
  tenantId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await enqueueJob({ ...sweepJob(tenantId), base });
}

// A content retention period was just set: the sweep has to exist, and a tenant created since the boot
// has none yet, or has one waiting for its daily run, which is brought forward. One running, or due
// sooner than this would arm it, is left as it is: every save of the form comes through here, and
// re-arming would put its run off. Best-effort, after the write commits, since the next boot
// arms it too.
export async function armContentRetention(
  tenantId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  const job = sweepJob(tenantId);
  await enqueueJobUnlessClaimed({
    ...job,
    stillWanted: async (db) =>
      (await db.schedulerJob.count({
        where: {
          tenantId,
          kind: "FLOWLOG_SWEEP",
          // What reaches an index under the tenant policy (docs/tenancy.md).
          dedupeKey: job.dedupeKey,
          OR: [
            { status: "CLAIMED" },
            { status: "PENDING", runAt: { lte: job.runAt } },
          ],
        },
      })) === 0,
    base,
  }).catch((err) =>
    logger.warn(
      { tenantId: String(tenantId), err },
      "flowlog sweep arm failed on a content retention change; next boot arms it",
    ),
  );
}

// Arms the sweep for every existing tenant (called once at boot). A tenant created later is swept
// after the next restart; retention windows (days) dwarf restart cadence, so that lag is harmless.
export async function ensureAllFlowlogSweeps(
  base: PrismaClient = basePrisma,
): Promise<void> {
  const tenants = await asSuperAdminOn(base, (db) =>
    db.tenant.findMany({ select: { id: true } }),
  );
  // Same best-effort discipline as ensureAllTenantSweeps: one tenant failing (deleted between the
  // list and the write, transient error) must not deprive every later tenant of its boot re-arm.
  for (const t of tenants) {
    try {
      await ensureFlowlogSweep(t.id, base);
    } catch (err) {
      logger.warn(
        { tenantId: String(t.id), err },
        "flowlog sweep re-arm failed for tenant; continuing",
      );
    }
  }
}
