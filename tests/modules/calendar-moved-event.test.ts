import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, listedIds, said } from "../utils/calendar-suite";

// The team moves a booking to another professional's calendar: same event id, another calendar. The
// recorded one misses it, which is not yet the event being gone.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-moved"));
afterAll(() => s.stop());
const A = "dra@example.com";
const B = "drb@example.com";
const C = "drc@example.com";
const config = { calendarIds: [A, B, C] };
const NOT_FOUND = {
  isError: "The requested event could not be found or has been deleted.",
};

async function moved(contact: bigint, to: string | null) {
  const h = s.harness(contact);
  const ev = h.fake.addEvent({
    id: `mv-${contact}-${process.pid}`,
    summary: "Consulta",
    calendarId: A,
    start: at("10:00"),
    end: at("11:00"),
  });
  await h.own(ev);
  if (to) ev.calendarId = to;
  else h.fake.events.splice(0, h.fake.events.length);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    said(await h.tool(tool, config).invoke({ eventId: ev.id, ...args }));
  return { h, ev, call };
}

describe.skipIf(!s.dbUp)("a booking the team moved to another calendar", () => {
  test("is cancelled where it is now", async () => {
    const { ev, call } = await moved(1n, B);
    expect(await call("calendar_cancel_event")).toBe(
      "The appointment was cancelled.",
    );
    expect({ title: ev.summary, free: ev.availability }).toEqual({
      title: "[CANCELADO] Consulta",
      free: "AVAILABILITY_FREE",
    });
    expect((await s.row(ev.id))?.standing).toBe(false);
  });

  test("with every allowed calendar read and none holding it, it was already cancelled", async () => {
    const { ev, call } = await moved(2n, null);
    expect(await call("calendar_cancel_event")).toBe(
      "The appointment was already cancelled.",
    );
    expect((await s.row(ev.id))?.standing).toBe(false);
  });

  test("a calendar that could not be read, in any way, leaves the record to the team", async () => {
    const outcomes: unknown[] = [];
    for (const [i, blind] of [
      // No access answers "not found" to both reads; an outage answers neither.
      NOT_FOUND,
      { http: 503 },
      "approval" as const,
    ].entries()) {
      const { h, ev, call } = await moved(BigInt(10 + i), null);
      h.fake.refuse = (_tool, args) => (args.calendarId === C ? blind : null);
      const out = await call("calendar_cancel_event");
      outcomes.push([
        out.includes("team will confirm"),
        (await s.row(ev.id))?.standing,
      ]);
    }
    expect(outcomes).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ]);
  });

  test("a guest's copy of the event on another calendar is not the booking moved there", async () => {
    const { ev, call } = await moved(4n, B);
    ev.organizer = { email: A };
    expect(await call("calendar_cancel_event")).toContain("team will confirm");
    expect(ev.summary).toBe("Consulta");
    expect((await s.row(ev.id))?.standing).toBe(true);
  });

  test("moving or confirming it says the team moved it and has to confirm, and touches nothing", async () => {
    for (const [contact, tool, args] of [
      [5n, "calendar_update_event", { start: at("14:00"), end: at("15:00") }],
      [6n, "calendar_confirm_appointment", {}],
    ] as const) {
      const { h, ev, call } = await moved(contact, B);
      const out = await call(tool, args);
      expect(out).not.toContain("removed");
      expect(out).toContain("The team moved that appointment");
      expect(out).toContain("team will confirm");
      expect(h.fake.callsTo("update_event")).toEqual([]);
      expect((await s.row(ev.id))?.standing).toBe(true);
    }
  });

  test("with a calendar unread, or no title to read, moving it does not say where it is", async () => {
    for (const [i, how] of ["unread", "untitled"].entries()) {
      const { h, ev, call } = await moved(BigInt(20 + i), B);
      if (how === "unread")
        h.fake.refuse = (_tool, args) =>
          args.calendarId === C ? NOT_FOUND : null;
      else Object.assign(ev, { summary: undefined });
      const move = { start: at("14:00"), end: at("15:00") };
      for (const [tool, args] of [
        ["calendar_update_event", move],
        ["calendar_confirm_appointment", {}],
      ] as const) {
        const out = await call(tool, args);
        expect(out).not.toContain("The team moved");
        expect(out).toContain("may still stand");
        expect(out).toContain("team has to confirm");
      }
      if (how === "untitled")
        expect(await call("calendar_cancel_event")).toContain(
          "team will confirm",
        );
      expect(h.fake.callsTo("update_event")).toEqual([]);
      expect((await s.row(ev.id))?.standing).toBe(true);
    }
  });

  test("on more than one calendar, it is cancelled on none", async () => {
    const { h, ev, call } = await moved(7n, B);
    h.fake.addEvent({
      id: ev.id,
      summary: "Consulta",
      calendarId: C,
      start: at("10:00"),
      end: at("11:00"),
    });
    expect(await call("calendar_cancel_event")).toContain("team will confirm");
    for (const [tool, args] of [
      ["calendar_update_event", { start: at("14:00"), end: at("15:00") }],
      ["calendar_confirm_appointment", {}],
    ] as const) {
      const out = await call(tool, args);
      expect(out).not.toContain("The team moved");
      expect(out).toContain("team has to confirm");
    }
    expect(h.fake.callsTo("update_event")).toEqual([]);
    expect((await s.row(ev.id))?.standing).toBe(true);
  });

  test("the list shows it, marked, on the calendar it was booked in and on the one it is in now", async () => {
    const { h, ev } = await moved(50n, B);
    const list = async (harness: typeof h, calendarId: string) =>
      said(
        await harness.tool("calendar_list_events", config).invoke({
          calendarId,
        }),
      );
    for (const cal of [A, B]) {
      const out = await list(h, cal);
      expect(listedIds(out)).toEqual([ev.id]);
      expect(out).toContain(`"movedTo":"${B}"`);
      expect(out).toContain("still stands");
    }
    expect(await list(h, C)).toBe("[]");
    // Another customer never sees it, wherever it is.
    const other = s.harness(51n, h.fake);
    for (const cal of [A, B, C]) expect(await list(other, cal)).toBe("[]");
  });

  test("the list says a booking was not found unless every calendar shows it is gone", async () => {
    const seen: unknown[] = [];
    for (const [i, how] of [
      "gone",
      "blind",
      "copy",
      "many",
      "reset",
      "resetmoved",
    ].entries()) {
      const { h, ev } = await moved(
        BigInt(60 + i),
        how === "copy" || how === "many" || how === "resetmoved" ? B : null,
      );
      if (how === "blind")
        h.fake.refuse = (_t, args) =>
          args.calendarId === C ? NOT_FOUND : null;
      if (how === "copy") ev.organizer = { email: A };
      if (how === "many")
        h.fake.addEvent({
          id: ev.id,
          summary: "Consulta",
          calendarId: C,
          start: at("10:00"),
          end: at("11:00"),
        });
      if (how === "reset" || how === "resetmoved") {
        const closed = new Date("2026-12-01T12:00:00Z");
        await s.su.appointment.updateMany({
          where: { tenantId: s.tenantId(), externalId: ev.id },
          data: { cancelledAt: closed, legacyResetAt: closed },
        });
        if (how === "reset")
          h.fake.refuse = (_t, args) =>
            args.calendarId === C ? NOT_FOUND : null;
      }
      const out = said(
        await h.tool("calendar_list_events", config).invoke({
          calendarId: A,
          timeMin: at("00:00"),
          timeMax: at("23:00"),
        }),
      );
      seen.push([
        how,
        listedIds(out).length,
        out.includes("may still stand"),
        out.includes("most likely cancelled"),
        out.includes("stands on another calendar"),
      ]);
    }
    expect(seen).toEqual([
      ["gone", 0, false, false, false],
      ["blind", 0, true, false, false],
      ["copy", 0, true, false, false],
      ["many", 0, true, false, false],
      ["reset", 0, false, true, false],
      ["resetmoved", 0, false, false, true],
    ]);
  });

  test("a calendar the account cannot read is not said to hold none of the customer's bookings", async () => {
    const { h } = await moved(70n, B);
    h.fake.refuse = (_t, args) => (args.calendarId === B ? NOT_FOUND : null);
    expect(
      said(
        await h.tool("calendar_list_events", config).invoke({ calendarId: B }),
      ),
    ).toContain("may still stand");
  });

  test("a booking that is where it was recorded is listed there alone", async () => {
    const { h, ev } = await moved(71n, A);
    h.fake.addEvent({
      id: ev.id,
      summary: "Consulta",
      calendarId: B,
      start: at("10:00"),
      end: at("11:00"),
    });
    const list = async (calendarId: string) =>
      said(await h.tool("calendar_list_events", config).invoke({ calendarId }));
    expect(listedIds(await list(A))).toEqual([ev.id]);
    expect(await list(A)).not.toContain("movedTo");
    expect(await list(B)).toBe("[]");
  });
});

