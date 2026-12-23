import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, listedIds, said } from "../utils/calendar-suite";

// The title is half of what tells that an event is still the booking its record was closed on, so
// the agent's own rename has to reach the record, and a title that differs alone settles nothing.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-renamed"));
afterAll(() => s.stop());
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

  test("at another time as well, the record is still closed for good", async () => {
    const h = s.harness(4n);
    const ev = h.fake.addEvent({
      summary: "Outra",
      start: at("15:00"),
      end: at("16:00"),
    });
    await s.closedBefore(h, ev, { summary: "Consulta", startISO: at("10:00") });
    await h.tool("calendar_list_events").invoke({});
    expect(await s.row(ev.id)).toMatchObject({
      standing: false,
      marked: false,
    });
  });
});
