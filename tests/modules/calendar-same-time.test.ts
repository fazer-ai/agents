import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  at,
  calendarSuite,
  listedIds,
  SHARED_CALENDAR,
  said,
} from "../utils/calendar-suite";

// Two bookings of one customer at one time on two calendars (two children, two doctors), both closed
// by the old /reset. Only the same calendar can hold one slot twice.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-same-time"));
afterAll(() => s.stop());
const A = "dra@example.com";
const B = "drb@example.com";

async function pair(
  contact: bigint,
  second: string,
  over: { account?: null } = {},
  first = A,
) {
  const h = s.harness(contact);
  const evs = [first, second].map((calendarId, i) =>
    h.fake.addEvent({
      id: `pair-${contact}-${i}-${process.pid}`,
      summary: "Consulta",
      calendarId,
      start: at("10:00"),
      end: at("11:00"),
    }),
  );
  for (const ev of evs) await s.closedBefore(h, ev);
  const config = { calendarIds: [A, B, SHARED_CALENDAR, "primary"] };
  const list = async (calendarId: string) =>
    listedIds(
      await h.tool("calendar_list_events", config, over).invoke({ calendarId }),
    );
  const cancel = async (eventId: string) =>
    said(await h.tool("calendar_cancel_event", config).invoke({ eventId }));
  return { ids: evs.map((e) => e.id), list, cancel };
}

describe.skipIf(!s.dbUp)(
  "two bookings at one time closed by the old /reset",
  () => {
    test("on two calendars, both are reopened, by the list and by id", async () => {
      const one = await pair(1n, B);
      expect([...(await one.list(A)), ...(await one.list(B))]).toEqual(one.ids);
      const two = await pair(2n, B);
      expect([
        await two.cancel(two.ids[0] ?? ""),
        await two.cancel(two.ids[1] ?? ""),
      ]).toEqual(Array(2).fill("The appointment was cancelled."));
    });

    test("another calendar and the account's own primary are two calendars", async () => {
      const p = await pair(3n, "primary");
      expect([...(await p.list(A)), ...(await p.list("primary"))]).toEqual(
        p.ids,
      );
    });

    test("a primary whose account nobody knows is still not a shared calendar", async () => {
      for (const [contact, first] of [
        [5n, SHARED_CALENDAR],
        [6n, "primary"],
      ] as const) {
        const p = await pair(
          contact,
          "primary",
          { account: null },
          SHARED_CALENDAR,
        );
        const other = first === SHARED_CALENDAR ? "primary" : SHARED_CALENDAR;
        const listed = [...(await p.list(first)), ...(await p.list(other))];
        expect(listed.sort()).toEqual(p.ids);
      }
    });

    test("one the team titled as cancelled and left busy holds the time no longer", async () => {
      const h = s.harness(7n);
      const time = { calendarId: A, start: at("10:00"), end: at("11:00") };
      const standing = h.fake.addEvent({
        id: `titled-${process.pid}`,
        summary: "Consulta",
        ...time,
      });
      await h.own(standing);
      standing.summary = "[CANCELADO] Consulta";
      const closed = h.fake.addEvent({
        id: `closed-${process.pid}`,
        summary: "Consulta",
        ...time,
      });
      await s.closedBefore(h, closed);
      const out = await h
        .tool("calendar_cancel_event", { calendarIds: [A] })
        .invoke({ eventId: closed.id });
      expect(said(out)).toBe("The appointment was cancelled.");
    });

    test("on one calendar, the second one still waits", async () => {
      const p = await pair(4n, A);
      expect((await p.list(A)).length).toBe(1);
    });
  },
);
