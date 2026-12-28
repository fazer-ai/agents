import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { inFlightWork } from "@/lib/shutdown";
import { sharedProviderConcurrency } from "@/modules/scheduler/lanes";
import {
  type ClaimedJob,
  enqueueJob,
  type SchedulerJobKind,
} from "@/modules/scheduler/service";
import {
  getJobHandler,
  type JobHandler,
  registerJobHandler,
  type StartOptions,
  startScheduler,
  stopScheduler,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { POLL_DEADLINE_MS } from "@/tests/utils/poll";

// The drain of the held conversations' pass (src/modules/scheduler/worker.ts, runHeldTick): one job per
// inbox, whose customers wait at most ten minutes, so an inbox that hangs must not hold the others.
// Asserted through the started worker, fenced on this file's two accounts.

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

const HELD = "HELD_CONVERSATIONS";
let one = 0n;
let two = 0n;
let three = 0n;

async function until(holds: () => boolean, ms = POLL_DEADLINE_MS) {
  const end = Date.now() + ms;
  while (!holds() && Date.now() < end) await Bun.sleep(10);
}

const arm = (
  tenantId: bigint,
  key: string,
  kind: SchedulerJobKind = HELD,
  agoMs = 60_000,
) =>
  enqueueJob({
    rearm: "new-work",
    tenantId,
    kind,
    dedupeKey: key,
    runAt: new Date(Date.now() - agoMs),
    base: appDb,
  });

// `stuck*` rows hang until `release`; any other ends at once.
function handlerThatHangs() {
  const started: string[] = [];
  let release!: () => void;
  const freed = new Promise<void>((r) => {
    release = r;
  });
  const handler: JobHandler = async (job: ClaimedJob) => {
    const key = job.dedupeKey ?? "";
    started.push(key);
    if (key.startsWith("stuck")) await freed;
    return { outcome: "done" };
  };
  return { started, handler, release };
}

describe.skipIf(!dbUp)("the drain of the held conversations' pass", () => {
  const before = new Map<SchedulerJobKind, JobHandler | undefined>();
  let h = handlerThatHangs();
  let runsBefore = 0;
  const runs = () =>
    (inFlightWork().byKind[HELD] ?? 0) + (inFlightWork().byKind.FOLLOWUP ?? 0);
  const rows = () =>
    suDb.schedulerJob.findMany({
      where: { tenantId: { in: [one, two, three] } },
      select: { dedupeKey: true, status: true, attempts: true },
    });
  const start = (budget = 20, opts: StartOptions = {}) =>
    startScheduler({
      base: appDb,
      intervalMs: 40,
      observeIntervalMs: 60_000,
      tenantId: [one, two, three],
      providerConcurrency: sharedProviderConcurrency(budget),
      modelConcurrency: budget,
      ...opts,
    });

  beforeAll(async () => {
    const mk = async (n: number) =>
      (
        await suDb.tenant.create({
          data: { name: `HELD-${n}`, slug: `held-drain-${process.pid}-${n}` },
        })
      ).id;
    one = await mk(1);
    two = await mk(2);
    three = await mk(3);
    for (const kind of [HELD, "FOLLOWUP"] as const)
      before.set(kind, getJobHandler(kind));
  });

  beforeEach(() => {
    runsBefore = runs();
    h = handlerThatHangs();
    registerJobHandler(HELD, h.handler);
    registerJobHandler("FOLLOWUP", h.handler);
  });

  afterEach(async () => {
    stopScheduler();
    h.release();
    await until(() => runs() <= runsBefore);
    for (const [kind, was] of before)
      if (was) registerJobHandler(kind, was);
      else unregisterJobHandler(kind);
    await suDb.schedulerJob.deleteMany({
      where: { tenantId: { in: [one, two, three] } },
    });
  }, POLL_DEADLINE_MS + 5_000);

  afterAll(async () => {
    await suDb.tenant.deleteMany({
      where: { id: { in: [one, two, three] } },
    });
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("an inbox that hangs does not hold another of the same account", async () => {
    await arm(one, "stuck");
    start();
    await until(() => h.started.length === 1);
    await arm(one, "healthy");
    await until(() => h.started.length === 2, 3_000);
    expect(h.started).toEqual(["stuck", "healthy"]);
  });

  test("six that hang in one account leave room for another account's", async () => {
    for (let i = 0; i < 6; i++) await arm(one, `stuck-${i}`, HELD, 120_000);
    start();
    await until(() => h.started.length >= 5);
    await arm(two, "healthy");
    await until(() => h.started.includes("healthy"), 3_000);
    expect(h.started).toContain("healthy");
    // The ones with no slot wait unclaimed: claimed, their stale window would run out in the wait.
    expect(h.started.filter((k) => k.startsWith("stuck"))).toHaveLength(5);
    const waiting = (await rows()).filter((r) => r.status === "PENDING");
    expect(waiting).toHaveLength(1);
    h.release();
    await until(() => h.started.length === 7);
    expect(new Set(h.started).size).toBe(7);
  });

  test("two accounts that hang take the slots there are, and no more", async () => {
    for (let i = 0; i < 4; i++) {
      await arm(one, `stuck-one-${i}`);
      await arm(two, `stuck-two-${i}`);
    }
    start();
    await until(() => h.started.length === 6);
    await until(() => h.started.length > 6, 500);
    expect(h.started).toHaveLength(6);
  });

  // Each pass runs one turn at a time, so its slots are the model calls it can hold.
  test.each([
    { budget: 1, slots: 1 },
    { budget: 2, slots: 1 },
    { budget: 3, slots: 1 },
    { budget: 4, slots: 2 },
    { budget: 5, slots: 2 },
    { budget: 6, slots: 3 },
    { budget: 8, slots: 3 },
    { budget: 20, slots: 6 },
  ])(
    "with $budget model calls in all, passes that hang hold $slots",
    async ({ budget, slots }) => {
      for (let i = 0; i < 6; i++) {
        await arm(one, `stuck-one-${i}`);
        await arm(two, `stuck-two-${i}`);
      }
      start(budget);
      await until(() => h.started.length === slots);
      await until(() => h.started.length > slots, 500);
      expect(h.started).toHaveLength(slots);
    },
  );

  test("the pass that hangs holds no follow-up, and a follow-up that hangs holds no pass", async () => {
    await arm(one, "stuck");
    start();
    await until(() => h.started.length === 1);
    await arm(one, "stuck-followup", "FOLLOWUP");
    await until(() => h.started.length === 2, 3_000);
    await arm(one, "healthy");
    await until(() => h.started.length === 3, 3_000);
    expect(h.started).toEqual(["stuck", "stuck-followup", "healthy"]);
  });

  test("a change made while its inbox's pass runs waits for that run to end", async () => {
    await arm(one, "stuck");
    start();
    await until(() => h.started.length === 1);
    await arm(one, "stuck");
    // Its turn would have come by now.
    await arm(one, "healthy");
    await until(() => h.started.includes("healthy"), 3_000);
    expect(h.started).toEqual(["stuck", "healthy"]);
    h.release();
    await until(() => h.started.length === 3);
    expect(h.started).toEqual(["stuck", "healthy", "stuck"]);
  });

  test("what a process that died had claimed runs again", async () => {
    await arm(one, "healthy");
    await suDb.schedulerJob.updateMany({
      where: { tenantId: one },
      data: { status: "CLAIMED", claimedAt: new Date(Date.now() - 600_000) },
    });
    start();
    await until(() => h.started.length === 1);
    await until(() => runs() <= runsBefore);
    expect(h.started).toEqual(["healthy"]);
    expect((await rows())[0]?.status).toBe("DONE");
  });

  // The shared tick reaps too, but only between its batches.
  test("what a process that died had claimed runs again though follow-ups hang", async () => {
    await arm(one, "stuck-followup", "FOLLOWUP");
    start();
    await until(() => h.started.length === 1);
    // Only this kind: a follow-up's row is the shared tick's to take back.
    await arm(two, "healthy-followup", "FOLLOWUP", -60_000);
    await suDb.schedulerJob.updateMany({
      where: { tenantId: two, kind: "FOLLOWUP" },
      data: { status: "CLAIMED", claimedAt: new Date(Date.now() - 600_000) },
    });
    // Due only in the write that claims it, or the running worker would get in between.
    await arm(one, "healthy", HELD, -60_000);
    await suDb.schedulerJob.updateMany({
      where: { tenantId: one, kind: HELD },
      data: {
        status: "CLAIMED",
        claimedAt: new Date(Date.now() - 600_000),
        runAt: new Date(Date.now() - 60_000),
      },
    });
    await until(() => h.started.includes("healthy"), 3_000);
    expect(h.started).toEqual(["stuck-followup", "healthy"]);
    const left = (await rows()).find((r) => r.dedupeKey === "healthy-followup");
    expect(left?.status).toBe("CLAIMED");
  });

  // A run is failed at its deadline and its row leaves its hands, but its turn may still be waiting on a
  // model call, which is what the slot stands for.
  const pastDeadline = async (n: number) => {
    const end = Date.now() + POLL_DEADLINE_MS;
    const failed = () =>
      suDb.schedulerJob.count({
        where: {
          tenantId: { in: [one, two, three] },
          lastError: { contains: "deadline" },
        },
      });
    while ((await failed()) < n && Date.now() < end) await Bun.sleep(10);
    expect(await failed()).toBe(n);
  };

  test.each([
    { budget: 4, ofOne: 1 },
    { budget: 20, ofOne: 5 },
  ])(
    "a run past its deadline keeps its slot and its account's until it ends, with $budget model calls",
    async ({ budget, ofOne }) => {
      for (let i = 0; i < ofOne; i++) await arm(one, `stuck-one-${i}`);
      await arm(two, "stuck-two");
      start(budget, { staleMs: 2_500 });
      await until(() => h.started.length === ofOne + 1);
      await arm(one, "healthy-one");
      await arm(two, "healthy-two");
      await arm(three, "healthy-three");
      await pastDeadline(ofOne + 1);
      // Several ticks of the drain.
      await until(() => h.started.length > ofOne + 1, 400);
      expect(h.started).toHaveLength(ofOne + 1);
      h.release();
      await until(() => h.started.length === ofOne + 4, 3_000);
      expect(h.started.slice(ofOne + 1).sort()).toEqual([
        "healthy-one",
        "healthy-three",
        "healthy-two",
      ]);
    },
  );

  test.each([4, 20])(
    "a run that never ends gives back its slot and its account's at the most it may take, with %i model calls",
    async (budget) => {
      const ofOne = budget === 4 ? 1 : 5;
      for (let i = 0; i < ofOne; i++) await arm(one, `stuck-${i}`);
      await arm(two, "stuck-two");
      start(budget, { staleMs: 2_500, heldLateMs: 600 });
      await until(() => h.started.length === ofOne + 1);
      await arm(one, "healthy-one");
      await arm(three, "healthy-three");
      await until(() => h.started.length === ofOne + 3, 6_000);
      expect(h.started.slice(ofOne + 1).sort()).toEqual([
        "healthy-one",
        "healthy-three",
      ]);
      // Its own row still waits for it: due again, it does not run beside itself.
      await suDb.schedulerJob.updateMany({
        where: { tenantId: { in: [one, two] }, status: "PENDING" },
        data: { runAt: new Date(Date.now() - 60_000) },
      });
      await until(() => h.started.length > ofOne + 3, 400);
      expect(h.started).toHaveLength(ofOne + 3);
    },
  );

  // Seen once in CI: the timer that was to free the slot never fired.
  test("a slot is given back at the most it may take though no timer of that length fires", async () => {
    const real = globalThis.setTimeout;
    const staleMs = 2_500;
    const heldLateMs = 637;
    globalThis.setTimeout = ((
      fn: () => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const forTheSlot = (ms ?? 0) % 1_000 === heldLateMs;
      return forTheSlot ? real(() => {}, 0) : real(fn, ms, ...args);
    }) as typeof setTimeout;
    try {
      await arm(one, "stuck");
      start(4, { staleMs, heldLateMs });
      await until(() => h.started.length === 1);
      await arm(one, "healthy");
      await until(() => h.started.length === 2, 6_000);
      expect(h.started).toEqual(["stuck", "healthy"]);
    } finally {
      globalThis.setTimeout = real;
    }
  });

  test("a stopped worker claims no more", async () => {
    await arm(one, "stuck");
    start();
    await until(() => h.started.length === 1);
    stopScheduler();
    await arm(one, "healthy");
    h.release();
    await until(() => runs() <= runsBefore);
    await until(() => h.started.length > 1, 150);
    expect(h.started).toEqual(["stuck"]);
  });
});
