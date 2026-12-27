import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  nextToRead,
  ownedAppointments,
  recordAppointment,
  setAppointmentsEnded,
  settleLegacyClosedAppointment,
} from "@/modules/appointments/record";
import {
  HOUSE_CALENDAR as A,
  at,
  ROOM_CALENDAR as B,
  calendarSuite,
  listedIds,
  said,
} from "../utils/calendar-suite";
import type { CalendarHarness } from "../utils/calendar-toolpack-harness";

// A standing booking is looked for until Google confirms that its event ended or is gone (`ended_at`),
// not until its start passes: the team may have moved it to next month, or to another calendar. What
// this costs, and that nobody waits forever, is here. That none is lost is in
// calendar-event-product.test.ts.

const s = await calendarSuite();
const DAY = 86_400_000;
const inDays = (n: number, minutes = 0) =>
  new Date(Date.now() + n * DAY + minutes * 60_000).toISOString();
const LEFT = "could not be checked with Google Calendar yet";
const caller = {
  credentialRef: "vault:1",
  googleAccount: "clinica@example.com",
};

describe.skipIf(!s.dbUp)("a booking whose start has passed", () => {
  beforeAll(() => s.start("gcal-ended"));
  afterAll(() => s.stop());

  // Booked on A `days` ago, as a record nothing touched since.
  async function booked(
    h: CalendarHarness,
    key: string,
    days: number,
    event: { on: string; start: string } | null,
    over: { calendarId?: string; googleAccount?: string | null } = {},
  ) {
    const id = `ended${s.tenantId()}x${h.contactDbId}x${key}`;
    if (event)
      h.fake.addEvent({
        id,
        calendarId: event.on,
        start: event.start,
        end: new Date(Date.parse(event.start) + 1_800_000).toISOString(),
      });
    await recordAppointment({
      tenantId: s.tenantId(),
      threadId: h.threadId,
      externalId: id,
      startISO: inDays(-days),
      summary: "Consulta",
      calendarId: A,
      contactId: h.contactDbId,
      credentialRef: "vault:1",
      googleAccount: "clinica@example.com",
      googlePath: "mcp",
      base: s.app,
      ...over,
    });
    await s.su
      .$executeRaw`UPDATE appointments SET updated_at = start_at - interval '1 day' WHERE external_id = ${id}`;
    return id;
  }
  async function list(
    h: CalendarHarness,
    calendarId: string,
    config: Record<string, unknown> = { calendarIds: [A, B] },
  ) {
    const before = h.fake.callsTo("get_event").length;
    const out = said(
      await h.tool("calendar_list_events", config).invoke({ calendarId }),
    );
    return {
      out,
      read: h.fake
        .callsTo("get_event")
        .slice(before)
        .map((c) => String(c.args.eventId)),
    };
  }
  const endedAt = async (id: string) =>
    (await s.su.appointment.findFirst({ where: { externalId: id } }))?.endedAt;

  test("thirty-five bookings kept long ago are read ten at a time, the latest first, and then never again", async () => {
    const h = s.harness(1n);
    const ids: string[] = [];
    for (let i = 0; i < 35; i++)
      ids.push(
        await booked(h, `${i}`, 100 + i, { on: A, start: inDays(-100 - i) }),
      );
    const lists = [];
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { out, read } = await list(h, B);
      lists.push([read.length, out.includes(LEFT), listedIds(out).length]);
      order.push(...read.sort((a, b) => ids.indexOf(a) - ids.indexOf(b)));
    }
    expect(lists).toEqual([
      [10, true, 0],
      [10, true, 0],
      [10, true, 0],
      [5, false, 0],
      [0, false, 0],
    ]);
    expect(order).toEqual(ids);
  });

  test("the list of the calendar it was booked on confirms it with the read it already made", async () => {
    const h = s.harness(2n);
    const id = await booked(h, "0", 100, { on: A, start: inDays(-100) });
    expect((await list(h, A)).read).toEqual([id]);
    expect(await endedAt(id)).toBeInstanceOf(Date);
    expect((await list(h, B)).read).toEqual([]);
  });

  test("one moved to next month is listed or told on every list, on either calendar", async () => {
    for (const [i, on] of [A, B].entries()) {
      const h = s.harness(BigInt(3 + i));
      const id = await booked(h, "0", 100, { on, start: inDays(30) });
      for (let n = 0; n < 2; n++)
        expect(listedIds((await list(h, on)).out)).toEqual([id]);
      expect(await endedAt(id)).toBeNull();
    }
  });

  test("one the team moves ahead after it was confirmed is looked for again once its own calendar shows it", async () => {
    const h = s.harness(5n);
    const id = await booked(h, "0", 100, { on: A, start: inDays(-100) });
    await list(h, A);
    const ev = h.fake.events.find((e) => e.id === id);
    if (!ev) throw new Error("no event");
    ev.start = { ...ev.start, dateTime: inDays(30) };
    ev.end = { ...ev.end, dateTime: inDays(30, 30) };
    expect(listedIds((await list(h, A)).out)).toEqual([id]);
    expect(await endedAt(id)).toBeNull();
  });

  test("the ones nothing touched since their start come before the ones a list already tried", () => {
    const row = (key: string, days: number, touched: number) => ({
      key,
      startAt: new Date(inDays(-days)),
      updatedAt: new Date(inDays(-touched)),
    });
    const rows = [
      row("tried last", 10, 1),
      row("tried first", 20, 2),
      row("older", 300, 301),
      row("newer", 200, 201),
      row("ahead", -5, 0),
    ];
    const next = (limit: number) =>
      nextToRead(rows, (r) => r.key === "ahead", limit).map((r) => r.key);
    expect(next(5)).toEqual([
      "ahead",
      "newer",
      "older",
      "tried first",
      "tried last",
    ]);
    expect(next(2)).toEqual(["ahead", "newer"]);
  });

  test("none waits forever behind others that never settle, nor behind the ones ahead", async () => {
    const h = s.harness(6n);
    const ids: string[] = [];
    // Twelve nobody can settle: B does not answer, and A does not have them.
    for (let i = 0; i < 12; i++)
      ids.push(await booked(h, `u${i}`, 50 + i, null));
    for (let i = 0; i < 12; i++) {
      const id = await booked(h, `f${i}`, 0, { on: A, start: inDays(5 + i) });
      await s.su.appointment.updateMany({
        where: { externalId: id },
        data: { startIso: inDays(5 + i), startAt: new Date(inDays(5 + i)) },
      });
      ids.push(id);
    }
    const postponed = await booked(h, "p", 400, { on: B, start: inDays(20) });
    h.fake.refuse = (tool, a) =>
      tool === "get_event" && a.calendarId === B && a.eventId !== postponed
        ? { http: 503 }
        : null;
    const read = new Set<string>();
    let shown = false;
    for (let i = 0; i < 6; i++) {
      const got = await list(h, B);
      for (const id of got.read) read.add(id);
      shown ||= listedIds(got.out).includes(postponed);
    }
    expect([...ids, postponed].filter((id) => !read.has(id))).toEqual([]);
    expect(shown).toBe(true);
  });

  test("what was confirmed before the start on the record does not count, as when a release without the column moved it", async () => {
    const h = s.harness(12n);
    const id = await booked(h, "0", 100, { on: B, start: inDays(30) });
    await s.su.appointment.updateMany({
      where: { externalId: id },
      data: { endedAt: new Date(inDays(-101)) },
    });
    expect(listedIds((await list(h, B)).out)).toEqual([id]);
  });

  test("a move made while a list was reading is not taken as ended", async () => {
    const h = s.harness(7n);
    const id = await booked(h, "0", 100, { on: A, start: inDays(-100) });
    const moved = {
      tenantId: s.tenantId(),
      threadId: h.threadId,
      externalId: id,
      startISO: inDays(10),
      summary: "Consulta",
      calendarId: A,
      contactId: h.contactDbId,
      base: s.app,
    };
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const res = await h.fake.fetchImpl(...args);
      if (h.fake.callsTo("get_event").length > 0)
        await recordAppointment(moved);
      return res;
    }) as typeof fetch;
    await h
      .tool("calendar_list_events", { calendarIds: [A, B] }, { fetchImpl })
      .invoke({ calendarId: B });
    expect(await endedAt(id)).toBeNull();
    // On the same start, to another calendar.
    const [row] = await ownedAppointments(
      s.tenantId(),
      h.contactDbId as bigint,
      [A],
      false,
      caller,
      s.app,
    );
    if (!row) throw new Error("no row");
    await recordAppointment({ ...moved, calendarId: B });
    await setAppointmentsEnded(s.tenantId(), [row], true, s.app);
    expect(await endedAt(id)).toBeNull();
  });

  test("booking it again, moving it and reopening it clear what Google confirmed", async () => {
    const h = s.harness(8n);
    const id = await booked(h, "0", 100, { on: A, start: inDays(-100) });
    await list(h, A);
    expect(await endedAt(id)).toBeInstanceOf(Date);
    await h
      .tool("calendar_update_event", { calendarIds: [A] })
      .invoke({ eventId: id, start: at("10:00"), end: at("11:00") });
    expect(await endedAt(id)).toBeNull();
    const now = new Date();
    await s.su.appointment.updateMany({
      where: { externalId: id },
      data: { endedAt: now, cancelledAt: now, legacyResetAt: now },
    });
    expect(
      await settleLegacyClosedAppointment(
        s.tenantId(),
        id,
        "reopen",
        caller,
        s.app,
      ),
    ).toBe(true);
    expect(await endedAt(id)).toBeNull();
  });

  test("one on `primary` of an account the record does not name, which Google does not find, is told for thirty days", async () => {
    const primary = { calendarIds: ["primary", B] };
    const unnamed = { calendarId: "primary", googleAccount: null };
    const notes = [];
    for (const [i, days] of [10, 40].entries()) {
      const h = s.harness(BigInt(9 + i));
      const id = await booked(h, "0", days, null, unnamed);
      for (const listed of ["primary", B])
        notes.push((await list(h, listed, primary)).out.includes('"note"'));
      expect(await endedAt(id)).toBeNull();
    }
    expect(notes).toEqual([true, true, false, false]);
    // Found, it names the account from then on, and is settled as any other.
    const h = s.harness(11n);
    const id = await booked(
      h,
      "0",
      40,
      { on: "primary", start: inDays(-40) },
      unnamed,
    );
    await list(h, B, primary);
    const row = await s.su.appointment.findFirst({ where: { externalId: id } });
    expect([row?.googleAccount, row?.endedAt instanceof Date]).toEqual([
      "clinica@example.com",
      true,
    ]);
  });

  test("one a /reset or a cancel closed there, of an account the record does not name, is told for thirty days too", async () => {
    const primary = { calendarIds: ["primary", B] };
    const seen = [];
    for (const [i, [days, account]] of (
      [
        [10, null],
        [40, null],
        [40, "outra@example.com"],
      ] as const
    ).entries()) {
      const h = s.harness(BigInt(20 + i));
      const id = await booked(h, "0", days, null, {
        calendarId: "primary",
        googleAccount: account ?? null,
      });
      const now = new Date();
      await s.su.appointment.updateMany({
        where: { externalId: id },
        data: { cancelledAt: now, legacyResetAt: now },
      });
      const told = (await list(h, B, primary)).out.includes('"note"');
      const byId = said(
        await h.tool("calendar_cancel_event", primary).invoke({ eventId: id }),
      );
      seen.push([told, byId.includes("may still stand")]);
      if (account === null) expect((await s.row(id))?.marked).toBe(true);
    }
    // Another account's record is not this one's to tell.
    expect(seen).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ]);
  });

  test("cancelling a booking whose event is gone records that none is left, and one it marks does not", async () => {
    for (const [i, gone] of [true, false].entries()) {
      const h = s.harness(BigInt(30 + i));
      const id = await booked(
        h,
        "0",
        -5,
        gone ? null : { on: A, start: inDays(5) },
      );
      await s.su.appointment.updateMany({
        where: { externalId: id },
        data: { endedAt: gone ? null : new Date() },
      });
      await h
        .tool("calendar_cancel_event", { calendarIds: [A, B] })
        .invoke({ eventId: id });
      const row = await s.su.appointment.findFirst({
        where: { externalId: id },
      });
      expect([row?.cancelledAt !== null, row?.endedAt !== null]).toEqual([
        true,
        gone,
      ]);
    }
  });
});
