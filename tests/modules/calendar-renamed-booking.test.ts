import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, listedIds, said } from "../utils/calendar-suite";

// The title is half of what tells that an event is still the booking its record was closed on, so
// the agent's own rename has to reach the record, and a title that differs alone settles nothing.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-renamed"));
afterAll(() => s.stop());
const startOf = async (externalId: string) =>
  (
    await s.su.appointment.findFirst({
      where: { tenantId: s.tenantId(), externalId },
    })
  )?.startAt.getTime();
// Google carries the update out and answers a success with no event in it.
const withoutEvent =
  (real: typeof fetch) =>
  async (...args: Parameters<typeof fetch>) => {
    const res = await real(...args);
    if (!String(args[1]?.body ?? "").includes('"update_event"')) return res;
    const { id } = JSON.parse(String(args[1]?.body)) as { id: unknown };
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { structuredContent: {}, content: [] },
    });
  };
describe.skipIf(!s.dbUp)("a booking the agent renamed", () => {
  test("a title-only change reaches the record", async () => {
    const h = s.harness(1n);
    const ev = h.fake.addEvent({
      summary: "Consulta",
      start: at("10:00"),
      end: at("11:00"),
    });
    await h.own(ev);
    await h
      .tool("calendar_update_event")
      .invoke({ eventId: ev.id, summary: "Consulta - Maria" });
    expect(await s.row(ev.id)).toMatchObject({
      standing: true,
      summary: "Consulta - Maria",
    });
  });

  test("a retry of a rename whose answer was lost still reaches the record", async () => {
    const h = s.harness(5n);
    const ev = h.fake.addEvent({
      summary: "Consulta",
      start: at("10:00"),
      end: at("11:00"),
    });
    await h.own(ev);
    const rename = () =>
      h
        .tool("calendar_update_event")
        .invoke({ eventId: ev.id, summary: "Consulta - Maria" });
    h.fake.refuse = (tool) => (tool === "update_event" ? "lost" : null);
    await rename();
    expect((await s.row(ev.id))?.summary).toBe("Consulta");
    h.fake.refuse = () => null;
    await rename();
    expect((await s.row(ev.id))?.summary).toBe("Consulta - Maria");
  });

  test("an accepted change whose answer carries no event is recorded and answered as asked", async () => {
    const h = s.harness(6n);
    const ev = h.fake.addEvent({
      summary: "Consulta",
      start: at("10:00"),
      end: at("11:00"),
    });
    await h.own(ev);
    const real = h.ctx().fetchImpl as typeof fetch;
    const change = async (args: Record<string, unknown>) =>
      said(
        await h
          .tool(
            "calendar_update_event",
            {},
            { fetchImpl: withoutEvent(real) as typeof fetch },
          )
          .invoke({ eventId: ev.id, ...args }),
      );
    await change({ summary: "Consulta - Maria" });
    expect((await s.row(ev.id))?.summary).toBe("Consulta - Maria");
    const out = await change({ start: at("14:00"), end: at("15:00") });
    expect(out).toContain("T14:00:00-03:00");
    expect(await startOf(ev.id)).toBe(Date.parse(at("14:00")));
  });

  test("a retry of a move whose answer was lost re-states the booking at its new time", async () => {
    const h = s.harness(7n);
    const ev = h.fake.addEvent({
      summary: "Consulta",
      start: at("10:00"),
      end: at("11:00"),
    });
    await h.own(ev);
    const notices: string[] = [];
    const move = async (over = {}) =>
      said(
        await h
          .tool("calendar_update_event", {}, over)
          .invoke({ eventId: ev.id, start: at("14:00"), end: at("15:00") }),
      );
    h.fake.refuse = (tool) => (tool === "update_event" ? "lost" : null);
    await move();
    expect(await startOf(ev.id)).toBe(Date.parse(at("10:00")));
    h.fake.refuse = () => null;
    expect(await move()).toContain("already has those times");
    expect(await startOf(ev.id)).toBe(Date.parse(at("14:00")));
    // Settled: asking once more books nothing again.
    const again = {
      appointmentBooked: async (a: { eventId: string }) => {
        notices.push(a.eventId);
      },
    };
    await move(again);
    expect(notices).toEqual([]);
  });

  test("closed by the old /reset after such a rename, it is reopened", async () => {
    const h = s.harness(2n);
    const ev = h.fake.addEvent({
      summary: "Consulta",
      start: at("10:00"),
      end: at("11:00"),
    });
    await h.own(ev);
    await h
      .tool("calendar_update_event")
      .invoke({ eventId: ev.id, summary: "Consulta - Maria" });
    const closed = new Date("2026-12-01T12:00:00Z");
    await s.su.appointment.updateMany({
      where: { tenantId: s.tenantId(), externalId: ev.id },
      data: { cancelledAt: closed, legacyResetAt: closed },
    });
    expect(listedIds(await h.tool("calendar_list_events").invoke({}))).toEqual([
      ev.id,
    ]);
  });

  test("when only the title differs the record keeps its mark, and both the list and a call by id say it could not be checked", async () => {
    const h = s.harness(3n);
    const ev = h.fake.addEvent({
      summary: "Consulta - Maria",
      start: at("10:00"),
      end: at("11:00"),
    });
    await s.closedBefore(h, ev, { summary: "Consulta" });
    const list = said(await h.tool("calendar_list_events").invoke({}));
    const byId = said(
      await h.tool("calendar_cancel_event").invoke({ eventId: ev.id }),
    );
    expect(list).toContain("title");
    expect(byId).toContain("title");
    expect(byId).not.toContain("not associated");
    expect(await s.row(ev.id)).toMatchObject({ standing: false, marked: true });
    expect(ev.summary).toBe("Consulta - Maria");
  });

  test("at another time as well, the record keeps its mark and the list says so", async () => {
    const h = s.harness(4n);
    const ev = h.fake.addEvent({
      summary: "Outra",
      start: at("15:00"),
      end: at("16:00"),
    });
    await s.closedBefore(h, ev, { summary: "Consulta", startISO: at("10:00") });
    expect(await h.tool("calendar_list_events").invoke({})).toContain(
      "another title or another time",
    );
    expect(await s.row(ev.id)).toMatchObject({
      standing: false,
      marked: true,
    });
  });
});