// The staff may write the mark by hand and leave the event busy.
describe.skipIf(!s.dbUp)("an event the team titled as cancelled", () => {
  test("is a cancellation on its own calendar, busy or not, and closes the record", async () => {
    const seen: unknown[] = [];
    for (const [i, [tool, args]] of (
      [
        ["calendar_list_events", {}],
        ["calendar_update_event", { start: at("14:00"), end: at("15:00") }],
        ["calendar_confirm_appointment", {}],
        ["calendar_cancel_event", {}],
      ] as const
    ).entries()) {
      const { h, ev, call } = await moved(BigInt(30 + i), A);
      ev.summary = "[CANCELADO]Consulta";
      const out =
        tool === "calendar_list_events"
          ? listedIds(await h.tool(tool, config).invoke({ calendarId: A }))
          : await call(tool, args);
      seen.push([
        out,
        h.fake.callsTo("update_event").length,
        (await s.row(ev.id))?.standing,
      ]);
    }
    const gone = expect.stringContaining("no longer exists");
    expect(seen).toEqual([
      [[], 0, false],
      [gone, 0, false],
      [gone, 0, false],
      ["The appointment was already cancelled.", 0, false],
    ]);
  });

  test("is one on the calendar it was moved to as well", async () => {
    const { h, ev, call } = await moved(40n, B);
    ev.summary = "[CANCELADO] Consulta";
    expect(await call("calendar_cancel_event")).toBe(
      "The appointment was already cancelled.",
    );
    expect(h.fake.callsTo("update_event")).toEqual([]);
    expect((await s.row(ev.id))?.standing).toBe(false);
  });
});
