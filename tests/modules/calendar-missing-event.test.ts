import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, said } from "../utils/calendar-suite";

// Google answers "not found" for a deleted event and for a calendar the account cannot read. Only
// the first is a removal, so only then may a tool say so.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-missing"));
afterAll(() => s.stop());
const CAL = "clinica@example.com";
const config = { calendarIds: [CAL] };
const NOT_FOUND = {
  isError: "The requested event could not be found or has been deleted.",
};
const calls = [
  ["calendar_update_event", { start: at("14:00"), end: at("15:00") }],
  ["calendar_confirm_appointment", {}],
] as const;

describe.skipIf(!s.dbUp)("an appointment Google does not find", () => {
  test("on a calendar that can be read, it was removed", async () => {
    for (const [i, [tool, args]] of calls.entries()) {
      const h = s.harness(BigInt(i + 1));
      const ev = h.fake.addEvent({
        calendarId: CAL,
        start: at("10:00"),
        end: at("11:00"),
      });
      await h.own(ev);
      h.fake.events.splice(0, 1);
      expect(
        said(await h.tool(tool, config).invoke({ eventId: ev.id, ...args })),
      ).toContain("no longer stands");
    }
  });

  test("on one that cannot, nothing says it was removed, a record closed by the old /reset included", async () => {
    for (const [i, [tool, args]] of calls.entries()) {
      for (const legacy of [false, true]) {
        const h = s.harness(BigInt(10 + i * 2 + Number(legacy)));
        const ev = h.fake.addEvent({
          calendarId: CAL,
          start: at("10:00"),
          end: at("11:00"),
        });
        if (legacy) await s.closedBefore(h, ev);
        else await h.own(ev);
        h.fake.refuse = () => NOT_FOUND;
        const out = said(
          await h.tool(tool, config).invoke({ eventId: ev.id, ...args }),
        );
        expect(out).not.toContain("no longer stands");
        expect(out).toContain("may still stand");
      }
    }
  });

  test("two closed records looked for on a calendar the account cannot see both keep their mark", async () => {
    const unseen = "sala@example.com";
    const h = s.harness(30n);
    const ids: string[] = [];
    for (const hour of ["10:00", "12:00"]) {
      const ev = h.fake.addEvent({
        calendarId: CAL,
        start: at(hour),
        end: at(hour.replace(":00", ":30")),
      });
      await s.closedBefore(h, ev);
      ids.push(ev.id);
    }
    h.fake.events.splice(0, h.fake.events.length);
    h.fake.refuse = (_tool, a) => (a.calendarId === unseen ? NOT_FOUND : null);
    const out = said(
      await h
        .tool("calendar_list_events", { calendarIds: [CAL, unseen] })
        .invoke({ calendarId: CAL }),
    );
    expect(out).toContain("could not be checked");
    for (const id of ids) expect((await s.row(id))?.marked).toBe(true);
  });
});
