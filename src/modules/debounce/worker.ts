import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config, { debounceTurnSlots } from "@/config";
import { modelPermitReading } from "@/graph/model-limit";
import { asSuperAdminOn } from "@/lib/tenancy";
import { tickFailures } from "@/lib/tick-failure";
import { runWithWorkLabel } from "@/lib/work-label";
import {
  loadedResponder,
  responderSelect,
} from "@/modules/conversations/responder";
import {
  type CapacityOccupancy,
  emitCapacityWait,
} from "@/modules/flowlog/capacity";
import {
  claimDueDebounceJobs,
  findWaitingDebounceJobs,
  type WaitingDebounceJob,
} from "@/modules/scheduler/service";
import {
  jobDeadlineMs,
  runClaimed,
  SCHEDULER_STALE_MS,
} from "@/modules/scheduler/worker";
import { debounceDedupeKey } from "./service";

// Dedicated FAST drain for DEBOUNCE jobs only, so the per-agent window is honored without ticking the
// scheduler's reaper/sweep that fast (the reaper still re-pends a stranded CLAIMED debounce job).
// Single replica (globalThis singleton survives `bun --hot`); FOR UPDATE SKIP LOCKED keeps the claim
// correct if briefly doubled. SLOTS, NOT BATCHES: each tick fills only the free slots without awaiting
// the jobs it started. The lane is sized by DEBOUNCE_TURN_SLOTS (`debounceTurnSlots`), apart from the
// model permits: a slot is held for the whole turn and a permit only for the model call inside it
// A claimed row that waits for a permit is still bounded by its run's deadline, which
// takes it out of the semaphore's queue (runModelCall's `signal`). See docs/debounce.md.

// The rows this process is executing RIGHT NOW, kept out of the claim itself. Without the batch
// barrier a row can become claimable while its own run is still in flight, by two production
// roads: a message arriving during the flush re-arms the SAME row back to PENDING (armDebounce's
// upsert), and a run longer than the reaper's stale window is re-pended by the reaper. Either one
// claimed again would run the same flush twice at once. Per-process, which is what this worker is
// by construction (single replica, globalThis singleton).
const inFlight = new Set<bigint>();

// Who is waiting while the lane is full. A tick that ends full asks which due rows are unclaimed,
// and one waiting past `config.agent.capacityWaitAlertMs` is announced once. The wait counts from the
// later of `run_at` and when the lane filled, so time overdue through a restart or deploy is not
// blamed on capacity. A tick that claims less than it could ends the saturation. Per process.
const lane: {
  fullSince: number | null;
  announced: Set<bigint>;
  asking: boolean;
  // Bumped whenever a saturation ends, so an answer to a question asked during the previous one is
  // recognised as stale.
  generation: number;
  // Every row claimed while a question is open, finished or not: the answer may still list it.
  claimedWhileAsking: Set<bigint>;
} = {
  fullSince: null,
  announced: new Set(),
  asking: false,
  generation: 0,
  claimedWhileAsking: new Set(),
};

// Since when every slot has been running a job, for the instance sampler. Not `lane.fullSince`,
// which only a tick that claims less than it could clears: jobs that finish between ticks free their
// slots without a tick seeing it.
const occupancy: { slots: number; fullSince: number | null } = {
  slots: 0,
  fullSince: null,
};

// How long every slot has been busy, in ms; 0 when one is free.
export function debounceLaneFullMs(now: number = Date.now()): number {
  return occupancy.fullSince === null
    ? 0
    : Math.max(0, now - occupancy.fullSince);
}

// A row announced as waiting for a slot. `waitedMs` is measured when it is announced, so it is at
// least the threshold and not the whole wait.
export interface LaneWait {
  jobId: bigint;
  tenantId: bigint;
  dedupeKey: string;
  waitedMs: number;
  thresholdMs: number;
  // The lane and the semaphore when it is announced, and which of them binds.
  occupancy: CapacityOccupancy;
}

// `claim`/`run` are injectable so the drain can be tested without a DB or Chatwoot, and so are the
// clock, the question "who is waiting" and the announcement; production uses the defaults.
export interface DebounceTickDeps {
  claim?: typeof claimDueDebounceJobs;
  run?: typeof runClaimed;
  // The run's deadline; production derives it from the reaper's stale window.
  deadlineMs?: number;
  now?: () => Date;
  waiting?: (
    dueBefore: Date,
    excludeIds: bigint[],
    base: PrismaClient,
  ) => Promise<WaitingDebounceJob[]>;
  announce?: (wait: LaneWait, base: PrismaClient) => void | Promise<void>;
}

