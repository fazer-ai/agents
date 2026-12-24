import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { currentPoolClass, runInPoolClass } from "@/lib/pool-class";
import { isTransactionNeverStarted } from "@/lib/pool-retry";
import { drainInFlight, resetShutdownForTest } from "@/lib/shutdown";
import { deliveryRecoveryDedupeKey } from "@/modules/chatwoot/constants";
import {
  ADMISSION_MAX_WAITING,
  admissionHolds,
  admitChatwootDelivery,
  chatwootAdmissionState,
  drainStoredChatwootDeliveries,
  OVERFLOW_HANDOFF_MAX_WAITING,
  queueOverflowHandoff,
  resetChatwootAdmissionForTest,
  STORED_DELIVERY_MAX_AGE_MS,
} from "@/modules/chatwoot/delivery-queue";
import {
  inDeliverySlot,
  leaveDeliverySlot,
  retakeDeliverySlot,
  runInDeliverySlot,
} from "@/modules/chatwoot/delivery-slot";
import {
  registerDeliverySweepHandler,
  STALE_AFTER_MS,
} from "@/modules/chatwoot/delivery-sweep";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { MAX_RECOVERY_AGE_MS } from "@/modules/chatwoot/recover-delivery";
import { invalidateRouteTokenCache } from "@/modules/chatwoot/route-token-cache";
import {
  handToRecovery,
  processRecordedChatwootDelivery,
  receiveChatwootWebhook,
} from "@/modules/chatwoot/webhook";
import type { ClaimedJob } from "@/modules/scheduler/service";
import {
  getJobHandler,
  registerJobHandler,
  runClaimed,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { generateRouteToken } from "@/modules/webhooks/inbound/route-token";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { until } from "../utils/poll";

// A bounded number of deliveries is processed at once and the rest wait in memory as ledger rows. A
// customer message that is not processed here goes to the delivery recovery at once; anything else is
// processed later from the body the ack stored.

function held() {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  return { gate, release: () => release() };
}

afterEach(() => {
  resetChatwootAdmissionForTest();
  resetShutdownForTest();
});

// Restated in the queue to keep the sweep's handler free of a load-time cycle; one number all the same,
// since past it the recovery refuses the row too.
test("the drain gives a body up at the recovery's own age ceiling", () => {
  expect(STORED_DELIVERY_MAX_AGE_MS).toBe(MAX_RECOVERY_AGE_MS);
});

// A sustained overflow hands every turned-away message to the recovery; one transaction each, all at
// once, is the pool pressure the admission bound exists to stop.
describe("overflow handoffs", () => {
  test("run one at a time, in arrival order", async () => {
    const first = held();
    const second = held();
    const order: string[] = [];
    let running = 0;
    let peak = 0;
    const step = (name: string, g: { gate: Promise<void> }) => async () => {
      running++;
      peak = Math.max(peak, running);
      order.push(name);
      await g.gate;
      running--;
    };
    expect(queueOverflowHandoff(step("first", first))).toBe(true);
    expect(queueOverflowHandoff(step("second", second))).toBe(true);
    await Bun.sleep(0);
    expect(order).toEqual(["first"]);
    first.release();
    for (let i = 0; i < 100 && order.length < 2; i++) await Bun.sleep(1);
    expect(order).toEqual(["first", "second"]);
    expect(peak).toBe(1);
    second.release();
  });

  test("past the bound a handoff is refused and the row is left to the drain", async () => {
    const g = held();
    let ran = 0;
    for (let i = 0; i < OVERFLOW_HANDOFF_MAX_WAITING; i++) {
      expect(
        queueOverflowHandoff(async () => {
          ran++;
          await g.gate;
        }),
      ).toBe(true);
    }
    expect(queueOverflowHandoff(async () => {})).toBe(false);
    g.release();
    for (let i = 0; i < 200 && ran < OVERFLOW_HANDOFF_MAX_WAITING; i++)
      await Bun.sleep(1);
    expect(ran).toBe(OVERFLOW_HANDOFF_MAX_WAITING);
    await Bun.sleep(0);
    expect(queueOverflowHandoff(async () => {})).toBe(true);
  });
});

describe("admission", () => {
  test("no more than the limit run at once; the rest wait their turn", async () => {
    resetChatwootAdmissionForTest(2);
    const gates = Array.from({ length: 6 }, () => held());
    let running = 0;
    let peak = 0;
    let finished = 0;
    gates.forEach((g, i) => {
      expect(
        admitChatwootDelivery(BigInt(i + 1), async () => {
          running++;
          peak = Math.max(peak, running);
          await g.gate;
          running--;
          finished++;
        }),
      ).toBe(true);
    });
    await Bun.sleep(5);
    expect(chatwootAdmissionState()).toMatchObject({
      running: 2,
      waiting: 4,
      limit: 2,
    });
    for (const g of gates) {
      g.release();
      await Bun.sleep(2);
    }
    await Bun.sleep(5);
    expect(finished).toBe(6);
    expect(peak).toBe(2);
    expect(chatwootAdmissionState()).toMatchObject({ running: 0, waiting: 0 });
  });

  // A tap whose business system is down waits outside its slot, and goes on ahead of what arrived later.
  test("a delivery that leaves its slot lets the next one run, stays held, and comes back before what waits", async () => {
    resetChatwootAdmissionForTest(1);
    const outside = held();
    const second = held();
    const order: string[] = [];
    admitChatwootDelivery(1n, async () => {
      leaveDeliverySlot();
      await outside.gate;
      await retakeDeliverySlot();
      order.push("first is back");
    });
    admitChatwootDelivery(2n, async () => {
      order.push("second");
      await second.gate;
    });
    admitChatwootDelivery(3n, async () => {
      order.push("third");
    });
    await until("the second delivery", () => order.length === 1);
    expect(chatwootAdmissionState()).toMatchObject({
      running: 1,
      waiting: 1,
      away: 1,
    });
    expect(admissionHolds(1n)).toBe(true);
    outside.release();
    await Bun.sleep(5);
    expect(order).toEqual(["second"]);
    second.release();
    await until("all of them", () => order.length === 3);
    expect(order).toEqual(["second", "first is back", "third"]);
    await until("the lane to empty", () => !admissionHolds(3n));
    expect(chatwootAdmissionState()).toMatchObject({ running: 0, away: 0 });
  });

  test("a delivery that ends or throws while away gives back no slot it did not hold", async () => {
    resetChatwootAdmissionForTest(1);
    admitChatwootDelivery(1n, async () => {
      leaveDeliverySlot();
      throw new Error("boom");
    });
    await until("it to end", () => !admissionHolds(1n));
    expect(chatwootAdmissionState()).toMatchObject({ running: 0, away: 0 });
  });

  // A timer or a drain the delivery started keeps its context for as long as it runs.
  test("what outlives the delivery takes no slot of it", async () => {
    resetChatwootAdmissionForTest(1);
    const after = held();
    let late: Promise<void> | undefined;
    admitChatwootDelivery(1n, async () => {
      late = after.gate.then(async () => {
        leaveDeliverySlot();
        await retakeDeliverySlot();
      });
    });
    await until("it to end", () => !admissionHolds(1n));
    after.release();
    await late;
    expect(chatwootAdmissionState()).toMatchObject({ running: 0, away: 0 });
  });

  test("a job a delivery woke runs outside its slot", async () => {
    const kind = "SLOT_CONTEXT" as ClaimedJob["kind"];
    let inside: boolean | undefined;
    registerJobHandler(kind, async () => {
      inside = inDeliverySlot();
      return { outcome: "done" };
    });
    try {
      await runInDeliverySlot({ leave() {}, async retake() {} }, () =>
        runClaimed(
          {
            // No row is read: zero is an id no sequence hands out.
            id: 0n,
            tenantId,
            kind,
            dedupeKey: "slot-context",
            payload: {},
            attempts: 0,
            claimSeq: 1,
          } as unknown as ClaimedJob,
          appDb,
        ),
      );
      expect(inside).toBe(false);
    } finally {
      unregisterJobHandler(kind);
    }
  });

  // A lane full at SIGTERM may not free a slot inside the drain bound, and what is away has a customer
  // to answer before the process exits.
  test("a draining process lets a delivery that is away finish without a free slot", async () => {
    resetChatwootAdmissionForTest(1);
    const outside = held();
    const busy = held();
    let back = false;
    admitChatwootDelivery(1n, async () => {
      leaveDeliverySlot();
      await outside.gate;
      await retakeDeliverySlot();
      back = true;
    });
    let running = false;
    admitChatwootDelivery(2n, async () => {
      running = true;
      await busy.gate;
    });
    await until("the second delivery", () => running);
    outside.release();
    await Bun.sleep(5);
    expect(back).toBe(false);
    const drained = drainInFlight({ boundMs: 5_000 });
    await until("the first delivery to finish", () => back);
    busy.release();
    expect((await drained).drained).toBe(true);
  });

  // A takeover reaches a running turn through these events, so they must not wait behind the turns.
  test("an event that is not a customer message runs while every turn slot is busy", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    admitChatwootDelivery(101n, () => g.gate, "turn");
    let metaRan = false;
    expect(
      admitChatwootDelivery(
        102n,
        async () => {
          metaRan = true;
        },
        "meta",
      ),
    ).toBe(true);
    await Bun.sleep(5);
    expect(metaRan).toBe(true);
    g.release();
  });

  test("a delivery whose slot opens past the age ceiling is not run", async () => {
    resetChatwootAdmissionForTest(1);
    let ran = false;
    admitChatwootDelivery(
      40_000n,
      async () => {
        ran = true;
      },
      "turn",
      Date.now() - STORED_DELIVERY_MAX_AGE_MS - 1,
    );
    for (let i = 0; i < 100 && chatwootAdmissionState().running > 0; i++)
      await Bun.sleep(5);
    expect(ran).toBe(false);
  });

  test("a full turn backlog does not turn a takeover event away", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    for (let i = 0; i <= ADMISSION_MAX_WAITING; i++)
      admitChatwootDelivery(BigInt(10_000 + i), () => g.gate, "turn");
    expect(admitChatwootDelivery(20_000n, async () => {}, "turn")).toBe(false);
    expect(admitChatwootDelivery(20_001n, async () => {}, "meta")).toBe(true);
    g.release();
  });

  test("a row already held is not admitted twice", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    let runs = 0;
    const run = async () => {
      runs++;
      await g.gate;
    };
    expect(admitChatwootDelivery(7n, run)).toBe(true);
    expect(admitChatwootDelivery(7n, run)).toBe(false);
    g.release();
    await Bun.sleep(5);
    expect(runs).toBe(1);
    // Done, so a later dispatch of the same row (a redelivery) is admitted again; its CAS decides.
    expect(admitChatwootDelivery(7n, async () => {})).toBe(true);
  });

  test("a delivery runs on the main pool even when a background pass admitted the one ahead of it", async () => {
    // One slot. The delivery sweep (background) admits a stored row; a live webhook's delivery waits
    // behind it and starts from the slot the first one frees, inside that callback's context.
    resetChatwootAdmissionForTest(1);
    const first = held();
    const seen: Record<string, string> = {};
    runInPoolClass("background", () =>
      admitChatwootDelivery(1n, async () => {
        seen.stored = currentPoolClass();
        await first.gate;
      }),
    );
    admitChatwootDelivery(2n, async () => {
      seen.live = currentPoolClass();
    });
    first.release();
    await until("the live delivery to run", () => seen.live);
    expect(seen).toEqual({ stored: "main", live: "main" });
  });

  test("a throwing delivery frees its slot", async () => {
    resetChatwootAdmissionForTest(1);
    let second = false;
    admitChatwootDelivery(1n, async () => {
      throw new Error("boom");
    });
    admitChatwootDelivery(2n, async () => {
      second = true;
    });
    await Bun.sleep(10);
    expect(second).toBe(true);
    expect(chatwootAdmissionState().running).toBe(0);
  });

  // The error Prisma raises when no connection came within `maxWait`: nothing ran.
  const neverStarted = () =>
    Object.assign(
      new Error(
        "Transaction API error: Unable to start a transaction in the given time.",
      ),
      { code: "P2028" },
    );

  // The backoff's timer, fired by the test: each entry is one scheduled re-admission and its wait.
  function backoffs(attempts?: number) {
    const due: { fn: () => void; ms: number }[] = [];
    const clock = { now: 0 };
    resetChatwootAdmissionForTest(1, {
      attempts,
      baseMs: 1_000,
      random: () => 1,
      now: () => clock.now,
      schedule: (fn, ms) => {
        due.push({ fn, ms });
      },
    });
    return {
      due,
      clock,
      // The scheduled wait passes on the injected clock, then the timer fires.
      fire: () => {
        const next = due.shift() as { fn: () => void; ms: number };
        clock.now += next.ms;
        next.fn();
      },
    };
  }

  test("a delivery that found no free connection runs again in its lane after the backoff, still held", async () => {
    const t = backoffs();
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      if (runs === 1) throw neverStarted();
    });
    await until("the retry to be scheduled", async () => t.due.length === 1);
    expect(t.due[0]?.ms).toBe(1_000);
    expect(runs).toBe(1);
    expect(admissionHolds(1n)).toBe(true);
    expect(admitChatwootDelivery(1n, async () => {})).toBe(false);
    t.fire();
    await until("the retry to run and let go", async () => !admissionHolds(1n));
    expect(runs).toBe(2);
  });

  test("any other failure is not run again here", async () => {
    const t = backoffs();
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      throw Object.assign(
        new Error("Transaction already closed: the timeout expired"),
        { code: "P2028" },
      );
    });
    await until("the row to be let go", async () => !admissionHolds(1n));
    expect(runs).toBe(1);
    expect(t.due).toEqual([]);
  });

  test("the retries stop once the window since the first failure is spent, with the ceilings doubling up to the cap", async () => {
    const t = backoffs();
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      throw neverStarted();
    });
    const waits: number[] = [];
    while (true) {
      await until(
        "the row to be scheduled or let go",
        async () => t.due.length === 1 || !admissionHolds(1n),
      );
      if (t.due.length === 0) break;
      waits.push(t.due[0]?.ms as number);
      t.fire();
    }
    // 1 + 2 + 4 + 4 = 11 s: the run after the fourth wait starts past the 10 s window and is the last.
    expect(waits).toEqual([1_000, 2_000, 4_000, 4_000]);
    expect(runs).toBe(5);
  });

  test("a failure that comes back at once still has retries left through a short stall", async () => {
    const due: { fn: () => void; ms: number }[] = [];
    let now = 0;
    resetChatwootAdmissionForTest(1, {
      random: () => 0,
      now: () => now,
      schedule: (fn, ms) => {
        due.push({ fn, ms });
      },
    });
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      // The pool gives connections again 2 s after the first failure.
      if (now < 2_000) {
        now += 1;
        throw neverStarted();
      }
    });
    while (admissionHolds(1n)) {
      await until(
        "the row to be scheduled or let go",
        async () => due.length === 1 || !admissionHolds(1n),
      );
      const next = due.shift();
      if (!next) break;
      now += Math.max(next.ms, 300);
      next.fn();
    }
    expect(runs).toBeGreaterThan(4);
    expect(now).toBeGreaterThanOrEqual(2_000);
  });

  test("the retries are bounded by count too, and the last failure is left to the drain", async () => {
    const t = backoffs(3);
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      throw neverStarted();
    });
    const waits: number[] = [];
    for (let n = 1; n < 3; n++) {
      await until("a retry to be scheduled", async () => t.due.length === 1);
      waits.push(t.due[0]?.ms as number);
      t.fire();
    }
    await until("the row to be let go", async () => !admissionHolds(1n));
    expect(runs).toBe(3);
    expect(waits).toEqual([1_000, 2_000]);
    expect(t.due).toEqual([]);
  });

  test("a retry waits for a slot like any delivery, so the lane's bound holds", async () => {
    const t = backoffs();
    const g = held();
    let running = 0;
    let peak = 0;
    let retried = false;
    let firstRun = true;
    admitChatwootDelivery(1n, async () => {
      if (firstRun) {
        firstRun = false;
        throw neverStarted();
      }
      running++;
      peak = Math.max(peak, running);
      retried = true;
      running--;
    });
    admitChatwootDelivery(2n, async () => {
      running++;
      peak = Math.max(peak, running);
      await g.gate;
      running--;
    });
    await until("the retry to be scheduled", async () => t.due.length === 1);
    await until(
      "the second delivery to hold the slot",
      async () => running === 1,
    );
    t.fire();
    await Bun.sleep(5);
    expect(retried).toBe(false);
    g.release();
    await until("the retry to run", async () => retried);
    expect(peak).toBe(1);
  });

  test("a lane that filled during the backoff hands the retry to the drain instead of passing its bound", async () => {
    const t = backoffs();
    const g = held();
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      throw neverStarted();
    });
    await until("the retry to be scheduled", async () => t.due.length === 1);
    admitChatwootDelivery(2n, async () => {
      await g.gate;
    });
    for (let i = 0; i < ADMISSION_MAX_WAITING; i++)
      admitChatwootDelivery(BigInt(1000 + i), async () => {});
    expect(admissionHolds(1n)).toBe(true);
    t.fire();
    expect(chatwootAdmissionState().waiting).toBe(ADMISSION_MAX_WAITING);
    expect(runs).toBe(1);
    expect(admissionHolds(1n)).toBe(false);
    g.release();
  });

  test("a draining process does not retry, and the row is let go", async () => {
    const t = backoffs();
    let runs = 0;
    admitChatwootDelivery(1n, async () => {
      runs++;
      throw neverStarted();
    });
    await until("the retry to be scheduled", async () => t.due.length === 1);
    await drainInFlight({ boundMs: 500 });
    t.fire();
    await Bun.sleep(5);
    expect(runs).toBe(1);
    expect(admissionHolds(1n)).toBe(false);
  });

  // The waiting rows are durable: on SIGTERM nothing new starts, they stay PENDING with their
  // payload, and the next boot (or another replica) drains them.
  test("a draining process starts nothing new", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    let started = 0;
    admitChatwootDelivery(1n, async () => {
      started++;
      await g.gate;
    });
    admitChatwootDelivery(2n, async () => {
      started++;
    });
    // SIGTERM: the drain waits for what runs and starts nothing that waits.
    const drained = drainInFlight({ boundMs: 2_000 });
    g.release();
    expect((await drained).drained).toBe(true);
    await Bun.sleep(10);
    expect(started).toBe(1);
  });
});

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

