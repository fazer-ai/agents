import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { readRetryAfter, transientStatus } from "@/lib/http-retry";
import { runInPoolClass } from "@/lib/pool-class";
import { sanitizeErrorMessage } from "@/lib/redact";
import { isDraining } from "@/lib/shutdown";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { asSuperAdminOn, runScopedOn, type TenantContext } from "@/lib/tenancy";
import { tickFailures } from "@/lib/tick-failure";
import { runWithWorkLabel } from "@/lib/work-label";
import {
  emitDeliveryDead,
  emitSubscriptionPaused,
} from "@/modules/flowlog/webhook";
import { renewingFetch } from "@/modules/vault/renewing-fetch";
import { resolveSigningSecret } from "@/modules/vault/service";
import { type ExtraHeadersResult, resolveWebhookHeaders } from "./headers";
import { AUTH_PAUSE_MS, AUTH_REFUSALS_TO_PAUSE, isAuthRefusal } from "./pause";
import { nextBackoffMs } from "./service";
import { outboundHeaders } from "./signing";

// Outbound webhook delivery worker (claim + deliver side). A single-replica tick claims due
// PENDING deliveries cross-tenant (asSuperAdmin / FOR UPDATE SKIP LOCKED), then for each:
// resolves the per-tenant signing secret (RLS-scoped), POSTs the signed payload OUTSIDE any
// transaction (SSRF-checked, no redirects, timeout), and records the outcome: DELIVERED,
// back to PENDING with full-jitter backoff, or DEAD once the answer will not change or the
// subscription's retry limits are reached. A subscription whose credential is refused several times in
// a row is paused (./pause.ts). The delivery id is a
// stable dedupe key (x-fazerai-delivery) so at-least-once retries are safe for receivers.

// Crash safety: the claim flips status to SENDING; a crash between claim and outcome would
// strand the row, so each tick first reaps stale SENDING rows back to PENDING. The reentrancy
// guard makes this safe under a single replica; FOR UPDATE SKIP LOCKED future-proofs it.

const CLAIM_LIMIT = 50;
const DELIVERY_CONCURRENCY = 10;
const STALE_SENDING_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
// No wave starts after this long in a batch, so a slow receiver neither holds the tick nor leaves its
// claimed rows SENDING past STALE_SENDING_MS.
const BATCH_BUDGET_MS = 40_000;
const MAX_ERROR_LEN = 500;

export interface OutboundWorkerOptions {
  base?: PrismaClient;
  claimLimit?: number;
  staleMs?: number;
  requestTimeoutMs?: number;
  // NOTE: injectable for tests — default to the real network/SSRF path / wall clock.
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<URL>;
  now?: () => number;
  // NOTE: test-only isolation, mirroring the alert worker's. Scopes the claim + reap to one tenant
  // so two suites sharing the test database cannot steal each other's deliveries (the claim is
  // cross-tenant, and SKIP LOCKED hands a row to whoever gets there first). Unset in production =
  // global claim, which is correct under the single-leader invariant.
  tenantId?: bigint;
}

export interface OutboundBatchSummary {
  reaped: number;
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
}

interface ClaimedDelivery {
  id: bigint;
  tenantId: bigint;
  subscriptionId: bigint;
  event: string;
  payload: unknown;
  attempts: number;
  url: string;
  secretRef: string | null;
  // The subscription's extra headers as stored (`headers.ts`); secrets are still vault references.
  headers: unknown;
  firstAttemptAt: Date | null;
  maxAttempts: number;
  retryWindowMinutes: number;
  authRefusals: number;
  authEpoch: number;
}

// `held`: put back untouched, because its subscription was paused after the claim.
type DeliveryOutcome = "delivered" | "retried" | "dead" | "held";

// What one attempt got. `status` is null when no answer came back.
interface AttemptResult {
  outcome: DeliveryOutcome;
  status: number | null;
}

// System worker context. tenantId pins the RLS scope for the row's own tenant; role is
// only carried for the TenantContext shape (no authorization decision is made off it here).
function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// `sanitizeErrorMessage` rather than a bare cut: this string is stored in `last_error`, and the
// exceptions a delivery produces wrap what the remote endpoint answered. See the function's own
// header for why a NUL or an orphan surrogate costs the whole write.
function errMsg(err: unknown): string {
  return sanitizeErrorMessage(err, MAX_ERROR_LEN);
}