// The production announcement: the `capacity` line on the conversation the row flushes, so it lands
// on the delayed customer's own tenant and conversation, not on whoever holds the slot.
async function announceLaneWait(
  wait: LaneWait,
  base: PrismaClient,
): Promise<void> {
  const prefix = debounceDedupeKey("");
  const threadId = wait.dedupeKey.startsWith(prefix)
    ? wait.dedupeKey.slice(prefix.length)
    : null;
  const conversation = threadId
    ? await asSuperAdminOn(base, (db) =>
        db.conversation.findFirst({
          where: { tenantId: wait.tenantId, threadId },
          select: {
            id: true,
            inboxId: true,
            ...responderSelect({}),
          },
        }),
      )
    : null;
  emitCapacityWait(
    {
      tenantId: wait.tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: conversation?.id ?? null,
      inboxId: conversation?.inboxId ?? null,
      agentId: loadedResponder(conversation).agentId,
      threadId,
      base,
    },
    "debounce_lane",
    wait,
    { jobId: String(wait.jobId) },
  );
}

// The lane is full when this is read. Its slots bind unless the model has no free permit, in which
// case more slots would only queue on the semaphore.
function laneOccupancy(slots: number): CapacityOccupancy {
  const model = modelPermitReading();
  return {
    limit:
      model.inFlight >= model.permits
        ? "AGENT_MODEL_CONCURRENCY"
        : "DEBOUNCE_TURN_SLOTS",
    laneInFlight: inFlight.size,
    laneSlots: slots,
    modelInFlight: model.inFlight,
    modelPermits: model.permits,
    modelWaiting: model.waiting,
  };
}

async function announceWaiting(
  base: PrismaClient,
  now: number,
  slots: number,
  deps: DebounceTickDeps,
): Promise<void> {
  const fullSince = lane.fullSince;
  const thresholdMs = config.agent.capacityWaitAlertMs;
  if (fullSince === null || now - fullSince < thresholdMs) return;
  const waiting = deps.waiting ?? findWaitingDebounceJobs;
  const announce = deps.announce ?? announceLaneWait;
  const generation = lane.generation;
  lane.claimedWhileAsking.clear();
  const rows = await waiting(
    new Date(now - thresholdMs),
    [...inFlight, ...lane.announced],
    base,
  );
  // NOTE: the answer describes the lane as it was when the question was asked, and ticks kept
  // running meanwhile. A saturation that ended since makes the whole answer stale, and a row a tick
  // claimed since is no longer waiting, whether it is still running or already done: announcing it
  // would warn about work that was served, and marking it announced would swallow its next real wait.
  // The rows in flight when the question was asked are excluded from the query itself.
  if (lane.generation !== generation) return;
  const announcements: Array<void | Promise<void>> = [];
  const occupancy = laneOccupancy(slots);
  for (const row of rows) {
    const waitedMs = now - Math.max(row.runAt.getTime(), fullSince);
    if (
      waitedMs < thresholdMs ||
      lane.announced.has(row.id) ||
      lane.claimedWhileAsking.has(row.id)
    )
      continue;
    lane.announced.add(row.id);
    announcements.push(
      (async () =>
        announce(
          {
            jobId: row.id,
            tenantId: row.tenantId,
            dedupeKey: row.dedupeKey,
            waitedMs,
            thresholdMs,
            occupancy,
          },
          base,
        ))(),
    );
  }
  for (const result of await Promise.allSettled(announcements)) {
    if (result.status === "rejected")
      logger.warn(
        { err: result.reason },
        "debounce lane: announcing a capacity wait failed",
      );
  }
}

// Claims up to the free slots and starts the jobs, and returns as soon as they are STARTED.
// `settled` resolves when every job this tick started has finished; the worker never waits on it,
// tests do.
// The claim runs as `debounce` (each job it starts as `job:<KIND>`), so a statement that times out
// here names the lane (docs/logs.md, "Database").
export function runDebounceTick(
  base: PrismaClient,
  slots: number,
  deps: DebounceTickDeps = {},
): Promise<{
  claimed: number;
  settled: Promise<void>;
  reported: Promise<void>;
}> {
  return runWithWorkLabel("debounce", () =>
    runDebounceTickUnlabeled(base, slots, deps),
  );
}