const SECRET = "delivery-queue-secret";
const NOW = 1_700_000_000;
const headers = (body: string, delivery: string) => {
  const h: Record<string, string> = {
    "x-chatwoot-signature": `sha256=${createHmac("sha256", SECRET).update(`${NOW}.${body}`).digest("hex")}`,
    "x-chatwoot-timestamp": String(NOW),
    "x-chatwoot-delivery": delivery,
  };
  return (name: string) => h[name.toLowerCase()] ?? null;
};

let tenantId = 0n;
let instanceId = 0n;
let routeToken = "";

// A conversation update: it runs the whole delivery path down to PROCESSED with no turn and no
// Chatwoot call, so what is under test is the queue and not the agent.
const updateBody = (conversationId: number) =>
  JSON.stringify({
    event: "conversation_updated",
    id: conversationId,
    inbox_id: 7,
    status: "pending",
    meta: { assignee_type: "AgentBot", assignee: { id: 9 } },
  });

// The state a process leaves behind when it dies right after the 200: the row the ack wrote, and
// nothing running it.
async function ackOnly(deliveryId: string, conversationId: number) {
  const body = updateBody(conversationId);
  const r = await receiveChatwootWebhook({
    routeToken,
    rawBody: body,
    getHeader: headers(body, deliveryId),
    nowSeconds: NOW,
    base: appDb,
  });
  return r.deliveryRowId as bigint;
}

