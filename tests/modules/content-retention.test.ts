import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Prisma } from "@/../generated/prisma/client";
import { PrismaClient } from "@/../generated/prisma/client";
import { maskPhones } from "@/lib/phone-mask";
import type { TenantContext } from "@/lib/tenancy";
import { sweepFlowlog } from "@/modules/flowlog/retention";
import {
  createIntegrationInstance,
  updateIntegrationInstance,
} from "@/modules/integrations/service";
import { receiveProactive } from "@/modules/proactive-messages/dispatch";
import { publicFailureReason } from "@/modules/proactive-messages/failure-reason";
import { dispatchDto } from "@/modules/proactive-messages/service";
import { requeueWebhookDelivery } from "@/modules/webhooks/outbound/deliveries";
import { dbProbeFailed } from "@/tests/db-gate";

// The content retention of events (docs/logs.md, "Content retention"), against the real database as
// the app role, through the sweep that runs it.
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

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const daysAhead = (n: number) => new Date(Date.now() + n * DAY);
const BODY = { to: { phone: "+5511998765432" }, data: { name: "Ana" } };
const SENTENCE = "(#131026) +55 (11) 99876-5432 is not reachable";

let tenantId = 0n;
let ctx: TenantContext;
let seq = 0;

const sweep = () => sweepFlowlog(appDb, tenantId, { pauseMs: 0 });

const integration = (contentRetentionDays: number | null) =>
  suDb.integrationInstance.create({
    data: {
      tenantId,
      catalogType: "GENERIC",
      name: `i-${++seq}`,
      contentRetentionDays,
    },
  });

const inbound = (
  integrationInstanceId: bigint,
  age: number,
  data: Partial<Prisma.InboundDeliveryUncheckedCreateInput> = {},
) =>
  suDb.inboundDelivery.create({
    data: {
      tenantId,
      integrationInstanceId,
      dedupeKey: `d-${++seq}`,
      payload: BODY,
      status: "PROCESSED",
      receivedAt: daysAgo(age),
      ...data,
    },
  });

const dispatchOf = (
  row: { id: bigint; integrationInstanceId: bigint },
  age: number,
  data: Partial<Prisma.ProactiveDispatchUncheckedCreateInput> = {},
) =>
  suDb.proactiveDispatch.create({
    data: {
      tenantId,
      integrationInstanceId: row.integrationInstanceId,
      definitionKey: "k",
      eventId: `e-${++seq}`,
      inboundDeliveryId: row.id,
      status: "sent",
      createdAt: daysAgo(age),
      ...data,
    },
  });

const payloadOf = async (id: bigint) =>
  (await suDb.inboundDelivery.findUniqueOrThrow({ where: { id } })).payload;

const subscription = (contentRetentionDays: number | null) =>
  suDb.webhookSubscription.create({
    data: {
      tenantId,
      url: "https://example.com/hook",
      events: ["conversation.handoff"],
      contentRetentionDays,
    },
  });

const outbound = (
  subscriptionId: bigint,
  age: number,
  status: "PENDING" | "SENDING" | "DELIVERED" | "DEAD",
) =>
  suDb.outboundWebhookDelivery.create({
    data: {
      tenantId,
      subscriptionId,
      event: "conversation.handoff",
      payload: BODY,
      status,
      createdAt: daysAgo(age),
    },
  });

const sentPayload = async (id: bigint) =>
  (await suDb.outboundWebhookDelivery.findUniqueOrThrow({ where: { id } }))
    .payload;

