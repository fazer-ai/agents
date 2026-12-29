import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import { GOOGLE_CALENDAR_PROVIDER } from "@/modules/appointments/provider";
import {
  retireThreadRemindersSql,
  tombstoneRemindersSql,
} from "@/modules/appointments/reminders";
import { owedRowsSql, waitingResumesSql } from "@/modules/availability/resume";
import { forgetMediaFallbacksSql } from "@/modules/chatwoot/channel-failure";
import { listApprovals } from "@/modules/rag/service";
import {
  strandedInboundPlanner,
  sweepStrandedInbound,
} from "@/modules/webhooks/inbound/sweep";
import { dbProbeFailed } from "@/tests/db-gate";

// Which rows the reads and stamps by key prefix take, each seed one step away from being taken: the key
// finds the rows, and the kind, the status and the payload still decide. Their plans are in
// scoped-index-plans.test.ts.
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
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

let tenantId = 0n;

type Seed = Pick<Prisma.SchedulerJobCreateManyInput, "kind" | "dedupeKey"> &
  Partial<Prisma.SchedulerJobCreateManyInput>;

const seed = (rows: Seed[]) =>
  suDb.schedulerJob.createMany({
    data: rows.map((r) => ({ tenantId, runAt: new Date(), payload: {}, ...r })),
  });

const scoped = <T>(sql: Prisma.Sql): Promise<T[]> =>
  runScopedOn(appDb, { tenantId, userId: null, role: "TENANT_ADMIN" }, (db) =>
    db.$queryRaw<T[]>(sql),
  );

const stamp = (sql: Prisma.Sql) =>
  runScopedOn(appDb, { tenantId, userId: null, role: "TENANT_ADMIN" }, (db) =>
    db.$executeRaw(sql),
  );

const jobs = async () =>
  Object.fromEntries(
    (await suDb.schedulerJob.findMany({ where: { tenantId } })).map((j) => [
      j.dedupeKey,
      j,
    ]),
  );