// Reset SENDING rows stranded by a crash back to PENDING (cross-tenant; the reaper does not
// know tenants). attempts is untouched: the claim never incremented it.
async function reapStaleSending(
  base: PrismaClient,
  staleMs: number,
  now: () => number,
  tenantId?: bigint,
): Promise<number> {
  const cutoff = new Date(now() - staleMs);
  const { count } = await asSuperAdminOn(base, (db) =>
    db.outboundWebhookDelivery.updateMany({
      where: {
        status: "SENDING",
        updatedAt: { lt: cutoff },
        ...(tenantId != null ? { tenantId } : {}),
      },
      data: { status: "PENDING" },
    }),
  );
  return count;
}

// Claim due deliveries cross-tenant. FOR UPDATE OF d SKIP LOCKED locks only the delivery rows
// (not the joined subscription); the join leaves the deliveries of a disabled or paused subscription
// PENDING until it is re-enabled or resumes, rather than killing them. While the count that paused it
// stands, a subscription with a request out gets no other: the first answer decides for the rest.
async function claimDueDeliveries(
  base: PrismaClient,
  limit: number,
  now: () => number,
  tenantId?: bigint,
): Promise<ClaimedDelivery[]> {
  // NOTE: a tick already past its timer when SIGTERM arrives claims nothing new (src/lib/shutdown.ts).
  if (isDraining()) return [];
  const tenantClause =
    tenantId != null
      ? Prisma.sql`AND d2.tenant_id = ${tenantId}`
      : Prisma.empty;
  // One clock for the schedule and for the reaper, which compares `updated_at` with it.
  const at = new Date(now());
  return asSuperAdminOn(
    base,
    (db) =>
      db.$queryRaw<ClaimedDelivery[]>`
      UPDATE outbound_webhook_deliveries AS d
      SET status = 'SENDING', updated_at = ${at}
      FROM (
        SELECT d2.id, s2.url, s2.secret_ref, s2.headers, s2.max_attempts,
          s2.retry_window_minutes, s2.auth_refusals, s2.auth_epoch
        FROM outbound_webhook_deliveries d2
        JOIN webhook_subscriptions s2 ON s2.id = d2.subscription_id
        WHERE d2.status = 'PENDING'
          AND (d2.next_attempt_at IS NULL OR d2.next_attempt_at <= ${at})
          AND s2.enabled = true
          AND (s2.paused_until IS NULL OR s2.paused_until <= ${at})
          AND (
            s2.auth_refusals < ${AUTH_REFUSALS_TO_PAUSE}
            OR NOT EXISTS (
              SELECT 1 FROM outbound_webhook_deliveries o
              WHERE o.subscription_id = s2.id AND o.status = 'SENDING'
            )
          )
          ${tenantClause}
        ORDER BY d2.next_attempt_at NULLS FIRST, d2.id
        FOR UPDATE OF d2 SKIP LOCKED
        LIMIT ${limit}
      ) picked
      WHERE d.id = picked.id
      RETURNING
        d.id,
        d.tenant_id        AS "tenantId",
        d.subscription_id  AS "subscriptionId",
        d.event,
        d.payload,
        d.attempts,
        picked.url,
        picked.secret_ref  AS "secretRef",
        picked.headers,
        d.first_attempt_at          AS "firstAttemptAt",
        picked.max_attempts         AS "maxAttempts",
        picked.retry_window_minutes AS "retryWindowMinutes",
        picked.auth_refusals        AS "authRefusals",
        picked.auth_epoch           AS "authEpoch"
    `,
  );
}

// `unsignedReason` rides along on EVERY terminal write, including this one, because it describes the
// attempt and not its outcome. A receiver rejecting an unsigned POST does it in ITS log, so without
// this column the ledger would show a clean 2xx history for deliveries thrown away on arrival.
async function finalizeDelivered(
  base: PrismaClient,
  d: ClaimedDelivery,
  unsignedReason: string | null,
): Promise<void> {
  await runScopedOn(base, sysCtx(d.tenantId), (db) =>
    db.outboundWebhookDelivery.update({
      where: { id: d.id },
      data: {
        status: "DELIVERED",
        deliveredAt: new Date(),
        attempts: d.attempts + 1,
        nextAttemptAt: null,
        lastError: null,
        unsignedReason,
      },
    }),
  );
}