describe.skipIf(!dbUp)("content retention", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "retention", slug: `retention-${Date.now()}` },
    });
    tenantId = t.id;
    ctx = { tenantId, userId: null, role: "TENANT_ADMIN" };
  });
  beforeEach(async () => {
    await suDb.integrationInstance.deleteMany({ where: { tenantId } });
    await suDb.webhookSubscription.deleteMany({ where: { tenantId } });
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });
  afterAll(async () => {
    await suDb.tenant.delete({ where: { id: tenantId } });
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("each integration clears at its own period, and one without a period never does", async () => {
    const [week, month, off] = await Promise.all([
      integration(7),
      integration(30),
      integration(null),
    ]);
    const old = await inbound(week.id, 15);
    const recent = await inbound(week.id, 6);
    const kept = await inbound(month.id, 15);
    const never = await inbound(off.id, 4000);
    await sweep();
    expect(await payloadOf(old.id)).toEqual({});
    expect(await payloadOf(recent.id)).toEqual(BODY);
    expect(await payloadOf(kept.id)).toEqual(BODY);
    expect(await payloadOf(never.id)).toEqual(BODY);
  });

  test("a delivery still being processed keeps its payload, however old", async () => {
    const i = await integration(1);
    const pending = await inbound(i.id, 90, { status: "PENDING" });
    const processing = await inbound(i.id, 90, { status: "PROCESSING" });
    const failed = await inbound(i.id, 90, { status: "FAILED" });
    await sweep();
    expect(await payloadOf(pending.id)).toEqual(BODY);
    expect(await payloadOf(processing.id)).toEqual(BODY);
    expect(await payloadOf(failed.id)).toEqual({});
  });

  test("an open answer window holds the data and what the dispatch left, and its end releases both", async () => {
    const i = await integration(1);
    const row = await inbound(i.id, 3);
    const d = await dispatchOf(row, 3, {
      answerUntil: daysAhead(4),
      recordSecret: "enc",
    });
    await sweep();
    expect(await payloadOf(row.id)).toEqual(BODY);
    const before = await suDb.proactiveDispatch.findUniqueOrThrow({
      where: { id: d.id },
    });
    expect(before.recordSecret).toBe("enc");

    await suDb.proactiveDispatch.update({
      where: { id: d.id },
      data: { answerUntil: daysAgo(1) },
    });
    await sweep();
    expect(await payloadOf(row.id)).toEqual({});
    const after = await suDb.proactiveDispatch.findUniqueOrThrow({
      where: { id: d.id },
    });
    expect(after.recordSecret).toBeNull();
  });

  test("a window that closed a moment ago still holds the data a tap may be reading", async () => {
    const i = await integration(1);
    const row = await inbound(i.id, 3);
    await dispatchOf(row, 3, { answerUntil: new Date(Date.now() - 60_000) });
    await sweep();
    expect(await payloadOf(row.id)).toEqual(BODY);
  });

  test("a send nobody confirmed is held for the window it was sent with, and with none written for the longest one", async () => {
    const i = await integration(1);
    const unconfirmed = async (
      age: number,
      answerUntil: Date | null,
      sentAge = age,
    ) => {
      const row = await inbound(i.id, age);
      await dispatchOf(row, age, {
        updatedAt: daysAgo(sentAge),
        status: "failed",
        reason: "send_unconfirmed",
        recordSecret: "enc",
        answerUntil,
      });
      return row.id;
    };
    const open = await unconfirmed(3, daysAhead(4));
    const closed = await unconfirmed(3, daysAgo(1));
    const unwritten = await unconfirmed(29, null);
    const longGone = await unconfirmed(31, null);
    const sentLate = await unconfirmed(32, null, 29);
    await sweep();
    expect(await payloadOf(open)).toEqual(BODY);
    expect(await payloadOf(closed)).toEqual({});
    expect(await payloadOf(unwritten)).toEqual(BODY);
    expect(await payloadOf(longGone)).toEqual({});
    expect(await payloadOf(sentLate)).toEqual(BODY);
  });

  test("a dispatch whose delivery is still to be run again keeps its send record, and gives it up once finished", async () => {
    const i = await integration(1);
    const row = await inbound(i.id, 40, { status: "PROCESSING" });
    const d = await dispatchOf(row, 40, {
      status: "sending",
      recordSecret: "enc",
      answerUntil: daysAgo(10),
    });
    const record = async () =>
      (await suDb.proactiveDispatch.findUniqueOrThrow({ where: { id: d.id } }))
        .recordSecret;
    await sweep();
    expect(await record()).toBe("enc");
    await suDb.inboundDelivery.update({
      where: { id: row.id },
      data: { status: "PROCESSED" },
    });
    await sweep();
    expect(await record()).toBeNull();
  });

  test("what a dispatch and its taps left is cleared, a late write included", async () => {
    const i = await integration(7);
    const d = await dispatchOf(await inbound(i.id, 15), 15, {
      status: "failed",
      reason: SENTENCE,
    });
    const tap = await suDb.proactiveTap.create({
      data: {
        tenantId,
        dispatchId: d.id,
        chatwootInstanceId: 1n,
        chatwootMessageId: ++seq,
        optionIndex: 0,
        optionText: "Yes",
        behavior: "action",
        outcome: "succeeded",
        detail: "Ana, 11998765432",
        replyText: "Thanks, Ana",
        answerText: "Thanks, Ana",
      },
    });
    const read = async () => ({
      reason: (
        await suDb.proactiveDispatch.findUniqueOrThrow({ where: { id: d.id } })
      ).reason,
      ...(await suDb.proactiveTap.findUniqueOrThrow({
        where: { id: tap.id },
        select: { detail: true, replyText: true, answerText: true },
      })),
    });
    const cleared = {
      reason: "channel_error:131026",
      detail: null,
      replyText: null,
      answerText: null,
    };
    await sweep();
    expect(await read()).toEqual(cleared);

    await suDb.proactiveTap.update({
      where: { id: tap.id },
      data: { detail: "written after the pass" },
    });
    await sweep();
    expect(await read()).toEqual(cleared);
  });

  test("a replay of a cleared event answers duplicate and records nothing new", async () => {
    const i = await integration(7);
    const row = await inbound(i.id, 15);
    const d = await dispatchOf(row, 15, { answerUntil: daysAgo(8) });
    await sweep();
    expect(await payloadOf(row.id)).toEqual({});
    let persisted = 0;
    const receipt = await receiveProactive({
      tenantId,
      integrationInstanceId: i.id,
      body: {
        kind: "proactive_message",
        event_id: d.eventId,
        message: "k",
        ...BODY,
      },
      persistDelivery: async () => {
        persisted++;
        return { id: 0n, duplicate: false };
      },
      base: appDb,
    });
    expect(receipt.outcome).toBe("duplicate");
    expect(persisted).toBe(0);
  });

  test("the external system reads the public reason, the console the sentence with the number masked", async () => {
    const i = await integration(null);
    const d = await dispatchOf(await inbound(i.id, 0), 0, {
      status: "failed",
      reason: SENTENCE,
    });
    const receipt = await receiveProactive({
      tenantId,
      integrationInstanceId: i.id,
      body: { kind: "proactive_message.status", event_id: d.eventId },
      persistDelivery: async () => ({ id: 0n, duplicate: false }),
      base: appDb,
    });
    if (receipt.outcome !== "status") throw new Error(receipt.outcome);
    expect(receipt.dispatch?.reason).toBe("channel_error:131026");
    expect(dispatchDto(d).reason).toBe("(#131026) ••••5432 is not reachable");
  });

  test("a finished outbound delivery clears at its subscription's period, one still to go never does", async () => {
    const [week, month, off] = await Promise.all([
      subscription(7),
      subscription(30),
      subscription(null),
    ]);
    const rows = {
      delivered: await outbound(week.id, 15, "DELIVERED"),
      dead: await outbound(week.id, 15, "DEAD"),
      pending: await outbound(week.id, 15, "PENDING"),
      sending: await outbound(week.id, 15, "SENDING"),
      month: await outbound(month.id, 15, "DELIVERED"),
      off: await outbound(off.id, 4000, "DELIVERED"),
    };
    await sweep();
    expect(await sentPayload(rows.delivered.id)).toEqual({});
    expect(await sentPayload(rows.dead.id)).toEqual({});
    for (const kept of [rows.pending, rows.sending, rows.month, rows.off])
      expect(await sentPayload(kept.id)).toEqual(BODY);
  });

  test("a cleared delivery cannot be requeued and says why; one still whole can", async () => {
    const s = await subscription(7);
    const old = await outbound(s.id, 15, "DEAD");
    const recent = await outbound(s.id, 2, "DEAD");
    await sweep();
    await expect(requeueWebhookDelivery(ctx, old.id, appDb)).rejects.toThrow(
      "cleared by the retention period",
    );
    const after = await suDb.outboundWebhookDelivery.findUniqueOrThrow({
      where: { id: old.id },
    });
    expect(after.status).toBe("DEAD");
    // What a release from before the retention does to requeue: the status alone.
    for (const status of ["PENDING", "SENDING"] as const)
      await expect(
        (async () =>
          await suDb.outboundWebhookDelivery.update({
            where: { id: old.id },
            data: { status },
          }))(),
      ).rejects.toThrow("cleared_is_final");
    const again = await requeueWebhookDelivery(ctx, recent.id, appDb);
    expect(again.status).toBe("PENDING");
    expect(await sentPayload(recent.id)).toEqual(BODY);
  });

  test("a delivery requeued while the pass picks it keeps its payload", async () => {
    const s = await subscription(7);
    const row = await outbound(s.id, 15, "DEAD");
    let running: Promise<unknown> = Promise.resolve();
    await suDb.$transaction(async (db) => {
      await db.outboundWebhookDelivery.update({
        where: { id: row.id },
        data: { status: "PENDING" },
      });
      running = sweep();
      // The pass read the row as DEAD and now waits for this transaction's lock on it.
      for (let blocked = false; !blocked; ) {
        const [r] = await suDb.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE '%outbound_webhook_deliveries SET payload%'`;
        blocked = (r?.n ?? 0) > 0;
      }
    });
    await running;
    expect(await sentPayload(row.id)).toEqual(BODY);
  });

  test("a delivery requeued under the pass does not end it with others left", async () => {
    const s = await subscription(7);
    const requeued = await outbound(s.id, 15, "DEAD");
    const others = [
      await outbound(s.id, 15, "DEAD"),
      await outbound(s.id, 15, "DEAD"),
    ];
    let running: Promise<unknown> = Promise.resolve();
    await suDb.$transaction(async (db) => {
      await db.outboundWebhookDelivery.update({
        where: { id: requeued.id },
        data: { status: "PENDING" },
      });
      running = sweepFlowlog(appDb, tenantId, { pauseMs: 0, batchRows: 1 });
      for (let blocked = false; !blocked; ) {
        const [r] = await suDb.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE '%outbound_webhook_deliveries SET payload%'`;
        blocked = (r?.n ?? 0) > 0;
      }
    });
    await running;
    expect(await sentPayload(requeued.id)).toEqual(BODY);
    for (const o of others) expect(await sentPayload(o.id)).toEqual({});
  });

  test("setting a period arms the sweep of a workspace created since the boot", async () => {
    const sweeps = () =>
      suDb.schedulerJob.count({ where: { tenantId, kind: "FLOWLOG_SWEEP" } });
    const { id } = await createIntegrationInstance(
      ctx,
      { catalogType: "GENERIC", name: `i-${++seq}` },
      appDb,
    );
    expect(await sweeps()).toBe(0);
    const on = await updateIntegrationInstance(
      ctx,
      id,
      { contentRetentionDays: 7 },
      appDb,
    );
    expect(on.contentRetentionDays).toBe(7);
    expect(await sweeps()).toBe(1);

    // Saving the form again leaves the run that is waiting where it is.
    const soon = new Date(Date.now() + 30_000);
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "FLOWLOG_SWEEP" },
      data: { runAt: soon },
    });
    await updateIntegrationInstance(
      ctx,
      id,
      { contentRetentionDays: 7 },
      appDb,
    );
    const waiting = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "FLOWLOG_SWEEP" },
    });
    expect(waiting.runAt).toEqual(soon);
    // The daily run of a workspace that was already sweeping is brought forward.
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "FLOWLOG_SWEEP" },
      data: { runAt: daysAhead(1) },
    });
    await updateIntegrationInstance(
      ctx,
      id,
      { contentRetentionDays: 7 },
      appDb,
    );
    const forward = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "FLOWLOG_SWEEP" },
    });
    expect(forward.runAt.getTime()).toBeLessThan(Date.now() + 3_600_000);
    const off = await updateIntegrationInstance(
      ctx,
      id,
      { contentRetentionDays: null },
      appDb,
    );
    expect(off.contentRetentionDays).toBeNull();
    await expect(
      updateIntegrationInstance(ctx, id, { contentRetentionDays: 0 }, appDb),
    ).rejects.toThrow("contentRetentionDays");
  });
});