const rowById = (id: bigint) =>
  suDb.chatwootWebhookDelivery.findUniqueOrThrow({ where: { id } });

const settled = async (id: bigint) => {
  for (let i = 0; i < 200; i++) {
    const row = await rowById(id);
    if (row.status !== "PENDING" && row.status !== "PROCESSING") return row;
    await Bun.sleep(25);
  }
  return rowById(id);
};

describe.skipIf(!dbUp)("draining the rows the ack stored", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Delivery queue", slug: `delivery-queue-${process.pid}` },
    });
    tenantId = t.id;
    const { token, hash } = generateRouteToken();
    routeToken = token;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 1,
      baseUrl: "https://delivery-queue.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: { tenantId, name: "Atendente", systemPrompt: "x" },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson(SECRET),
        webhookRouteTokenHash: hash,
        name: "Atendente",
      },
    });
    invalidateRouteTokenCache();
  });

  afterAll(async () => {
    invalidateRouteTokenCache();
    if (tenantId !== 0n) {
      await suDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
  });

  const pastWindow = (id: bigint, ms = STALE_AFTER_MS + 60_000) =>
    suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { receivedAt: new Date(Date.now() - ms) },
    });

  const customerMessage = (conversationId: number, messageId: number) =>
    JSON.stringify({
      event: "message_created",
      id: messageId,
      content: "oi",
      message_type: "incoming",
      private: false,
      conversation: {
        id: conversationId,
        inbox_id: 7,
        status: "pending",
        updated_at: Math.floor(Date.now() / 1000) - 600,
        meta: { assignee_type: "AgentBot", assignee: { id: 9 } },
      },
    });
  const ackMessage = async (deliveryId: string, conversationId: number) => {
    const body = customerMessage(conversationId, conversationId * 100);
    const r = await receiveChatwootWebhook({
      routeToken,
      rawBody: body,
      getHeader: headers(body, deliveryId),
      nowSeconds: NOW,
      base: appDb,
    });
    return r.deliveryRowId as bigint;
  };

  test("a row left behind by a dead process is processed from its payload at boot", async () => {
    const id = await ackOnly("queue-boot", 601);
    // Boot: every stored row, whatever its age, since nothing in this process holds any.
    const r = await drainStoredChatwootDeliveries({ base: appDb, minAgeMs: 0 });
    expect(r.admitted).toBeGreaterThanOrEqual(1);
    const row = await settled(id);
    expect(row.status).toBe("PROCESSED");
    expect(row.payload).toBeNull();
    // It was the drain that processed it, not a recovery from the sweep's DEAD verdict.
    expect(row.attempts).toBe(0);
  });

  test("the periodic pass leaves a fresh row to the process that is holding it", async () => {
    const id = await ackOnly("queue-fresh", 602);
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 60_000,
    });
    expect(r.admitted).toBe(0);
    expect((await rowById(id)).status).toBe("PENDING");

    // A minute later it is nobody's, and the pass takes it.
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { receivedAt: new Date(Date.now() - 2 * 60_000) },
    });
    const later = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 60_000,
    });
    expect(later.admitted).toBe(1);
    expect((await settled(id)).status).toBe("PROCESSED");
  });

  // A row whose processing throws before its claim stays PENDING with its body. Left in the query, the
  // same oldest rows would fill every pass and the rows behind them would age out unprocessed.
  test("a row that just failed here does not take the batch from the rows behind it", async () => {
    resetChatwootAdmissionForTest();
    const failing = await ackOnly("queue-fails", 611);
    const behind = await ackOnly("queue-behind", 612);
    admitChatwootDelivery(failing, async () => {
      throw new Error("fails before its claim");
    });
    for (let i = 0; i < 100 && chatwootAdmissionState().running > 0; i++)
      await Bun.sleep(5);
    expect((await rowById(failing)).status).toBe("PENDING");
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
      batch: 1,
    });
    expect(r.admitted).toBe(1);
    expect((await settled(behind)).status).toBe("PROCESSED");
    expect((await rowById(failing)).status).toBe("PENDING");
    // The queue is reset between tests and this row would be drained by the next one.
    await suDb.chatwootWebhookDelivery.update({
      where: { id: failing },
      data: { status: "PROCESSED", payload: null },
    });
  });

  test("the rows that failed longest ago get the room, not the lowest ids", async () => {
    resetChatwootAdmissionForTest();
    const lower = await ackOnly("queue-fails-later", 615);
    const higher = await ackOnly("queue-fails-first", 616);
    for (const id of [higher, lower]) {
      admitChatwootDelivery(id, async () => {
        throw new Error("fails before its claim");
      });
      for (let i = 0; i < 100 && chatwootAdmissionState().running > 0; i++)
        await Bun.sleep(5);
    }
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
      batch: 1,
    });
    expect(r.admitted).toBe(1);
    expect((await settled(higher)).status).toBe("PROCESSED");
    expect((await rowById(lower)).status).toBe("PENDING");
    await suDb.chatwootWebhookDelivery.update({
      where: { id: lower },
      data: { status: "PROCESSED", payload: null },
    });
  });

  // A row an older build wrote has no body. Its redelivery stores one while the row still owes its
  // first attempt, so a redelivery the full queue turned away (here: one nobody admitted) is drained.
  test("a bodyless legacy row gets its body from a redelivery and is drained from it", async () => {
    const legacy = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: "queue-legacy",
        event: "conversation_updated",
        status: "PENDING",
      },
    });
    const id = await ackOnly("queue-legacy", 610);
    expect(id).toBe(legacy.id);
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.admitted).toBe(1);
    const row = await settled(id);
    expect(row.status).toBe("PROCESSED");
    expect(row.payload).toBeNull();
  });

  // The sweep leaves a PENDING row with a body to the drain, so a body the drain cannot read must not
  // stay: it is dropped and the row goes back to the sweep.
  test("a stored body that no longer normalizes is dropped, not kept", async () => {
    const id = await ackOnly("queue-garbled", 609);
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { payload: "not json" },
    });
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.admitted).toBe(0);
    const row = await rowById(id);
    expect(row.status).toBe("PENDING");
    expect(row.payload).toBeNull();
  });

  test("past the ceiling a stored body is cleared and the row is left to the sweep", async () => {
    const id = await ackOnly("queue-ceiling", 608);
    await pastWindow(id, STORED_DELIVERY_MAX_AGE_MS + 60_000);
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 60_000,
    });
    expect(r.admitted).toBe(0);
    expect(r.cleared).toBe(1);
    expect((await rowById(id)).payload).toBeNull();
  });

  // The periodic pass rides the sweep's own scheduler job: no second timer, and a stored row that no
  // boot drained (a replica that died while another kept serving) is processed within one interval.
  test("the delivery sweep's pass drains the stored rows before it sweeps", async () => {
    const id = await ackOnly("queue-sweep", 605);
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { receivedAt: new Date(Date.now() - 2 * 60_000) },
    });
    registerDeliverySweepHandler();
    const handler = getJobHandler("DELIVERY_SWEEP");
    expect(handler).toBeDefined();
    await handler?.({ tenantId } as unknown as ClaimedJob, appDb);
    const row = await settled(id);
    expect(row.status).toBe("PROCESSED");
    expect(row.payload).toBeNull();
  });

  // A row can leave PENDING by a road that does not clear the body: the sweep's verdict on a row that
  // crossed its window between two passes, or an older release claiming it during a rolling deploy.
  test("a row that left PENDING without its claim clearing the body loses it on the next pass", async () => {
    const id = await ackOnly("queue-left", 606);
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { status: "PROCESSED" },
    });
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 60_000,
    });
    expect(r.cleared).toBeGreaterThanOrEqual(1);
    const row = await rowById(id);
    expect(row.status).toBe("PROCESSED");
    expect(row.payload).toBeNull();
  });

  // The sweep runs the drain first, and skips a PENDING row that still holds a body: past the sweep's
  // window it is still processed from that body, not reported lost.
  test("a stored row past the sweep's window is drained, not swept", async () => {
    const id = await ackOnly("queue-old", 607);
    await pastWindow(id);
    resetChatwootAdmissionForTest(1);
    const g = held();
    admitChatwootDelivery(-1n, () => g.gate, "meta");
    registerDeliverySweepHandler();
    await getJobHandler("DELIVERY_SWEEP")?.(
      { tenantId } as unknown as ClaimedJob,
      appDb,
    );
    // Admitted and waiting behind the busy slot, so the sweep that ran after it found it PENDING.
    const waiting = await rowById(id);
    expect(waiting.status).toBe("PENDING");
    expect(waiting.payload).not.toBeNull();
    g.release();
    const row = await settled(id);
    expect(row.status).toBe("PROCESSED");
    expect(row.attempts).toBe(0);
  });

  test("the periodic pass leaves a fresh customer message to the process that holds it", async () => {
    const id = await ackMessage("queue-fresh-message", 645);
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 60_000,
    });
    expect(r.recovered).toBe(0);
    expect((await rowById(id)).status).toBe("PENDING");
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { status: "PROCESSED" },
    });
  });

  // Only a row the recovery can rebuild is handed to it: a bodyless status change (its body cleared)
  // has nothing to rebuild from and stays the sweep's to report.
  test("a bodyless event the recovery cannot rebuild is not handed to it", async () => {
    const id = await ackOnly("queue-bodyless-status", 646);
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { payload: null },
    });
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.recovered).toBe(0);
    expect((await rowById(id)).status).toBe("PENDING");
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { status: "PROCESSED" },
    });
  });

  // ...and is still retried, with the room the others leave, on the very next pass.
  // A stored control command may run a turn (elsewhere than a test-mode agent it is text the turn
  // answers), so a full meta lane, which carries the takeovers, neither holds it back nor shares it.
  test("a stored control command is drained into the turn lane", async () => {
    resetChatwootAdmissionForTest(1);
    const body = customerMessage(618, 61_800).replace(
      '"content":"oi"',
      '"content":"/reset"',
    );
    const r = await receiveChatwootWebhook({
      routeToken,
      rawBody: body,
      getHeader: headers(body, "queue-command"),
      nowSeconds: NOW,
      base: appDb,
    });
    const command = r.deliveryRowId as bigint;
    const g = held();
    admitChatwootDelivery(-1n, () => g.gate, "turn");
    for (let i = 0; i <= ADMISSION_MAX_WAITING; i++)
      admitChatwootDelivery(BigInt(-10 - i), () => g.gate, "meta");
    const drained = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(drained.admitted).toBe(1);
    expect(admissionHolds(command)).toBe(true);
    resetChatwootAdmissionForTest();
    g.release();
    await suDb.chatwootWebhookDelivery.update({
      where: { id: command },
      data: { status: "PROCESSED", payload: null },
    });
  });

  test("rows a full turn lane turns away do not keep the meta lane's rows from being read", async () => {
    resetChatwootAdmissionForTest(1);
    const body = customerMessage(619, 61_900).replace(
      '"content":"oi"',
      '"content":"/teste"',
    );
    const r = await receiveChatwootWebhook({
      routeToken,
      rawBody: body,
      getHeader: headers(body, "queue-command-first"),
      nowSeconds: NOW,
      base: appDb,
    });
    const command = r.deliveryRowId as bigint;
    const status = await ackOnly("queue-status-behind", 620);
    const g = held();
    admitChatwootDelivery(-1n, () => g.gate, "turn");
    for (let i = 0; i < ADMISSION_MAX_WAITING; i++)
      admitChatwootDelivery(BigInt(-10 - i), () => g.gate, "turn");
    const drained = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
      batch: 1,
    });
    expect(drained.admitted).toBe(1);
    expect((await settled(status)).status).toBe("PROCESSED");
    expect((await rowById(command)).status).toBe("PENDING");
    resetChatwootAdmissionForTest();
    g.release();
    await suDb.chatwootWebhookDelivery.update({
      where: { id: command },
      data: { status: "PROCESSED", payload: null },
    });
  });

  test("a row that failed here is retried on the next pass when the batch has room", async () => {
    resetChatwootAdmissionForTest();
    const failing = await ackOnly("queue-fails-once", 614);
    admitChatwootDelivery(failing, async () => {
      throw new Error("fails before its claim");
    });
    for (let i = 0; i < 100 && chatwootAdmissionState().running > 0; i++)
      await Bun.sleep(5);
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.admitted).toBe(1);
    expect((await settled(failing)).status).toBe("PROCESSED");
  });

  // The pool stall itself: a client whose only connection is taken, so the delivery's transaction
  // gives up after `maxWait` with Prisma's real P2028, and the connection comes back a moment later.
  test("a delivery that failed for a full pool is processed within seconds, without the drain", async () => {
    resetChatwootAdmissionForTest(undefined, { baseMs: 20 });
    const id = await ackOnly("queue-pool-stall", 615);
    const row = await rowById(id);
    const pool = new pg.Pool({ connectionString: appUrl, max: 1 });
    const tiny = new PrismaClient({ adapter: new PrismaPg(pool) });
    const taken = await pool.connect();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      taken.release();
    };
    try {
      const startedAt = Date.now();
      const errors: unknown[] = [];
      let runs = 0;
      const normalized = normalizeChatwootEvent(
        JSON.parse(updateBody(615)),
      ) as NonNullable<ReturnType<typeof normalizeChatwootEvent>>;
      admitChatwootDelivery(
        id,
        async () => {
          runs++;
          try {
            return await processRecordedChatwootDelivery({
              tenantId,
              instanceId,
              deliveryRowId: id,
              agentBotId: row.routeAgentBotId,
              normalized,
              receiptBindingGeneration: row.bindingGeneration,
              base: tiny,
            });
          } catch (err) {
            errors.push(err);
            // The stall ends once it has cost the delivery its first run.
            release();
            throw err;
          }
        },
        "meta",
      );
      const done = await settled(id);
      expect(done.status).toBe("PROCESSED");
      expect(isTransactionNeverStarted(errors[0])).toBe(true);
      expect(runs).toBeGreaterThanOrEqual(2);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      release();
      await tiny.$disconnect();
      await pool.end().catch(() => {});
    }
  }, 20_000);

  // A busy queue can hold an admitted row past the ceiling; it is asked again when its slot opens.
  test("a row that crosses the age ceiling while it waits is not processed", async () => {
    const id = await ackOnly("queue-crosses-ceiling", 613);
    // A minute inside the ceiling when admitted, and two minutes later (the clock moved, not waited
    // for) a minute past it when its slot opens.
    await pastWindow(id, STORED_DELIVERY_MAX_AGE_MS - 60_000);
    resetChatwootAdmissionForTest(1);
    const g = held();
    admitChatwootDelivery(-1n, () => g.gate, "meta");
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.admitted).toBe(1);
    const later = Date.now() + 120_000;
    setSystemTime(later);
    try {
      g.release();
      await until("both queued deliveries to leave their slot", () => {
        const state = chatwootAdmissionState();
        return state.running === 0 && state.waiting === 0;
      });
    } finally {
      setSystemTime();
    }
    const row = await rowById(id);
    expect(row.status).toBe("PENDING");
    expect(row.attempts).toBe(0);
    // The next pass clears the body and leaves the row to the sweep.
    await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
      now: later,
    });
    expect((await rowById(id)).payload).toBeNull();
  });

  // A customer message waiting in this process's queue past the sweep's window is waiting, not
  // stranded: the sweep leaves it PENDING for the delivery already queued here.
  test("the sweep leaves a customer message this process holds", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    const id = await ackMessage("queue-held-old", 647);
    admitChatwootDelivery(-3n, () => g.gate, "turn");
    admitChatwootDelivery(id, () => g.gate, "turn");
    await pastWindow(id);
    registerDeliverySweepHandler();
    await getJobHandler("DELIVERY_SWEEP")?.(
      { tenantId } as unknown as ClaimedJob,
      appDb,
    );
    expect((await rowById(id)).status).toBe("PENDING");
    g.release();
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { status: "PROCESSED" },
    });
  });

  // A customer message the recovery can rebuild left PENDING with nothing here holding it (a restart's
  // leftover) is DEAD with its recovery armed at once, not after the stranded sweep's window, and
  // it is the recovery, not a stored body, that answers it.
  test("a customer message left by a restart goes to the delivery recovery at boot", async () => {
    const id = await ackMessage("queue-boot-message", 641);
    expect((await rowById(id)).payload).toBeNull();
    const r = await drainStoredChatwootDeliveries({ base: appDb, minAgeMs: 0 });
    expect(r.recovered).toBeGreaterThanOrEqual(1);
    const row = await rowById(id);
    expect(row.status).toBe("DEAD");
    expect(row.attempts).toBe(0);
    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(id),
      },
    });
    expect(job).not.toBeNull();
  });

  test("a customer message this process holds is not handed to the recovery", async () => {
    resetChatwootAdmissionForTest(1);
    const g = held();
    const id = await ackMessage("queue-held-message", 642);
    admitChatwootDelivery(id, () => g.gate, "turn");
    const r = await drainStoredChatwootDeliveries({
      base: appDb,
      tenantId,
      minAgeMs: 0,
    });
    expect(r.recovered).toBe(0);
    expect((await rowById(id)).status).toBe("PENDING");
    g.release();
    await suDb.chatwootWebhookDelivery.update({
      where: { id },
      data: { status: "PROCESSED" },
    });
  });

  // The same handoff for a message the waiting bound turned away: one transaction, and a row another
  // process already claimed is left alone.
  test("handing a message to the recovery is one CAS on PENDING", async () => {
    const id = await ackMessage("queue-hand", 643);
    const hand = (rowId: bigint) =>
      handToRecovery(appDb, {
        tenantId,
        instanceId,
        rowId,
        from: "PENDING",
        event: "message_created",
        conversationId: 643,
        messageId: 64_300,
        reason: "waiting_bound",
      });
    expect(await hand(id)).toBe(true);
    expect(await hand(id)).toBe(false);
    expect((await rowById(id)).status).toBe("DEAD");
    const jobs = await suDb.schedulerJob.count({
      where: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(id),
      },
    });
    expect(jobs).toBe(1);
    const claimed = await ackMessage("queue-hand-claimed", 644);
    await suDb.chatwootWebhookDelivery.update({
      where: { id: claimed },
      data: { status: "PROCESSING" },
    });
    expect(await hand(claimed)).toBe(false);
    expect((await rowById(claimed)).status).toBe("PROCESSING");
  });
});
