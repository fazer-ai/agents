import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import { updateVaultEntry } from "@/modules/vault/service";
import { requeueWebhookDelivery } from "@/modules/webhooks/outbound/deliveries";
import { updateWebhookSubscription } from "@/modules/webhooks/outbound/subscriptions";
import { processOutboundBatch } from "@/modules/webhooks/outbound/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { outboundUrl } from "../utils/outbound";

// What the worker does with each answer (docs/api-and-fleet.md, "Retries" and "Pause after refused
// credentials"), against the real database, with the network and the clock injected.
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

const MIN = 60_000;
const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);

let tenantId = 0n;
let ctx: TenantContext;
let clock = T0;
let calls: string[] = [];
// The next answers, in order; the last one repeats.
let script: Array<Response | Error | (() => Promise<Response>)> = [];

const answer = (status: number, headers?: Record<string, string>) =>
  new Response(null, { status, headers });

const fetchImpl = (async (_url: string, init?: RequestInit) => {
  calls.push(new Headers(init?.headers).get("x-fazerai-delivery") ?? "");
  const next = script.length > 1 ? script.shift() : script[0];
  if (next instanceof Error) throw next;
  if (typeof next === "function") return next();
  return (next ?? answer(200)).clone();
}) as unknown as typeof fetch;

const tick = () =>
  processOutboundBatch({
    base: appDb,
    tenantId,
    fetchImpl,
    assertSafe: async (u) => new URL(u),
    now: () => clock,
  });

async function subscribe(
  data: Record<string, unknown> = {},
): Promise<{ id: bigint }> {
  return suDb.webhookSubscription.create({
    data: {
      tenantId,
      url: outboundUrl("/hook"),
      events: ["conversion"],
      ...data,
    },
    select: { id: true },
  });
}

async function enqueue(subscriptionId: bigint, n = 1): Promise<bigint[]> {
  const ids: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const row = await suDb.outboundWebhookDelivery.create({
      data: {
        tenantId,
        subscriptionId,
        event: "conversion",
        payload: { n: i },
      },
      select: { id: true },
    });
    ids.push(row.id);
  }
  return ids;
}

const read = (id: bigint) =>
  suDb.outboundWebhookDelivery.findUniqueOrThrow({ where: { id } });

// Five refusals, one event at a time.
async function pause(subscriptionId: bigint): Promise<bigint[]> {
  script = [answer(401)];
  const ids: bigint[] = [];
  for (let i = 0; i < 5; i++) {
    ids.push(...(await enqueue(subscriptionId)));
    await tick();
  }
  return ids;
}