// THE ONLY WRITE OF DEAD, so every road to it (an answer that will not change, the retry limits, a URL
// the SSRF guard refuses on sight, any future one) announces the death without anyone remembering to.
async function finalizeDead(
  base: PrismaClient,
  d: ClaimedDelivery,
  attempts: number,
  error: string,
  unsignedReason: string | null,
): Promise<DeliveryOutcome> {
  await runScopedOn(base, sysCtx(d.tenantId), (db) =>
    db.outboundWebhookDelivery.update({
      where: { id: d.id },
      data: { status: "DEAD", attempts, lastError: error, unsignedReason },
    }),
  );
  // Fire-and-forget, and AFTER the write: the row is the fact, the line is the notification, and a
  // failed notification must never leave a delivery claimed forever.
  emitDeliveryDead({
    tenantId: d.tenantId,
    deliveryId: d.id,
    subscriptionId: d.subscriptionId,
    event: d.event,
    attempts,
    error,
    base,
  });
  return "dead";
}

// Retryable failure: increment attempts and schedule the next one with full-jitter backoff, never
// before the receiver's `Retry-After`. DEAD once the subscription's attempts are used, or when the next
// one would start past its retry window. The row's tenant scopes the update via RLS.
async function finalizeFailure(
  base: PrismaClient,
  d: ClaimedDelivery,
  error: string,
  now: () => number,
  startedAt: number,
  unsignedReason: string | null,
  retryAfterMs: number | null = null,
): Promise<DeliveryOutcome> {
  const attemptsAfter = d.attempts + 1;
  if (attemptsAfter >= d.maxAttempts)
    return finalizeDead(base, d, attemptsAfter, error, unsignedReason);
  const firstAttemptAt = d.firstAttemptAt ?? new Date(startedAt);
  const next =
    now() + Math.max(nextBackoffMs(attemptsAfter), retryAfterMs ?? 0);
  if (next > firstAttemptAt.getTime() + d.retryWindowMinutes * 60_000)
    return finalizeDead(
      base,
      d,
      attemptsAfter,
      `${error} (the next attempt would start after the ${d.retryWindowMinutes} min allowed for retries)`,
      unsignedReason,
    );
  await runScopedOn(base, sysCtx(d.tenantId), (db) =>
    db.outboundWebhookDelivery.update({
      where: { id: d.id },
      data: {
        status: "PENDING",
        attempts: attemptsAfter,
        nextAttemptAt: new Date(next),
        firstAttemptAt,
        lastError: error,
        unsignedReason,
      },
    }),
  );
  return "retried";
}

