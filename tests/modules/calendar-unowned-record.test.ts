import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  legacyConflicts,
  ownedAppointments,
  recordAppointment,
} from "@/modules/appointments/record";
import {
  HOUSE_CALENDAR as A,
  at,
  calendarSuite,
  listedIds,
  said,
} from "../utils/calendar-suite";
import { seedChatwootInstance } from "../utils/chatwoot";

// A release from before `contact_id` books while the deploy (or a rollback) goes on, so its record names
// no contact. An integration added later, not switched, has to find it all the same: the first read by
// the customer of that conversation fills it.

const s = await calendarSuite();
const caller = {
  credentialRef: "vault:1",
  googleAccount: "clinica@example.com",
};
let instanceId = 0n;
let otherTenant = 0n;
let seq = 0;

describe.skipIf(!s.dbUp)("a booking whose record names no contact", () => {
  beforeAll(async () => {
    await s.start("gcal-unowned");
    instanceId = (
      await seedChatwootInstance(s.su, {
        tenantId: s.tenantId(),
        accountId: 9_310_000 + (process.pid % 1000),
      })
    ).id;
    otherTenant = (
      await s.su.tenant.create({
        data: { name: "other", slug: `gcal-unowned-o-${process.pid}` },
      })
    ).id;
  });
  afterAll(async () => {
    if (otherTenant)
      await s.su.tenant.delete({ where: { id: otherTenant } }).catch(() => {});
    await s.stop();
  });

  const contact = async () =>
    (
      await s.su.contact.create({
        data: {
          tenantId: s.tenantId(),
          chatwootInstanceId: instanceId,
          chatwootContactId: 950_000 + ++seq,
        },
        select: { id: true },
      })
    ).id;
  async function conversation(
    contactId: bigint | null,
    tenantId = s.tenantId(),
  ) {
    const conv = 870_000 + ++seq;
    await s.su.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: conv,
        contactId,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${conv}`,
      },
    });
    return `${s.tenantId()}:${instanceId}:${conv}`;
  }
  // Booked on A by the earlier release, with the event in Google.
  async function booked(
    h: ReturnType<typeof s.harness>,
    threadId: string,
    contactId: bigint | null = null,
    hour = "10:00",
  ) {
    const id = `unowned${s.tenantId()}x${++seq}`;
    h.fake.addEvent({
      id,
      calendarId: A,
      summary: "Consulta",
      start: at(hour),
      end: at(hour.replace(":00", ":30")),
    });
    await recordAppointment({
      tenantId: s.tenantId(),
      threadId,
      externalId: id,
      startISO: at(hour),
      summary: "Consulta",
      calendarId: A,
      contactId,
      base: s.app,
    });
    return id;
  }
  const call = async (
    h: ReturnType<typeof s.harness>,
    name: string,
    args: Record<string, unknown> = {},
  ) =>
    said(
      await h
        .tool(name, { calendarIds: [A], timeZone: "America/Sao_Paulo" })
        .invoke({ calendarId: A, ...args }),
    );
  const list = async (h: ReturnType<typeof s.harness>) =>
    listedIds(
      await call(h, "calendar_list_events", {
        timeMin: at("00:00"),
        timeMax: at("23:00"),
      }),
    );
  const owner = async (id: string) => (await s.row(id))?.contactId ?? null;

  test("its customer lists, confirms, moves and cancels it, each as the first call", async () => {
    const out: unknown[] = [];
    for (const [name, args] of [
      ["calendar_list_events", null],
      ["calendar_confirm_appointment", {}],
      ["calendar_update_event", { start: at("14:00"), end: at("14:30") }],
      ["calendar_cancel_event", {}],
    ] as const) {
      const who = await contact();
      const h = s.harness(who);
      const id = await booked(h, await conversation(who));
      const writes = h.fake.callsTo("update_event").length;
      if (args) await call(h, name, { eventId: id, ...args });
      else expect(await list(h)).toEqual([id]);
      out.push([
        name,
        (await owner(id)) === who,
        (await s.row(id))?.standing,
        args === null || h.fake.callsTo("update_event").length > writes
          ? "acted"
          : (await s.su.appointment.findFirst({ where: { externalId: id } }))
                ?.confirmedAt
            ? "acted"
            : "nothing",
      ]);
    }
    expect(out).toEqual([
      ["calendar_list_events", true, true, "acted"],
      ["calendar_confirm_appointment", true, true, "acted"],
      ["calendar_update_event", true, true, "acted"],
      ["calendar_cancel_event", true, false, "acted"],
    ]);
  });

  test("Google asking for approval is told as such, not as someone else's appointment", async () => {
    const who = await contact();
    const h = s.harness(who);
    const id = await booked(h, await conversation(who));
    h.fake.refuse = (tool) => (tool === "update_event" ? "approval" : null);
    const refused = await call(h, "calendar_cancel_event", { eventId: id });
    const foreign = await call(
      s.harness(await contact(), h.fake),
      "calendar_cancel_event",
      { eventId: id },
    );
    expect(h.fake.callsTo("update_event").length).toBe(1);
    expect(refused).not.toBe(foreign);
    expect((await s.row(id))?.standing).toBe(true);
  });

  test("one a /reset closed is found and reopened by its customer", async () => {
    const who = await contact();
    const h = s.harness(who);
    const id = await booked(h, await conversation(who));
    const closedAt = new Date("2026-12-01T12:00:00Z");
    await s.su.appointment.updateMany({
      where: { externalId: id },
      data: { cancelledAt: closedAt, legacyResetAt: closedAt },
    });
    expect(await list(h)).toEqual([id]);
    expect(await s.row(id)).toMatchObject({ standing: true, contactId: who });
  });

  test("one of its customer at the same start holds back the reopening of another", async () => {
    const who = await contact();
    const h = s.harness(who);
    const thread = await conversation(who);
    const closed = await booked(h, thread);
    const standing = await booked(h, thread);
    const closedAt = new Date("2026-12-01T12:00:00Z");
    await s.su.appointment.updateMany({
      where: { externalId: closed },
      data: { cancelledAt: closedAt, legacyResetAt: closedAt },
    });
    expect(await list(h)).toEqual([standing]);
    const found = await legacyConflicts(
      s.tenantId(),
      closed,
      caller,
      [A],
      s.app,
    );
    expect(found.readable.map((r) => r.externalId)).toEqual([standing]);
  });

  test("another customer never sees it, and does not take it", async () => {
    const who = await contact();
    const h = s.harness(who);
    const id = await booked(h, await conversation(who));
    const other = await contact();
    await conversation(other);
    const o = s.harness(other, h.fake);
    expect(await list(o)).toEqual([]);
    await call(o, "calendar_cancel_event", { eventId: id });
    expect(h.fake.callsTo("update_event")).toEqual([]);
    expect([await owner(id), (await s.row(id))?.standing]).toEqual([
      null,
      true,
    ]);
  });

  test("with another record of that conversation in someone else's name, nobody sees it", async () => {
    const [who, other] = [await contact(), await contact()];
    const h = s.harness(who);
    const thread = await conversation(who);
    const theirs = await booked(h, thread, other, "09:00");
    const id = await booked(h, thread);
    expect([
      await list(h),
      await list(s.harness(other, h.fake)),
      await owner(id),
    ]).toEqual([[], [theirs], null]);
  });

  test("the standing records are filled by their own read, whatever was read before", async () => {
    const who = await contact();
    const h = s.harness(who);
    const id = await booked(h, await conversation(who));
    const rows = await ownedAppointments(
      s.tenantId(),
      who,
      [A],
      false,
      caller,
      s.app,
    );
    expect(rows.map((r) => r.externalId)).toEqual([id]);
  });

  test("with no conversation, one with no contact, or one of another tenant, it stays unnamed", async () => {
    const who = await contact();
    const h = s.harness(who);
    await conversation(who);
    const ids = [
      await booked(h, `${s.tenantId()}:${instanceId}:869999`),
      await booked(h, await conversation(null)),
      await booked(h, await conversation(who, otherTenant)),
      await booked(h, "not-a-thread"),
    ];
    expect(await list(h)).toEqual([]);
    expect(await Promise.all(ids.map(owner))).toEqual([null, null, null, null]);
  });

  test("reads at the same time all find it, and one already named keeps its contact", async () => {
    const who = await contact();
    const h = s.harness(who);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++)
      ids.push(await booked(h, await conversation(who), null, `1${i}:00`));
    const before = await booked(h, await conversation(await contact()), 7n);
    const lists = await Promise.all(Array.from({ length: 8 }, () => list(h)));
    expect(lists.map((l) => [...l].sort())).toEqual(
      Array.from({ length: 8 }, () => [...ids].sort()),
    );
    expect(await owner(before)).toBe(7n);
  });
});