describe("what leaves the platform about a failure", () => {
  test("a reason already public stays as it is", () => {
    for (const r of [
      "channel_error:131026",
      "send_unconfirmed",
      "missing_field: name",
      "template_unusable",
    ])
      expect(publicFailureReason(r)).toBe(r);
  });

  test("a phone number at the head of the sentence is no error code", () => {
    for (const s of [
      "5511998765432 is not registered",
      "(#5511998765432) is not registered",
      "99876-5432 is not registered",
      "11 99876-5432 is not registered",
      "channel_error:5511998765432",
    ])
      expect(publicFailureReason(s)).toBe("channel_error");
    for (const s of ["131026: undeliverable", "(#131026) x", "131026"])
      expect(publicFailureReason(s)).toBe("channel_error:131026");
  });

  test("a phone number is masked in any spelling, and a code or a date is not", () => {
    expect(maskPhones("to +5511998765432 now")).toBe("to ••••5432 now");
    expect(maskPhones("to +55 (11) 99876-5432.")).toBe("to ••••5432.");
    expect(maskPhones("(11) 99876-5432 failed")).toBe("••••5432 failed");
    expect(maskPhones("131026 at 2026-12-22 14:30")).toBe(
      "131026 at 2026-12-22 14:30",
    );
    expect(maskPhones("2026-12-22 5511998765432")).toBe("2026-12-22 ••••5432");
    expect(maskPhones("(#131026) 5511998765432 failed")).toBe(
      "(#131026) ••••5432 failed",
    );
  });
});