async function deliverClaimed(
  base: PrismaClient,
  d: ClaimedDelivery,
  opts: OutboundWorkerOptions,
): Promise<AttemptResult> {
  const assertSafe = opts.assertSafe ?? assertSafeOutboundUrl;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const startedAt = now();
  const unanswered = async (
    outcome: Promise<DeliveryOutcome>,
  ): Promise<AttemptResult> => ({ outcome: await outcome, status: null });

  // A blocked URL can never succeed → permanent failure, not a retry loop.
  try {
    await assertSafe(d.url);
  } catch (err) {
    return unanswered(finalizeDead(base, d, d.attempts + 1, errMsg(err), null));
  }

  // Per-tenant signing secret, through a tenant-scoped read (RLS active, least privilege). A
  // read that THROWS is transient, so it falls through to retry/backoff. A ref that does not resolve
  // still sends, UNSIGNED, so a receiver that does not verify keeps working, and the row carries
  // `unsignedReason` naming which credential problem the operator has to fix.
  let secret: string | null = null;
  let unsignedReason: string | null = null;
  try {
    const resolved = await runScopedOn(base, sysCtx(d.tenantId), (db) =>
      resolveSigningSecret(db, d.secretRef),
    );
    secret = resolved.secret;
    unsignedReason = resolved.unsignedReason;
  } catch (err) {
    return unanswered(
      finalizeFailure(
        base,
        d,
        `secret resolution failed: ${errMsg(err)}`,
        now,
        startedAt,
        null,
      ),
    );
  }

  const extra = await resolveWebhookHeaders(base, d.tenantId, d.headers).catch(
    (err): ExtraHeadersResult => ({
      ok: false,
      error: `header credential read failed: ${errMsg(err)}`,
    }),
  );
  if (!extra.ok)
    return unanswered(
      finalizeFailure(base, d, extra.error, now, startedAt, unsignedReason),
    );

  const ts = Math.floor(now() / 1000);
  // The stored payload IS the versioned envelope (built at emit time by buildOutboundEnvelope):
  // { version, instance_id, event, occurred_at, tenant_id, data }. POST it verbatim — the
  // delivery id (retry dedupe key) travels in the x-fazerai-delivery header, not the body.
  const rawBody = JSON.stringify(d.payload ?? {});
  const headers = outboundHeaders({
    contentType: "application/json",
    deliveryId: String(d.id),
    timestampSeconds: ts,
    rawBody,
    secret,
    extra: extra.headers,
  });

  let status: number;
  let retryAfter: string | null;
  try {
    const send = renewingFetch(fetchImpl, extra.renewable ?? [], {
      beforeResend: async (target) => {
        await assertSafe(target);
        return true;
      },
    });
    const res = await send(d.url, {
      method: "POST",
      headers,
      body: rawBody,
      // Never followed (the guard above checked this URL and no other), and answered with its own
      // status: a moved receiver is not a broken connection.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after");
  } catch (err) {
    return unanswered(
      finalizeFailure(
        base,
        d,
        `request failed: ${errMsg(err)}`,
        now,
        startedAt,
        unsignedReason,
      ),
    );
  }

  if (status >= 200 && status < 300) {
    await finalizeDelivered(base, d, unsignedReason);
    return { outcome: "delivered", status };
  }
  const error = `non-2xx response: ${status}`;
  const outcome = transientStatus(status)
    ? await finalizeFailure(
        base,
        d,
        error,
        now,
        startedAt,
        unsignedReason,
        readRetryAfter(retryAfter, now()),
      )
    : await finalizeDead(base, d, d.attempts + 1, error, unsignedReason);
  return { outcome, status };
}

// The row back as it was claimed: no request went out for it.
async function putBack(
  base: PrismaClient,
  d: ClaimedDelivery,
): Promise<DeliveryOutcome> {
  await runScopedOn(base, sysCtx(d.tenantId), (db) =>
    db.outboundWebhookDelivery.update({
      where: { id: d.id },
      data: { status: "PENDING" },
    }),
  );
  return "held";
}

// One more refusal in the subscription's count, which pauses it at AUTH_REFUSALS_TO_PAUSE. A write of
// no row means the subscription resumed after this batch claimed it: the refusal was of the credential
// it no longer uses.
async function countRefusal(
  base: PrismaClient,
  d: ClaimedDelivery,
  now: () => number,
): Promise<{ refusals: number; paused: boolean }> {
  const until = new Date(now() + AUTH_PAUSE_MS);
  const rows = await runScopedOn(
    base,
    sysCtx(d.tenantId),
    (db) =>
      db.$queryRaw<{ refusals: number }[]>`
      UPDATE webhook_subscriptions
      SET auth_refusals = auth_refusals + 1,
          paused_until = CASE WHEN auth_refusals + 1 >= ${AUTH_REFUSALS_TO_PAUSE}
                              THEN ${until} ELSE paused_until END
      WHERE id = ${d.subscriptionId} AND auth_epoch = ${d.authEpoch}
      RETURNING auth_refusals AS refusals
    `,
  );
  const refusals = rows[0]?.refusals;
  // Resumed meanwhile: what is left of this batch still carries the old credential, so it goes back
  // and is claimed again with the new one.
  if (refusals === undefined) return { refusals: 0, paused: true };
  const paused = refusals >= AUTH_REFUSALS_TO_PAUSE;
  if (paused)
    emitSubscriptionPaused({
      tenantId: d.tenantId,
      subscriptionId: d.subscriptionId,
      refusals,
      until,
      base,
    });
  return { refusals, paused };
}

async function clearRefusals(
  base: PrismaClient,
  d: ClaimedDelivery,
): Promise<void> {
  await runScopedOn(
    base,
    sysCtx(d.tenantId),
    (db) =>
      db.$executeRaw`
      UPDATE webhook_subscriptions SET auth_refusals = 0, paused_until = NULL
      WHERE id = ${d.subscriptionId} AND auth_epoch = ${d.authEpoch}
    `,
  );
}

// One subscription's claimed deliveries, in waves no larger than the refusals still allowed, so a
// refused credential never sends more than AUTH_REFUSALS_TO_PAUSE requests however long its backlog
// is, and one at a time once a pause has ended.
async function deliverSubscription(
  base: PrismaClient,
  deliveries: ClaimedDelivery[],
  opts: OutboundWorkerOptions,
  slot: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<DeliveryOutcome[]> {
  const now = opts.now ?? (() => Date.now());
  const outcomes: DeliveryOutcome[] = [];
  let refusals = deliveries[0]?.authRefusals ?? 0;
  // True once the rest of these go back to the queue instead of out.
  let hold = false;
  let at = 0;
  const startedAt = performance.now();
  while (at < deliveries.length) {
    if (hold || performance.now() - startedAt > BATCH_BUDGET_MS) {
      for (const d of deliveries.slice(at))
        outcomes.push(await putBack(base, d));
      break;
    }
    const size = Math.max(1, AUTH_REFUSALS_TO_PAUSE - refusals);
    const wave = deliveries.slice(at, at + size);
    at += wave.length;
    const results = await Promise.all(
      wave.map((d) => slot(() => deliverClaimed(base, d, opts))),
    );
    // Nobody answered: the rest waits for the next tick, so a receiver that hangs holds this one for a
    // single timeout and not for its whole backlog.
    if (results.every((r) => r.status === null)) hold = true;
    for (const [i, r] of results.entries()) {
      const d = wave[i] as ClaimedDelivery;
      outcomes.push(r.outcome);
      if (r.status === null) continue;
      if (isAuthRefusal(r.status)) {
        const counted = await countRefusal(base, d, now);
        refusals = counted.refusals;
        hold ||= counted.paused;
      } else if (refusals > 0) {
        await clearRefusals(base, d);
        refusals = 0;
        hold = false;
      }
    }
  }
  return outcomes;
}

// At most `limit` of the functions handed to it run at once.
function slots(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (free > 0) free--;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

export async function processOutboundBatch(
  opts: OutboundWorkerOptions = {},
): Promise<OutboundBatchSummary> {
  const base = opts.base ?? basePrisma;
  const now = opts.now ?? (() => Date.now());
  const reaped = await reapStaleSending(
    base,
    opts.staleMs ?? STALE_SENDING_MS,
    now,
    opts.tenantId,
  );
  const claimed = await claimDueDeliveries(
    base,
    opts.claimLimit ?? CLAIM_LIMIT,
    now,
    opts.tenantId,
  );
  const bySubscription = Map.groupBy(claimed, (d) => d.subscriptionId);
  const slot = slots(DELIVERY_CONCURRENCY);
  const outcomes = (
    await Promise.all(
      [...bySubscription.values()].map((ds) =>
        deliverSubscription(base, ds, opts, slot),
      ),
    )
  ).flat();
  return {
    reaped,
    claimed: claimed.length,
    delivered: outcomes.filter((o) => o === "delivered").length,
    retried: outcomes.filter((o) => o === "retried").length,
    dead: outcomes.filter((o) => o === "dead").length,
  };
}

// ── worker lifecycle ──

const WORKER_KEY = Symbol.for("agents.outboundWebhookWorker");

interface WorkerState {
  timer?: ReturnType<typeof setInterval>;
  running: boolean;
}

// The state lives on globalThis (not a module `let`) so `bun --hot` re-evaluating this
// module does not orphan the old interval and spawn a phantom second worker.
function workerState(): WorkerState {
  const g = globalThis as unknown as Record<symbol, WorkerState | undefined>;
  if (!g[WORKER_KEY]) g[WORKER_KEY] = { running: false };
  return g[WORKER_KEY] as WorkerState;
}

const outboundTickFailures = tickFailures();

async function tick(base: PrismaClient, state: WorkerState): Promise<void> {
  if (state.running) return; // single-replica reentrancy guard
  state.running = true;
  try {
    const summary = await processOutboundBatch({ base });
    if (summary.claimed > 0 || summary.reaped > 0) {
      logger.info(
        "Outbound webhook tick: reaped=%d claimed=%d delivered=%d retried=%d dead=%d",
        summary.reaped,
        summary.claimed,
        summary.delivered,
        summary.retried,
        summary.dead,
      );
    }
    outboundTickFailures.succeeded();
  } catch (err) {
    outboundTickFailures.failed(
      err,
      {},
      "Outbound webhook tick failed: %s",
      errMsg(err),
    );
  } finally {
    state.running = false;
  }
}

// The outbound webhook deliveries run as `webhooks:delivery`: the label is entered where the timer is created, so every pass
// inherits it, and a statement that times out in one names this work (docs/logs.md, "Database").
export function startOutboundWorker(opts: OutboundWorkerOptions = {}): void {
  runWithWorkLabel("webhooks:delivery", () => {
    const state = workerState();
    if (state.timer) return; // singleton (survives bun --hot via globalThis)
    const base = opts.base ?? basePrisma;
    const intervalMs = config.webhookWorker.intervalMs;
    // NOTE: background pool: nobody is waiting on a delivery to a third party this second.
    state.timer = setInterval(
      () => void runInPoolClass("background", () => tick(base, state)),
      intervalMs,
    );
    // NOTE: unref so the tick timer never keeps the process alive at shutdown.
    state.timer.unref?.();
    logger.info("Outbound webhook worker started (interval %dms)", intervalMs);
  });
}

export function stopOutboundWorker(): void {
  const state = workerState();
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = undefined;
  }
}