describe.skipIf(!dbUp)("the reads and stamps by key prefix", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Key reads", slug: `key-reads-${process.pid}` },
    });
    tenantId = t.id;
  });
  beforeEach(async () => {
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });
  afterAll(async () => {
    if (tenantId) {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await suDb.tenant.delete({ where: { id: tenantId } });
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("the stranded inbound deliveries: the oldest first, a batch at a time, its planner settings gone after", async () => {
    const { id: integrationInstanceId } = await suDb.integrationInstance.create(
      {
        data: {
          tenantId,
          catalogType: "GENERIC",
          name: "inbound",
          enabled: true,
          config: {},
          inboundAuthStrategy: "NONE",
        },
        select: { id: true },
      },
    );
    const receivedAt = new Date(Date.now() - 3_600_000);
    await suDb.inboundDelivery.createMany({
      data: Array.from({ length: 205 }, (_, i) => ({
        tenantId,
        integrationInstanceId,
        dedupeKey: `d${i}`,
        receivedAt,
      })),
    });
    const ids = (
      await suDb.inboundDelivery.findMany({
        where: { tenantId },
        orderBy: { id: "asc" },
        select: { id: true },
      })
    ).map((r) => String(r.id));
    // Written again, so the oldest are last in the table.
    await suDb.inboundDelivery.updateMany({
      where: { id: { in: ids.slice(0, 100).map(BigInt) } },
      data: { processedAt: receivedAt },
    });

    const sent: string[] = [];
    const one = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl, max: 1 }),
      log: [{ emit: "event", level: "query" }],
    });
    one.$on("query", (e) => sent.push(e.query));
    const settings = () =>
      one.$queryRaw`
        SELECT name, setting FROM pg_settings
         WHERE name IN ('enable_seqscan', 'jit') ORDER BY name`;
    try {
      const before = await settings();
      expect(await sweepStrandedInbound({ tenantId, base: one })).toEqual({
        armed: 200,
      });
      expect(await settings()).toEqual(before);
    } finally {
      await one.$disconnect();
    }
    const read = sent.findIndex((q) => q.includes("FROM inbound_deliveries"));
    expect(sent[read - 1]).toBe(strandedInboundPlanner.sql);
    const armed = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "INBOUND_REDISPATCH" },
      select: { payload: true },
    });
    expect(
      new Set(
        armed.map((j) => (j.payload as { deliveryId: string }).deliveryId),
      ),
    ).toEqual(new Set(ids.slice(0, 200)));
  });

  test("opening the approval queue: no JIT for the release, and the setting gone after", async () => {
    const sent: string[] = [];
    const one = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl, max: 1 }),
      log: [{ emit: "event", level: "query" }],
    });
    one.$on("query", (e) => sent.push(e.query));
    const jit = async () =>
      (await one.$queryRaw<{ jit: string }[]>`SHOW jit`)[0]?.jit;
    try {
      // The suite connects with JIT off.
      await one.$executeRaw`SET jit = on`;
      await listApprovals(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        "pending",
        one,
      );
      expect(await jit()).toBe("on");
    } finally {
      await one.$disconnect();
    }
    const release = sent.findIndex((q) => q.includes("SET status = 'PENDING'"));
    expect(sent[release - 1]).toBe("SELECT set_config('jit', 'off', true)");
  });

  const RESUME = "RESUME_AT_OPENING" as const;

  test("owed a conversation: the three keys, waiting or running", async () => {
    const p = (n: string) => ({ payload: { n } });
    await seed([
      { kind: RESUME, dedupeKey: "resume:a", ...p("waiting") },
      { kind: RESUME, dedupeKey: "resume:b", status: "CLAIMED", ...p("runs") },
      { kind: RESUME, dedupeKey: "open:a", ...p("team") },
      { kind: RESUME, dedupeKey: "lost:a", ...p("lost") },
      { kind: RESUME, dedupeKey: "resume:c", status: "DONE", ...p("done") },
      { kind: RESUME, dedupeKey: "resume:d", status: "DEAD", ...p("dead") },
      { kind: "FOLLOWUP", dedupeKey: "resume:e", ...p("another kind") },
    ]);
    const rows = await scoped<{ payload: { n: string } }>(owedRowsSql());
    expect(rows.map((r) => r.payload.n).sort()).toEqual([
      "lost",
      "runs",
      "team",
      "waiting",
    ]);
  });

  test("waiting for an opening: of these agents, not in backoff, not for the team", async () => {
    const of = (agentId: string) => ({ payload: { agentId } });
    await seed([
      { kind: RESUME, dedupeKey: "resume:a", ...of("1") },
      { kind: RESUME, dedupeKey: "resume:b", ...of("2") },
      { kind: RESUME, dedupeKey: "resume:c", ...of("3") },
      { kind: RESUME, dedupeKey: "resume:d", lastError: "x", ...of("1") },
      { kind: RESUME, dedupeKey: "resume:e", status: "CLAIMED", ...of("1") },
      { kind: RESUME, dedupeKey: "open:a", ...of("1") },
    ]);
    const rows = await scoped<{ payload: { agentId: string } }>(
      waitingResumesSql([1n, 2n]),
    );
    expect(rows.map((r) => r.payload.agentId).sort()).toEqual(["1", "2"]);
  });

  const REMINDER = "APPOINTMENT_REMINDER" as const;

  test("an event's reminders, and not those of an event whose id begins alike", async () => {
    // `_` is any character in a LIKE.
    await seed([
      { kind: REMINDER, dedupeKey: "reminder:ev_1:24", status: "DONE" },
      { kind: REMINDER, dedupeKey: "reminder:ev_1:1" },
      { kind: REMINDER, dedupeKey: "reminder:ev_12:1" },
      { kind: REMINDER, dedupeKey: "reminder:evx1:1" },
      { kind: "FOLLOWUP", dedupeKey: "reminder:ev_1:2" },
    ]);
    await stamp(
      tombstoneRemindersSql(tenantId, GOOGLE_CALENDAR_PROVIDER, "ev_1", true),
    );
    const after = await jobs();
    const stamped = Object.values(after).filter(
      (j) => (j.payload as { cancelledAt?: string }).cancelledAt,
    );
    expect(stamped.map((j) => j.dedupeKey).sort()).toEqual([
      "reminder:ev_1:1",
      "reminder:ev_1:24",
    ]);
    expect(stamped.map((j) => j.claimSeq)).toEqual([1, 1]);
  });

  test("a conversation's reminders, and not another's", async () => {
    await seed([
      { kind: REMINDER, dedupeKey: "reminder:a:1", payload: { threadId: "t" } },
      { kind: REMINDER, dedupeKey: "reminder:b:1", payload: { threadId: "u" } },
      {
        kind: "FOLLOWUP",
        dedupeKey: "reminder:c:1",
        payload: { threadId: "t" },
      },
    ]);
    expect(await stamp(retireThreadRemindersSql(tenantId, "t"))).toBe(1);
    const after = await jobs();
    expect(after["reminder:a:1"]?.status).toBe("DONE");
    expect(after["reminder:b:1"]?.status).toBe("PENDING");
    expect(after["reminder:c:1"]?.status).toBe("PENDING");
  });

  test("a conversation's media fallbacks: the waiting ones retired, the text of all of them cleared", async () => {
    const MEDIA = "MEDIA_TEXT_FALLBACK" as const;
    const row = (dedupeKey: string, conversationId: number): Seed => ({
      kind: MEDIA,
      dedupeKey,
      payload: { conversationId },
      payloadSecret: "x",
    });
    await seed([
      row("msg:1:10", 5),
      { ...row("msg:1:11", 5), status: "DEAD" },
      { ...row("msg:1:14", 5), status: "CLAIMED" },
      row("msg:1:12", 6),
      row("msg:12:10", 5),
      { ...row("msg:1:13", 5), kind: "FOLLOWUP" },
    ]);
    await stamp(forgetMediaFallbacksSql("retire", 1n, 5));
    await stamp(forgetMediaFallbacksSql("clear", 1n, 5));
    const after = Object.values(await jobs()).map(
      (j) => `${j.dedupeKey} ${j.status} ${j.payloadSecret ?? "cleared"}`,
    );
    expect(after.sort()).toEqual([
      "msg:12:10 PENDING x",
      "msg:1:10 DONE cleared",
      "msg:1:11 DEAD cleared",
      "msg:1:12 PENDING x",
      "msg:1:13 PENDING x",
      "msg:1:14 CLAIMED cleared",
    ]);
  });
});