async function runDebounceTickUnlabeled(
  base: PrismaClient,
  slots: number,
  deps: DebounceTickDeps,
): Promise<{
  claimed: number;
  settled: Promise<void>;
  reported: Promise<void>;
}> {
  const claim = deps.claim ?? claimDueDebounceJobs;
  const run = deps.run ?? runClaimed;
  const now = deps.now?.() ?? new Date();
  const free = slots - inFlight.size;
  // NOTE: not a claim of zero. claimWhere clamps its limit to at least 1, so asking with a full
  // lane would take one job past the slots on every tick.
  if (free <= 0) {
    return {
      claimed: 0,
      settled: Promise.resolve(),
      reported: noteFullLane(base, now, slots, deps),
    };
  }
  const jobs = await claim(free, base, now, undefined, [...inFlight]);
  for (const job of jobs) {
    inFlight.add(job.id);
    lane.announced.delete(job.id);
    if (lane.asking) lane.claimedWhileAsking.add(job.id);
  }
  occupancy.slots = slots;
  // Read the clock again: a slow claim ran with slots free, and that time is not saturation.
  if (inFlight.size >= slots) {
    occupancy.fullSince ??= (deps.now?.() ?? new Date()).getTime();
  }
  // allSettled: runClaimed never re-throws (it fails the job internally), but a stray throw must not
  // strand a slot. The async wrapper turns a synchronous throw into a rejection, so `finally` runs.
  const settled = Promise.allSettled(
    jobs.map((job) =>
      (async () =>
        run(job, base, {
          deadlineMs: deps.deadlineMs ?? jobDeadlineMs(SCHEDULER_STALE_MS),
        }))().finally(() => {
        inFlight.delete(job.id);
        if (inFlight.size < occupancy.slots) occupancy.fullSince = null;
      }),
    ),
  ).then(() => {});
  // Fewer than the free slots means everything due fitted, so nothing waits and the saturation
  // (if there was one) is over. Exactly as many leaves the lane full, with maybe more behind it.
  let reported = Promise.resolve();
  if (jobs.length < free) {
    if (lane.fullSince !== null) lane.generation++;
    lane.fullSince = null;
    lane.announced.clear();
  } else {
    reported = noteFullLane(base, now, slots, deps);
  }
  return { claimed: jobs.length, settled, reported };
}

// The lane is full at `now`: start its clock if it just filled, and announce whoever has waited too
// long. OFF the drain's path: the tick returns without waiting for it, so a slow question never
// delays the jobs just claimed nor the next claim, which is when a saturated lane can least afford
// it. `reported` is how a test waits for it. One question at a time: a tick that finds the previous
// one still running skips its own, and the next tick asks again. Never rejects.
function noteFullLane(
  base: PrismaClient,
  now: Date,
  slots: number,
  deps: DebounceTickDeps,
): Promise<void> {
  lane.fullSince ??= now.getTime();
  if (lane.asking) return Promise.resolve();
  lane.asking = true;
  return announceWaiting(base, now.getTime(), slots, deps)
    .catch((err) => {
      logger.warn({ err }, "debounce lane: asking who is waiting failed");
    })
    .finally(() => {
      lane.asking = false;
    });
}

interface Holder {
  timer?: ReturnType<typeof setInterval>;
  running: boolean;
}

const KEY = Symbol.for("fazerai.debounce.worker");

function holder(): Holder {
  const g = globalThis as unknown as Record<symbol, Holder>;
  g[KEY] ??= { running: false };
  return g[KEY];
}

export interface StartOptions {
  base?: PrismaClient;
  intervalMs?: number;
  slots?: number;
  deps?: DebounceTickDeps;
}

// The timers are created under `debounce` (each pass's own label is entered again in its tick, which a
// wake from another context also reaches; docs/logs.md, "Database").
export function startDebounceWorker(opts: StartOptions = {}): () => void {
  return runWithWorkLabel("debounce", () => {
    const h = holder();
    if (h.timer) return stopDebounceWorker;
    const base = opts.base ?? basePrisma;
    const intervalMs = opts.intervalMs ?? config.debounceWorker.intervalMs;
    const slots = opts.slots ?? debounceTurnSlots();
    const failures = tickFailures();
    h.timer = setInterval(() => {
      // NOTE: `running` covers the CLAIM only, so two claims never overlap. The tick resolves once its
      // jobs have started, and the next tick fills whatever slots have freed by then.
      if (h.running) return;
      h.running = true;
      void runDebounceTick(base, slots, opts.deps)
        .then(
          () => failures.succeeded(),
          (e) => failures.failed(e, { err: e }, "debounce tick failed"),
        )
        .finally(() => {
          h.running = false;
        });
    }, intervalMs);
    logger.info(
      "debounce worker started (interval=%dms, slots=%d, model permits=%d)",
      intervalMs,
      slots,
      config.agent.modelConcurrency,
    );
    return stopDebounceWorker;
  });
}

export function stopDebounceWorker(): void {
  const h = holder();
  if (h.timer) {
    clearInterval(h.timer);
    h.timer = undefined;
  }
}