describe.skipIf(!dbUp)("outbound webhook retry policy", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "WHR", slug: `whr-${process.pid}` },
    });
    tenantId = t.id;
    ctx = { tenantId, userId: null, role: "TENANT_ADMIN" };
  });

  beforeEach(async () => {
    await suDb.outboundWebhookDelivery.deleteMany({ where: { tenantId } });
    await suDb.webhookSubscription.deleteMany({ where: { tenantId } });
    clock = T0;
    calls = [];
    script = [answer(200)];
  });

  afterAll(async () => {
    if (tenantId) await suDb.tenant.delete({ where: { id: tenantId } });
    await suDb?.$disconnect();
    await appDb?.$disconnect();
  });

  test("an answer that will not change ends the delivery on the first request", async () => {
    for (const status of [302, 400, 401, 403, 404, 422]) {
      const sub = await subscribe();
      const [id] = await enqueue(sub.id);
      script = [answer(status, { "retry-after": "120" })];
      const before = calls.length;
      await tick();
      clock += 30 * MIN;
      await tick();
      const row = await read(id as bigint);
      expect({ status, n: calls.length - before, row: row.status }).toEqual({
        status,
        n: 1,
        row: "DEAD",
      });
      expect(row.lastError).toContain(String(status));
    }
  });

  test("a timeout, a broken connection, 408, 429 and 5xx are tried again", async () => {
    const failures = [
      new DOMException("timed out", "TimeoutError"),
      new Error("ECONNRESET"),
      answer(408),
      answer(429),
      answer(500),
      answer(503),
    ];
    for (const failure of failures) {
      const sub = await subscribe();
      const [id] = await enqueue(sub.id);
      script = [failure as Response, answer(200)];
      await tick();
      expect((await read(id as bigint)).status).toBe("PENDING");
      clock += 5 * MIN;
      await tick();
      expect((await read(id as bigint)).status).toBe("DELIVERED");
    }
  });

  test("Retry-After is the least the next attempt waits, in seconds and as a date", async () => {
    for (const [value, waitMs] of [
      ["120", 120_000],
      [new Date(T0 + 180_000).toUTCString(), 180_000],
    ] as const) {
      clock = T0;
      const sub = await subscribe();
      const [id] = await enqueue(sub.id);
      script = [answer(429, { "retry-after": value }), answer(200)];
      const before = calls.length;
      await tick();
      clock = T0 + waitMs - 1;
      await tick();
      expect(calls.length - before).toBe(1);
      clock = T0 + waitMs;
      await tick();
      expect(calls.length - before).toBe(2);
      expect((await read(id as bigint)).status).toBe("DELIVERED");
    }
  });

  test("the allowed duration counts from the first attempt, and a Retry-After past it ends the delivery", async () => {
    const sub = await subscribe({ retryWindowMinutes: 5 });
    const [id] = await enqueue(sub.id);
    // Waiting in the queue is not retrying.
    clock = T0 + 10 * MIN;
    script = [
      answer(429, { "retry-after": "180" }),
      answer(503, { "retry-after": "180" }),
      answer(200),
    ];
    await tick();
    clock += 3 * MIN;
    await tick();
    expect(calls).toHaveLength(2);
    const row = await read(id as bigint);
    expect(row.status).toBe("DEAD");
    clock += 12 * MIN;
    await tick();
    expect(calls).toHaveLength(2);
  });

  test("the subscription's number of attempts ends the retries, and a requeue starts both limits over", async () => {
    const sub = await subscribe({ maxAttempts: 2, retryWindowMinutes: 5 });
    const [id] = await enqueue(sub.id);
    script = [answer(500)];
    await tick();
    clock += 2 * MIN;
    await tick();
    expect((await read(id as bigint)).status).toBe("DEAD");
    clock += 60 * MIN;
    await requeueWebhookDelivery(ctx, id as bigint, appDb);
    await tick();
    expect((await read(id as bigint)).status).toBe("PENDING");
    expect(calls).toHaveLength(3);
  });

  test("five refusals in a row pause the subscription, and its events wait untouched", async () => {
    const sub = await subscribe();
    const other = await subscribe();
    await pause(sub.id);
    const [waiting] = await enqueue(sub.id);
    const [free] = await enqueue(other.id);
    script = [answer(200)];
    calls = [];
    clock = T0 + 15 * MIN - 1;
    await tick();
    expect(calls).toEqual([String(free)]);
    expect(await read(waiting as bigint)).toMatchObject({
      status: "PENDING",
      attempts: 0,
    });
    clock = T0 + 15 * MIN;
    await tick();
    expect((await read(waiting as bigint)).status).toBe("DELIVERED");
  });

  test("any other answer starts the count over, an attempt with no answer does not", async () => {
    for (const [between, sent] of [
      [answer(404), 1],
      [answer(500), 1],
      [new Error("ECONNRESET"), 0],
    ] as const) {
      const sub = await subscribe({ maxAttempts: 1 });
      script = [
        answer(401),
        answer(403),
        answer(401),
        answer(403),
        between as Response,
        answer(401),
        answer(200),
      ];
      for (let i = 0; i < 6; i++) {
        await enqueue(sub.id);
        await tick();
      }
      calls = [];
      await enqueue(sub.id);
      await tick();
      expect(calls).toHaveLength(sent);
    }
  });

  test("a backlog on a refused credential sends five requests, not the whole batch", async () => {
    const sub = await subscribe();
    const ids = await enqueue(sub.id, 20);
    script = [answer(401)];
    await tick();
    expect(calls).toHaveLength(5);
    const rows = await Promise.all(ids.map(read));
    expect(rows.filter((r) => r.status === "DEAD")).toHaveLength(5);
    expect(
      rows.filter((r) => r.status === "PENDING" && r.attempts === 0),
    ).toHaveLength(15);
  });

  test("after the pause one delivery goes first, and the rest follow its answer", async () => {
    for (const [status, sentAfter] of [
      [403, 0],
      [200, 2],
    ] as const) {
      clock = T0;
      const sub = await subscribe();
      await pause(sub.id);
      await enqueue(sub.id, 3);
      clock = T0 + 15 * MIN;
      calls = [];
      let release = (_: Response) => {};
      const held = new Promise<Response>((r) => {
        release = r;
      });
      script = [() => held, answer(200)];
      const first = tick();
      while (calls.length === 0) await Bun.sleep(5);
      await enqueue(sub.id);
      await tick();
      expect(calls).toHaveLength(1);
      release(answer(status));
      await first;
      const sent = calls.length;
      expect(sent - 1).toBe(sentAfter);
      clock += MIN;
      await tick();
      expect(calls.length - sent).toBe(status === 200 ? 1 : 0);
    }
  });

  test("a new URL, signing secret or header resumes at once, any other edit does not", async () => {
    const entry = await suDb.vaultEntry.create({
      data: { tenantId, name: "wh-new", secret: encryptJson("s-2") },
    });
    for (const [patch, sent] of [
      [{ url: outboundUrl("/moved") }, 1],
      [{ secretRef: `vault:${entry.id}` }, 1],
      [{ headers: [{ name: "x-key", value: "b" }] }, 1],
      [{ url: outboundUrl("/hook"), events: ["heartbeat"] }, 0],
    ] as const) {
      const sub = await subscribe();
      await pause(sub.id);
      await enqueue(sub.id);
      script = [answer(200)];
      calls = [];
      await updateWebhookSubscription(
        ctx,
        sub.id,
        patch as Parameters<typeof updateWebhookSubscription>[2],
        appDb,
      );
      await tick();
      expect({ patch, n: calls.length }).toEqual({ patch, n: sent });
    }
  });

  test("a new value behind the signing secret or a header resumes, a rename does not", async () => {
    const entry = await suDb.vaultEntry.create({
      data: { tenantId, name: "wh-rotated", secret: encryptJson("old") },
    });
    const ref = `vault:${entry.id}`;
    for (const [wiring, patch, sent] of [
      [{ secretRef: ref }, { value: "new-1" }, 1],
      [{ headers: [{ name: "x-key", secretRef: ref }] }, { value: "new-2" }, 1],
      [{ secretRef: ref }, { name: "wh-renamed" }, 0],
    ] as const) {
      const sub = await subscribe(wiring);
      await pause(sub.id);
      await enqueue(sub.id);
      script = [answer(200)];
      calls = [];
      await updateVaultEntry(ctx, entry.id, patch, appDb);
      await tick();
      expect({ patch, n: calls.length }).toEqual({ patch, n: sent });
    }
  });

  test("requeuing a dead delivery resumes the subscription and what was waiting", async () => {
    const sub = await subscribe();
    const dead = await pause(sub.id);
    const [waiting] = await enqueue(sub.id);
    script = [answer(200)];
    calls = [];
    await requeueWebhookDelivery(ctx, dead[0] as bigint, appDb);
    await tick();
    expect([...calls].sort()).toEqual(
      [String(dead[0]), String(waiting)].sort(),
    );
  });

  test("a refusal of a request sent before the credential changed does not count", async () => {
    const sub = await subscribe();
    await enqueue(sub.id, 5);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    script = [
      async () => {
        await gate;
        return answer(401);
      },
    ];
    const inFlight = tick();
    while (calls.length < 5) await Bun.sleep(5);
    await updateWebhookSubscription(
      ctx,
      sub.id,
      { url: outboundUrl("/fixed") },
      appDb,
    );
    release();
    await inFlight;
    script = [answer(200)];
    calls = [];
    await enqueue(sub.id);
    await tick();
    expect(calls).toHaveLength(1);
  });
});
