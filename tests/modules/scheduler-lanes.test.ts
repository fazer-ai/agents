import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { defaultBatchSize } from "@/modules/memory/worker";
import {
  heldSlots,
  JOB_DEATH_LEVEL,
  JOB_DELETE_ON_DONE,
  JOB_LANE,
  JOB_SPENDS_PROVIDER,
  JOB_TRAFFIC_PROPORTIONAL,
  observeClaimLimit,
  type SchedulerLane,
  sharedProviderConcurrency,
} from "@/modules/scheduler/lanes";
import {
  claimDueCompactionJobs,
  claimDueDebounceJobs,
  claimDueHeldJobs,
  claimDueJobs,
  claimDueObserveJobs,
  claimDueTrafficJobs,
  enqueueJob,
  type SchedulerJobKind,
} from "@/modules/scheduler/service";
import {
  getJobHandler,
  registerJobHandler,
  runSchedulerTick,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { POLL_DEADLINE_MS, until } from "@/tests/utils/poll";

// The two halves of the rule in src/modules/scheduler/lanes.ts. The PARTITION, against the database
// rather than the map: a test that read `JOB_LANE` and counted would pass on a right map and a wrong
// filter, so every kind is enqueued and every lane claims for real. The DRAIN, because "the shared
// lane is concurrent" is about ordering: the handlers below deadlock a serial drain on purpose (the
// first job cannot finish until the second starts). Both fence on this file's tenant: the claim is
// cross-tenant by design, and another suite's rows filling the batch would time the deadlock out.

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
const past = () => new Date(Date.now() - 60_000);

// Written out ON PURPOSE instead of derived from JOB_LANE. Deriving would make this test a mirror:
// move a kind to the wrong lane in the source and the expectation moves with it, so the run stays
// green while APPOINTMENT_REMINDER quietly drains on the debounce tick. Stated here, the source and
// the expectation have to be changed by two separate deliberate edits.
const EXPECTED_LANE: Record<SchedulerJobKind, SchedulerLane> = {
  FOLLOWUP: "shared",
  SNOOZED_FOLLOWUP: "shared",
  RESUME_AT_OPENING: "shared",
  FOLLOWUP_SWEEP: "shared",
  WEBHOOK_RETRY: "shared",
  RAG_INGEST: "shared",
  HEARTBEAT: "shared",
  FLOWLOG_SWEEP: "shared",
  APPOINTMENT_REMINDER: "shared",
  REDIRECT_FOLLOWUP: "shared",
  DEBOUNCE: "debounce",
  MEMORY_COMPACT: "compaction",
  OTHER_INBOX_SUMMARY: "compaction",
  // Shared: the turn drains its own thread before invoking, so the tick cadence does not decide
  // correctness, and the debounce lane can be switched off entirely, which would have
  // stranded every queued message on an install that does not use debounce.
  INGEST_MESSAGE: "shared",
  INGEST_FALLBACK: "shared",
  // Shared: a sweep with a cadence of minutes and one indexed query per tenant.
  DELIVERY_SWEEP: "shared",
  RECONCILE_SWEEP: "shared",
  // Shared: the message it answers has already waited out the sweep's staleness window, so a tick's
  // wait is not what the customer feels, and the cap it needs is the shared lane's provider
  // concurrency rather than a budget independent of the turns live customers are queueing for.
  DELIVERY_RECOVERY: "shared",
  TAKEOVER_RECOVERY: "shared",
  // Shared, for the same pair of answers as the takeover recovery: the reply has already been
  // missing from the thread for the sweep's staleness window, and it spends no turn's model, only the
  // reply's media read once.
  HUMAN_REPLY_RECOVERY: "shared",
  SPEND_CEILING_POLL: "shared",
  OCCURRENCE_ROUND: "shared",
  OCCURRENCE_SWEEP: "shared",
  DASHBOARD_LOG_FACTS_BACKFILL: "shared",
  LEDGER_SUMS: "shared",
  HELD_CONVERSATIONS: "shared",
  HANDOVER_REQUEST: "shared",
  // A lane of its own, drained by the scheduler's fast tick: on the traffic share it would wait
  // behind every ingestion row armed before it, five rows a tick for the whole install.
  OBSERVE: "observe",
  MEDIA_TEXT_FALLBACK: "shared",
  KNOWLEDGE_SOURCE_SYNC: "shared",
  INBOUND_SWEEP: "shared",
  INBOUND_REDISPATCH: "shared",
  NOTHING_TO_ANSWER: "shared",
  SUGGESTION_REVIEW: "shared",
  CLIENT_ANON_SWEEP: "shared",
  DOCUMENT_APPROVAL_EXPIRY: "shared",
  DOCUMENT_APPROVAL_OUTCOME: "shared",
};

// Same discipline as EXPECTED_LANE, and for a sharper reason: the bound test below can only
// exercise one costly kind end to end, so membership for the other three is asserted here or not at
// all. RAG_INGEST's provider has NO other limiter (`embedTexts` never touches the model semaphore),
// so a silent demotion means twenty embedding batches at once on a bulk import.
const EXPECTED_SPENDS_PROVIDER: Record<SchedulerJobKind, boolean> = {
  FOLLOWUP: true,
  SNOOZED_FOLLOWUP: true,
  RESUME_AT_OPENING: true,
  APPOINTMENT_REMINDER: true,
  REDIRECT_FOLLOWUP: true,
  RAG_INGEST: true,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  DEBOUNCE: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  INGEST_MESSAGE: false,
  INGEST_FALLBACK: false,
  // Reads and writes rows, emits log lines, invokes nothing: the sweep reports a stranded delivery
  // and arms the recovery, rather than answering it itself.
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  // It runs the delivery path, which runs a real turn: a model call plus whatever tools it decides
  // to use. This is the reason the recovery is a kind of its own instead of work the sweep does.
  DELIVERY_RECOVERY: true,
  // The other half of why the two recoveries are two kinds: this one re-runs the
  // takeover and never reaches a model. Flipped to `true` it would hold a permit in the semaphore a
  // customer's turn queues on, to make two HTTP calls.
  TAKEOVER_RECOVERY: false,
  // It reads one page of messages, reads the reply's voice note or file with the inbox's reader
  // (speech-to-text, vision), and arms an ingest job.
  HUMAN_REPLY_RECOVERY: true,
  SPEND_CEILING_POLL: false,
  OCCURRENCE_ROUND: true,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  HELD_CONVERSATIONS: true,
  HANDOVER_REQUEST: false,
  OBSERVE: true,
  MEDIA_TEXT_FALLBACK: false,
  KNOWLEDGE_SOURCE_SYNC: false,
  INBOUND_SWEEP: false,
  // It can run the agent's nudge turn.
  INBOUND_REDISPATCH: true,
  // Chatwoot reads and one status write: no model.
  NOTHING_TO_ANSWER: false,
  SUGGESTION_REVIEW: true,
  CLIENT_ANON_SWEEP: false,
  DOCUMENT_APPROVAL_EXPIRY: false,
  DOCUMENT_APPROVAL_OUTCOME: true,
};

// Same discipline again, for these two maps. A behaviour test exercises only INGEST_MESSAGE end to
// end, so what stops another kind from being flipped is this list and nothing else, and the two
// failures are quiet ones: a kind marked traffic-proportional silently leaves the fixed-rate batch
// and is drained at a quarter of the rate; a kind marked delete-on-done stops leaving a completed
// row behind, and the rows nothing sweeps are simply gone.
const EXPECTED_TRAFFIC_PROPORTIONAL: Record<SchedulerJobKind, boolean> = {
  INGEST_MESSAGE: true,
  INGEST_FALLBACK: true,
  FOLLOWUP: false,
  SNOOZED_FOLLOWUP: false,
  // A whole night becomes due within minutes of one opening.
  RESUME_AT_OPENING: true,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  DEBOUNCE: false,
  RAG_INGEST: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  APPOINTMENT_REMINDER: false,
  REDIRECT_FOLLOWUP: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  // One row per stranded DELIVERY, and one sweep pass can declare a whole batch lost at once — the
  // deploy that stranded them stranded every delivery in flight. Armed for `now`, they are the
  // oldest rows too, which is the shape that fills the batch and starves a fixed-rate kind.
  DELIVERY_RECOVERY: true,
  // Same pass, same deploy, same traffic: one row per delivery that was carrying a colleague's reply
  // when the process died.
  TAKEOVER_RECOVERY: true,
  // Armed by the same pass on the same rows as the takeover recovery, so the count follows the same
  // traffic.
  HUMAN_REPLY_RECOVERY: true,
  SPEND_CEILING_POLL: false,
  OCCURRENCE_ROUND: false,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  HELD_CONVERSATIONS: false,
  HANDOVER_REQUEST: false,
  // One row per observed CONVERSATION, the same shape as DEBOUNCE's and the same answer: with a lane
  // of its own, no claim that holds a fixed-rate kind ever holds it.
  OBSERVE: false,
  MEDIA_TEXT_FALLBACK: true,
  KNOWLEDGE_SOURCE_SYNC: false,
  INBOUND_SWEEP: false,
  // One per stranded delivery.
  INBOUND_REDISPATCH: true,
  // One per conversation that received a blank message.
  NOTHING_TO_ANSWER: true,
  SUGGESTION_REVIEW: true,
  CLIENT_ANON_SWEEP: false,
  DOCUMENT_APPROVAL_EXPIRY: true,
  // One per decided or expired request, and an expiry arms a whole backlog at once.
  DOCUMENT_APPROVAL_OUTCOME: true,
};

const EXPECTED_DELETE_ON_DONE: Record<SchedulerJobKind, boolean> = {
  INGEST_MESSAGE: true,
  INGEST_FALLBACK: true,
  FOLLOWUP: false,
  SNOOZED_FOLLOWUP: false,
  RESUME_AT_OPENING: false,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  DEBOUNCE: false,
  RAG_INGEST: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  APPOINTMENT_REMINDER: false,
  REDIRECT_FOLLOWUP: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  // The key names ONE ledger row — it has to, or a second stranded delivery would overwrite the
  // first — so nothing reuses the row and the count grows with every delivery ever stranded. The
  // record that the work happened is the ledger row, which is terminal either way.
  DELIVERY_RECOVERY: true,
  // Same key, same shape, same answer.
  TAKEOVER_RECOVERY: true,
  // Same key, same shape, same answer.
  HUMAN_REPLY_RECOVERY: true,
  SPEND_CEILING_POLL: false,
  OCCURRENCE_ROUND: false,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  HELD_CONVERSATIONS: false,
  HANDOVER_REQUEST: false,
  OBSERVE: false,
  MEDIA_TEXT_FALLBACK: false,
  KNOWLEDGE_SOURCE_SYNC: false,
  INBOUND_SWEEP: false,
  // Armed `once`: the kept row is what stops the same attempt being armed again.
  INBOUND_REDISPATCH: false,
  // One row per conversation that ever got a blank message, and a finished judgement is never read
  // again.
  NOTHING_TO_ANSWER: true,
  SUGGESTION_REVIEW: false,
  CLIENT_ANON_SWEEP: false,
  DOCUMENT_APPROVAL_EXPIRY: true,
  DOCUMENT_APPROVAL_OUTCOME: true,
};

// Written out ON PURPOSE, like the tables above: derived, it would mirror whatever the source says.
const EXPECTED_DEATH_LEVEL: Record<
  SchedulerJobKind,
  "info" | "warn" | "error"
> = {
  FOLLOWUP: "error",
  SNOOZED_FOLLOWUP: "error",
  RESUME_AT_OPENING: "error",
  FOLLOWUP_SWEEP: "error",
  WEBHOOK_RETRY: "error",
  DEBOUNCE: "error",
  RAG_INGEST: "error",
  HEARTBEAT: "error",
  FLOWLOG_SWEEP: "error",
  APPOINTMENT_REMINDER: "error",
  REDIRECT_FOLLOWUP: "error",
  MEMORY_COMPACT: "error",
  OTHER_INBOX_SUMMARY: "warn",
  INGEST_MESSAGE: "error",
  INGEST_FALLBACK: "error",
  DELIVERY_SWEEP: "error",
  RECONCILE_SWEEP: "error",
  // The only kind whose death is not an `error` for the customer's sake, which is why writing it out
  // matters: the delivery's own line (`announceDeadRecovery`) is the `error` that says the message went
  // unanswered, and what died here is the automatic second attempt.
  DELIVERY_RECOVERY: "warn",
  TAKEOVER_RECOVERY: "warn",
  // `warn`, by the same rule read the other way round: the receiver already reported this loss at
  // `error`, on the conversation, before the row ever reached the sweep. What dies here
  // is the second attempt at the append, and an `error` would wake the same person about the same
  // reply twice.
  HUMAN_REPLY_RECOVERY: "warn",
  SPEND_CEILING_POLL: "error",
  OCCURRENCE_ROUND: "warn",
  OCCURRENCE_SWEEP: "warn",
  DASHBOARD_LOG_FACTS_BACKFILL: "warn",
  LEDGER_SUMS: "warn",
  HELD_CONVERSATIONS: "error",
  HANDOVER_REQUEST: "error",
  OBSERVE: "warn",
  MEDIA_TEXT_FALLBACK: "error",
  KNOWLEDGE_SOURCE_SYNC: "warn",
  // A sweep's death is every later strand going unretried.
  INBOUND_SWEEP: "error",
  // Nothing announced this loss before the job died: the sender holds a 2xx and the row says nothing.
  INBOUND_REDISPATCH: "error",
  // The conversation stays pending with nobody on it, as before the job existed: this line is the
  // alert.
  NOTHING_TO_ANSWER: "warn",
  SUGGESTION_REVIEW: "warn",
  CLIENT_ANON_SWEEP: "error",
  DOCUMENT_APPROVAL_EXPIRY: "warn",
  DOCUMENT_APPROVAL_OUTCOME: "error",
};

const ALL_KINDS = Object.keys(EXPECTED_LANE) as SchedulerJobKind[];

describe.skipIf(!dbUp)("scheduler lanes", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "LANES", slug: `lanes-${process.pid}` },
    });
    tenantId = t.id;
  });

  afterAll(async () => {
    if (tenantId) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM scheduler_jobs WHERE tenant_id = ${tenantId}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("every kind is claimed by exactly one lane, and by the one the table names", async () => {
    const ids = new Map<bigint, SchedulerJobKind>();
    for (const kind of ALL_KINDS) {
      const id = await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind,
        dedupeKey: `lane-${kind}`,
        runAt: past(),
        base: appDb,
      });
      ids.set(id, kind);
    }

    const claimedBy = new Map<SchedulerJobKind, SchedulerLane[]>();
    const record = (lane: SchedulerLane, jobs: { id: bigint }[]) => {
      for (const j of jobs) {
        const kind = ids.get(j.id);
        if (!kind) continue;
        claimedBy.set(kind, [...(claimedBy.get(kind) ?? []), lane]);
      }
    };
    // The shared lane is claimed in TWO halves — the fixed-rate kinds and the traffic-proportional
    // ones — so that a kind whose row count follows inbound traffic cannot fill the batch and starve
    // the rest (../../src/modules/scheduler/lanes.ts, JOB_TRAFFIC_PROPORTIONAL). Both are recorded
    // as "shared", because they are one lane: what the assertion below still means is that no kind
    // is claimed by two lanes or by none, and a kind dropped from BOTH halves fails it.
    record("shared", await claimDueJobs(50, appDb, new Date(), tenantId));
    record(
      "shared",
      await claimDueTrafficJobs(50, appDb, new Date(), tenantId),
    );
    // The pass over held conversations is in the shared lane too, claimed by a drain of its own.
    record(
      "shared",
      await claimDueHeldJobs(50, 50, appDb, new Date(), tenantId),
    );
    record(
      "debounce",
      await claimDueDebounceJobs(50, appDb, new Date(), tenantId),
    );
    record(
      "compaction",
      await claimDueCompactionJobs(50, appDb, new Date(), tenantId),
    );
    record(
      "observe",
      await claimDueObserveJobs(50, appDb, new Date(), tenantId),
    );

    // Exactly one, both directions: a kind in no lane never runs, and a kind in two is claimed twice.
    // The old shared filter was a NOT IN, so a kind that got its own lane and was not excluded there
    // landed in both, and one that was excluded without getting a lane landed in neither.
    for (const kind of ALL_KINDS) {
      expect(claimedBy.get(kind) ?? []).toEqual([EXPECTED_LANE[kind]]);
    }
    // And the source table agrees with it, which is what makes a kind added to the enum fail here
    // rather than silently inherit whatever lane its neighbour has.
    expect(JOB_LANE).toEqual(EXPECTED_LANE);
  });

  test("the shared lane drains its batch concurrently", async () => {
    // Two jobs that can only both finish if they run at the same time. Each ANNOUNCES its own start
    // and then waits for the other's, so the deadlock does not depend on which one the claim returns
    // first — `UPDATE … RETURNING` does not guarantee the subquery's order, and a one-sided
    // rendezvous would let a serial drain pass whenever the resolver happened to run first.
    let startedA: (() => void) | undefined;
    let startedB: (() => void) | undefined;
    const aStarted = new Promise<void>((r) => {
      startedA = r;
    });
    const bStarted = new Promise<void>((r) => {
      startedB = r;
    });
    let ranA = false;
    let ranB = false;

    registerJobHandler("HEARTBEAT", async () => {
      ranA = true;
      startedA?.();
      await bStarted;
      return { outcome: "done" };
    });
    registerJobHandler("FLOWLOG_SWEEP", async () => {
      ranB = true;
      startedB?.();
      await aStarted;
      return { outcome: "done" };
    });

    await enqueueJob({
      rearm: "same-work",
      tenantId,
      kind: "HEARTBEAT",
      dedupeKey: "drain-first",
      runAt: new Date(Date.now() - 120_000),
      base: appDb,
    });
    await enqueueJob({
      rearm: "same-work",
      tenantId,
      kind: "FLOWLOG_SWEEP",
      dedupeKey: "drain-second",
      runAt: new Date(Date.now() - 60_000),
      base: appDb,
    });

    // A serial drain hangs here rather than failing an assertion, so the deadline is the assertion.
    // Fenced to this tenant: without it the batch fills with another concurrent suite's rows, and
    // the pair below never gets claimed together — the deadlock then reads as a real serial drain.
    const tick = runSchedulerTick(appDb, {
      staleMs: 300_000,
      batchSize: 20,
      tenantId,
    });
    // The two handlers wait for each other, so a passing run finishes as soon as both have started;
    // the poll deadline is only ever paid by a serial drain, which then fails the assertion.
    let finished = false;
    void tick.then(() => {
      finished = true;
    });
    await until("the tick to finish both runs", () => finished).catch(() => {});
    expect(finished).toBe(true);
    expect(ranA && ranB).toBe(true);
  }, 30_000);

  // NOTE: the tick claims OBSERVE on its own, up to a limit sized to the provider bound; from the
  // traffic share it would wait FIFO behind every ingestion row, five rows a tick for the install.
  // Asserted through the tick rather than the claim function, because the call site is the half a
  // mutation can delete without a claim-level test noticing (see the case above).
  test("the shared tick claims OBSERVE beyond the traffic share, and only up to its own limit", async () => {
    const BOUND = 2;
    const ingestRows = 10;
    const observeRows = 10;
    // Older than the observations, which is the production shape: ingestion is armed for `now` and
    // a burst for `now` plus its window, so a claim ordered by run_at reaches ingestion first.
    for (let i = 0; i < ingestRows; i++) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "INGEST_MESSAGE",
        dedupeKey: `observe-lane-ingest-${i}`,
        runAt: new Date(Date.now() - 120_000),
        base: appDb,
      });
    }
    for (let i = 0; i < observeRows; i++) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "OBSERVE",
        dedupeKey: `observe-lane-observe-${i}`,
        runAt: past(),
        base: appDb,
      });
    }
    const ran = { INGEST_MESSAGE: 0, OBSERVE: 0 };
    const previous = {
      INGEST_MESSAGE: getJobHandler("INGEST_MESSAGE"),
      INGEST_FALLBACK: getJobHandler("INGEST_FALLBACK"),
      OBSERVE: getJobHandler("OBSERVE"),
    };
    for (const kind of ["INGEST_MESSAGE", "OBSERVE"] as const) {
      registerJobHandler(kind, async () => {
        ran[kind] += 1;
        return { outcome: "done" };
      });
    }
    try {
      await runSchedulerTick(appDb, {
        staleMs: 300_000,
        batchSize: 20,
        tenantId,
        providerConcurrency: BOUND,
      });
    } finally {
      for (const [kind, handler] of Object.entries(previous)) {
        if (handler) registerJobHandler(kind, handler);
      }
    }

    // The traffic share is still a quarter of the batch, and ingestion still has all of it.
    expect(ran.INGEST_MESSAGE).toBe(5);
    // Four rounds of the provider bound, and not the ten that are due.
    expect(ran.OBSERVE).toBe(observeClaimLimit(BOUND));
    expect(observeClaimLimit(BOUND)).toBe(8);
    // What the tick left is still PENDING for the next one, not lost.
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId, kind: "OBSERVE", status: "PENDING" },
      }),
    ).toBe(observeRows - 8);
    await suDb.schedulerJob.deleteMany({
      where: { tenantId, kind: { in: ["INGEST_MESSAGE", "OBSERVE"] } },
    });
  });

  // NOTE: the four rounds are the whole TICK's: the fixed batch goes through the same
  // provider bound, so an observe claim that ignored it would overrun the interval whenever
  // follow-ups were due, and the non-overlap guard would skip the next tick.
  test("the OBSERVE claim gives up the rounds the fixed batch's provider work already took", async () => {
    const BOUND = 2;
    for (let i = 0; i < 3; i++) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "APPOINTMENT_REMINDER",
        dedupeKey: `observe-budget-reminder-${i}`,
        runAt: past(),
        base: appDb,
      });
    }
    for (let i = 0; i < 10; i++) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "OBSERVE",
        dedupeKey: `observe-budget-observe-${i}`,
        runAt: past(),
        base: appDb,
      });
    }
    const ran = { APPOINTMENT_REMINDER: 0, OBSERVE: 0 };
    const previous = {
      APPOINTMENT_REMINDER: getJobHandler("APPOINTMENT_REMINDER"),
      OBSERVE: getJobHandler("OBSERVE"),
    };
    for (const kind of ["APPOINTMENT_REMINDER", "OBSERVE"] as const) {
      registerJobHandler(kind, async () => {
        ran[kind] += 1;
        return { outcome: "done" };
      });
    }
    try {
      await runSchedulerTick(appDb, {
        staleMs: 300_000,
        batchSize: 20,
        tenantId,
        providerConcurrency: BOUND,
      });
    } finally {
      for (const [kind, handler] of Object.entries(previous)) {
        if (handler) registerJobHandler(kind, handler);
      }
    }

    expect(ran.APPOINTMENT_REMINDER).toBe(3);
    // Eight slots in four rounds of two, three of them already the reminders'.
    expect(ran.OBSERVE).toBe(5);
    // And never less than one round, however much provider work the batch holds.
    expect(observeClaimLimit(BOUND, 50)).toBe(BOUND);
    await suDb.schedulerJob.deleteMany({
      where: {
        tenantId,
        kind: { in: ["APPOINTMENT_REMINDER", "OBSERVE"] },
      },
    });
  });

  test("provider-spending kinds are bounded; the cheap ones are not", async () => {
    // The bound a concurrent drain needs: without it, twenty due follow-ups could hold every
    // permit in the process-wide model semaphore while a customer's reply queues behind a nudge.
    // The bound is INJECTED and the workload is a constant: deriving either from
    // AGENT_MODEL_CONCURRENCY would assert whatever the machine is configured to (at 400 the bound
    // is 100, the workload 206 rows, and claimWhere hard-caps a tick at 100).
    const BOUND = 2;
    const N = 5;

    let live = 0;
    let peak = 0;
    let costlyStarted = 0;
    let cheapLive = 0;
    let cheapPeak = 0;
    let cheapStarted = 0;
    const release: Array<() => void> = [];
    const gate = () =>
      new Promise<void>((r) => {
        release.push(r);
      });

    registerJobHandler("APPOINTMENT_REMINDER", async () => {
      costlyStarted += 1;
      live += 1;
      peak = Math.max(peak, live);
      await gate();
      live -= 1;
      return { outcome: "done" };
    });
    registerJobHandler("HEARTBEAT", async () => {
      cheapStarted += 1;
      cheapLive += 1;
      cheapPeak = Math.max(cheapPeak, cheapLive);
      await gate();
      cheapLive -= 1;
      return { outcome: "done" };
    });

    for (let i = 0; i < N; i++) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "APPOINTMENT_REMINDER",
        dedupeKey: `bound-costly-${i}`,
        runAt: past(),
        base: appDb,
      });
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "HEARTBEAT",
        dedupeKey: `bound-cheap-${i}`,
        runAt: past(),
        base: appDb,
      });
    }

    const tick = runSchedulerTick(appDb, {
      staleMs: 300_000,
      batchSize: 100,
      tenantId,
      providerConcurrency: BOUND,
    });

    // RENDEZVOUS, not a sleep. A fixed wait samples the counters before the reap and the claim have
    // returned on a slow or contended database, which is a red that says nothing about concurrency.
    // Waiting for the cheap ones to ALL have started is the signal that the drain is under way, and
    // it does not presuppose the bound: if the bound were broken the costly count would race past it
    // and the peak assertion below is what catches that.
    const deadline = Date.now() + POLL_DEADLINE_MS;
    while (
      (cheapStarted < N || costlyStarted < BOUND) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // One more turn of the loop, so a broken bound has had the chance to start more than BOUND.
    await new Promise((r) => setTimeout(r, 30));
    const costlyAtRest = peak;
    const cheapAtRest = cheapPeak;

    // Then drain until the tick is done, rather than in a fixed number of waves: how many waves
    // there are is ceil(N / BOUND), and teardown must not be what decides whether the test finishes.
    let finished = false;
    void tick.then(() => {
      finished = true;
    });
    const drainDeadline = Date.now() + POLL_DEADLINE_MS;
    while (!finished && Date.now() < drainDeadline) {
      for (const r of release.splice(0)) r();
      await new Promise((r) => setTimeout(r, 10));
    }
    await tick;

    expect(costlyAtRest).toBe(BOUND);
    // The cheap kind is deliberately NOT gated: bounding the whole drain would put a heartbeat back
    // behind a nudge, which is the blocking this change removed.
    expect(cheapAtRest).toBe(N);
    // Which kinds the bound APPLIES to, stated independently of the source. One kind is exercised
    // above; the rest are only ever covered here.
    expect(JOB_SPENDS_PROVIDER).toEqual(EXPECTED_SPENDS_PROVIDER);
    expect(JOB_TRAFFIC_PROPORTIONAL).toEqual(EXPECTED_TRAFFIC_PROPORTIONAL);
    expect(JOB_DELETE_ON_DONE).toEqual(EXPECTED_DELETE_ON_DONE);
    // NOTE: what each kind's DEATH says to the operator. Stated here for the same reason as
    // the three above, and with one more: the answers currently agree, so no behavioural test can
    // tell this table from a default. This is what says the thirteenth kind has to be asked.
    expect(JOB_DEATH_LEVEL).toEqual(EXPECTED_DEATH_LEVEL);
  }, 30_000);

  // The production sizing, which the test above deliberately does not exercise: never the whole
  // budget (a lane nobody waits on must not be able to starve the turn somebody is waiting on),
  // never zero (proactive work that never runs is worse than proactive work that runs slowly).
  test("the production bound never takes the whole model budget, and never none", () => {
    for (const budget of [1, 2, 4, 8, 20, 100, 400]) {
      const bound = sharedProviderConcurrency(budget);
      expect(bound).toBeGreaterThanOrEqual(1);
      if (budget > 1) expect(bound).toBeLessThan(budget);
    }
    expect(sharedProviderConcurrency(20)).toBe(5);
    expect(sharedProviderConcurrency(1)).toBe(1);
    // The held conversations' drain: one tenant never has every slot while there are two.
    expect(heldSlots(20)).toEqual({ slots: 6, perTenant: 5 });
    expect(heldSlots(8)).toEqual({ slots: 3, perTenant: 2 });
    expect(heldSlots(6)).toEqual({ slots: 3, perTenant: 2 });
    expect(heldSlots(5)).toEqual({ slots: 2, perTenant: 1 });
    // Two, though no call is left then: with one, a tenant that hangs holds every other's.
    expect(heldSlots(4)).toEqual({ slots: 2, perTenant: 1 });
    expect(heldSlots(3)).toEqual({ slots: 1, perTenant: 1 });
    // Too small to share or to reserve: one at a time, as the shared lane.
    expect(heldSlots(2)).toEqual({ slots: 1, perTenant: 1 });
    expect(heldSlots(1)).toEqual({ slots: 1, perTenant: 1 });
    // With the shared lane's work and the compaction's, a call is left for a live reply from five on.
    for (let budget = 5; budget <= 60; budget++)
      expect(
        heldSlots(budget).slots +
          sharedProviderConcurrency(budget) +
          defaultBatchSize(budget),
      ).toBeLessThan(budget);
  });

  test("the tick claims only its fenced tenant's jobs", async () => {
    // The fence is test-only isolation, and a mutation removing it survives any single-file run —
    // its whole point is what happens when ANOTHER suite has rows due at the same moment. A second
    // tenant reproduces that without needing a second process.
    const other = await suDb.tenant.create({
      data: { name: "LANES2", slug: `lanes2-${process.pid}` },
    });
    try {
      const foreign = await enqueueJob({
        rearm: "same-work",
        tenantId: other.id,
        kind: "WEBHOOK_RETRY",
        dedupeKey: "foreign",
        runAt: past(),
        base: appDb,
      });
      let touched = false;
      registerJobHandler("WEBHOOK_RETRY", async () => {
        touched = true;
        return { outcome: "done" };
      });
      await runSchedulerTick(appDb, {
        staleMs: 300_000,
        batchSize: 20,
        tenantId,
      });
      expect(touched).toBe(false);
      const row = await suDb.schedulerJob.findUniqueOrThrow({
        where: { id: foreign },
        select: { status: true },
      });
      expect(row.status).toBe("PENDING");
    } finally {
      await suDb.$executeRawUnsafe(
        `DELETE FROM scheduler_jobs WHERE tenant_id = ${other.id}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${other.id}`,
      );
    }
  });

  // The shared tick claims in TWO parts so a traffic-proportional kind cannot fill the batch, and
  // this is the half a mutation caught untested: the split is asserted at the claim functions, and
  // deleting the second claim from the tick itself killed nothing. It is the third time in this
  // change that a function was covered and its call site was not.
  test("the shared tick drains both halves of its lane", async () => {
    const fixed = await enqueueJob({
      rearm: "same-work",
      tenantId,
      kind: "WEBHOOK_RETRY",
      dedupeKey: "dk-tick-fixed",
      runAt: past(),
      base: appDb,
    });
    const traffic = await enqueueJob({
      rearm: "same-work",
      tenantId,
      kind: "INGEST_MESSAGE",
      dedupeKey: "dk-tick-traffic",
      runAt: past(),
      base: appDb,
    });
    const ran: SchedulerJobKind[] = [];
    const previous = {
      WEBHOOK_RETRY: getJobHandler("WEBHOOK_RETRY"),
      INGEST_MESSAGE: getJobHandler("INGEST_MESSAGE"),
      INGEST_FALLBACK: getJobHandler("INGEST_FALLBACK"),
    };
    for (const kind of ["WEBHOOK_RETRY", "INGEST_MESSAGE"] as const) {
      registerJobHandler(kind, async () => {
        ran.push(kind);
        return { outcome: "done" };
      });
    }
    try {
      await runSchedulerTick(appDb, {
        staleMs: 300_000,
        batchSize: 20,
        tenantId,
      });
    } finally {
      for (const [kind, handler] of Object.entries(previous)) {
        if (handler) registerJobHandler(kind, handler);
      }
    }

    expect(ran.sort()).toEqual(["INGEST_MESSAGE", "WEBHOOK_RETRY"]);
    // Both rows are finished: the traffic half is DELETED on completion, the fixed one retired.
    expect(await suDb.schedulerJob.count({ where: { id: traffic } })).toBe(0);
    expect(
      (
        await suDb.schedulerJob.findUniqueOrThrow({
          where: { id: fixed },
          select: { status: true },
        })
      ).status,
    ).toBe("DONE");
  });

  test("a write that cannot reach the database is logged, and the batch still drains", async () => {
    // `allSettled` has to have its results read. runClaimed swallows a HANDLER's error (it
    // fails the job instead), so a rejection here is the database being unreachable under
    // completeJob, with the row left CLAIMED for the reaper; discarded, that is a job silently stuck
    // for minutes with nothing in the log saying why.
    let ran = 0;
    registerJobHandler("WEBHOOK_RETRY", async () => {
      ran += 1;
      return { outcome: "done" };
    });

    for (const key of ["reject-a", "reject-b"]) {
      await enqueueJob({
        rearm: "same-work",
        tenantId,
        kind: "WEBHOOK_RETRY",
        dedupeKey: key,
        runAt: past(),
        base: appDb,
      });
    }

    // Every finishing write goes through schedulerJob.updateMany; the claim and the reap are raw SQL
    // and still work, so the batch is claimed normally and then cannot be closed.
    const broken = appDb.$extends({
      query: {
        schedulerJob: {
          updateMany() {
            throw new Error("connection terminated");
          },
        },
      },
    }) as unknown as PrismaClient;

    const errors: unknown[] = [];
    const realError = logger.error;
    (logger as { error: unknown }).error = (...args: unknown[]) => {
      errors.push(args[0]);
    };
    try {
      const out = await runSchedulerTick(broken, {
        staleMs: 300_000,
        batchSize: 20,
        tenantId,
      });
      // The tick RESOLVES (one unreachable row must not decide the other nineteen) and reports what
      // it claimed, so the count alone can never be the signal that something went wrong.
      expect(out.claimed).toBe(2);
    } finally {
      (logger as { error: unknown }).error = realError;
    }

    expect(ran).toBe(2);
    // One line per job that was left unfinished, naming it.
    expect(errors).toHaveLength(2);
    for (const e of errors) {
      expect((e as { kind?: string }).kind).toBe("WEBHOOK_RETRY");
      expect((e as { jobId?: string }).jobId).toBeTruthy();
    }
  });
});
