import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { zonedWallClock } from "@/modules/integrations/toolpacks/calendar-slots";
import type { ToolpackCtx } from "@/modules/integrations/toolpacks/types";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  type CalendarHarness,
  calendarHarness,
} from "../utils/calendar-toolpack-harness";
import type { FakeGoogleCalendar } from "../utils/fake-google-calendar-mcp";

// `calendar_check_availability` enforces the service hours, the slot grid, the minimum lead and the
// existing bookings, and `calendar_create_event`/`calendar_update_event` must too, or a time
// availability would never offer is still bookable.
//
// The rule these tests pin is ONE sentence: a write only lands on a (start, end) pair that
// `calendar_check_availability` would have returned for that window. Every case below is a way of
// not being on that list. Google is the fake Calendar MCP server; ownership is the test database.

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
let tenantId = 0n;

beforeAll(async () => {
  if (!dbUp) return;
  const t = await suDb.tenant.create({
    data: { name: "GCALW", slug: `gcal-write-${process.pid}` },
  });
  tenantId = t.id;
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.tenant.delete({ where: { id: tenantId } });
});

const TZ = "America/Sao_Paulo";
const WD: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
function spWeekday(isoStr: string): number {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
  }).format(new Date(isoStr));
  return WD[s] ?? 0;
}

// The calls that MUTATE the calendar, past the availability reads that precede them.
function writes(fake: FakeGoogleCalendar) {
  return fake.calls.filter(
    (c) => c.tool === "create_event" || c.tool === "update_event",
  );
}

function reads(fake: FakeGoogleCalendar) {
  return fake.calls.filter((c) => c.tool === "list_events");
}

function harness(): CalendarHarness {
  return calendarHarness({ tenantId, db: appDb });
}

function toolFor(
  h: CalendarHarness,
  name: string,
  config: Record<string, unknown>,
  over: Partial<ToolpackCtx> = {},
) {
  return h.tool(name, { createMeetLink: false, ...config }, over);
}

// One-hour appointments offered on the hour, where a 14:15 start is a time the business does not
// sell.
const HOURLY = { slotDurationMinutes: 60, slotGranularityMinutes: 60 };

// Far enough out that the real clock never makes these cases about the lead time.
const DAY = "2099-06-22";
const AT = (hm: string) => `${DAY}T${hm}:00-03:00`;

// This conversation's own appointment, already in the calendar.
async function owned(
  h: CalendarHarness,
  start: string,
  end: string,
  id = "ev_1",
) {
  const ev = h.fake.addEvent({ id, start, end });
  await h.own(ev);
  return ev;
}

describe.skipIf(!dbUp)("calendar writes honor availability (#345)", () => {
  test("a start off the operator's grid is refused, and nothing is written", async () => {
    const h = harness();
    const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: AT("14:15"),
      end: AT("15:15"),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("not a bookable");
  });

  test("the refusal names bookable times, so the turn can recover", async () => {
    const h = harness();
    const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: AT("14:15"),
      end: AT("15:15"),
    })) as string;
    // 14:00 and 15:00 are on the grid and free; the refusal has to offer them, with their exact
    // instants: a label alone carries no year and no offset.
    expect(out).toContain(AT("14:00"));
    expect(out).toContain(AT("15:00"));
  });

  test("a start already taken by another booking is refused (no double booking)", async () => {
    const h = harness();
    h.fake.addEvent({ start: AT("14:00"), end: AT("15:00") });
    const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: AT("14:00"),
      end: AT("15:00"),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("not a bookable");
  });

  test("a start outside the service hours is refused", async () => {
    const h = harness();
    const day = spWeekday(AT("09:00"));
    const out = (await toolFor(
      h,
      "calendar_create_event",
      { ...HOURLY, businessHoursId: "5" },
      {
        resolveBusinessHours: async () => ({
          windows: [{ day, start: "09:00", end: "12:00" }],
          exceptions: [],
          timezone: TZ,
        }),
      },
    ).invoke({
      summary: "Consulta",
      start: AT("14:00"),
      end: AT("15:00"),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("not a bookable");
  });

  test("a start inside the minimum lead is refused", async () => {
    const h = harness();
    // The next hour boundary at least 30 minutes out, against a four-hour lead.
    const soon = Math.ceil((Date.now() + 30 * 60_000) / 3_600_000) * 3_600_000;
    const out = (await toolFor(h, "calendar_create_event", {
      ...HOURLY,
      minLeadMinutes: 240,
    }).invoke({
      summary: "Consulta",
      start: new Date(soon).toISOString(),
      end: new Date(soon + 3_600_000).toISOString(),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("not a bookable");
  });

  test("an all-day event is refused: availability never offers one", async () => {
    const h = harness();
    const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: DAY,
      end: "2099-06-23",
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("start and end time");
  });

  test("an availability read that fails refuses the write instead of writing blind", async () => {
    const h = harness();
    h.fake.refuse = (tool) =>
      tool === "list_events" ? { http: 401, body: {} } : null;
    const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: AT("14:00"),
      end: AT("15:00"),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("cannot be verified");
  });

  test("a bookable start still writes (the control: the rule refuses, it does not block)", async () => {
    const h = harness();
    await toolFor(h, "calendar_create_event", HOURLY).invoke({
      summary: "Consulta",
      start: AT("14:00"),
      end: AT("15:00"),
    });
    expect(writes(h.fake).map((c) => c.tool)).toEqual(["create_event"]);
  });

  test("rescheduling to a time off the grid is refused, and nothing is written", async () => {
    const h = harness();
    await owned(h, AT("14:00"), AT("15:00"));
    const out = (await toolFor(h, "calendar_update_event", HOURLY).invoke({
      eventId: "ev_1",
      start: AT("16:15"),
      end: AT("17:15"),
    })) as string;
    expect(writes(h.fake)).toHaveLength(0);
    expect(out).toContain("not a bookable");
  });

  test("rescheduling does not collide with the appointment being moved", async () => {
    // The event's own 14:00-15:00 window comes back as busy. Moving it to 14:00 + one grid step
    // overlaps that window, so a check that forgets to drop it refuses every reschedule.
    const h = harness();
    await owned(h, AT("14:00"), AT("15:00"));
    await toolFor(h, "calendar_update_event", {
      // A half-hour grid, so 14:30 IS a start the operator sells: the only thing that could refuse
      // this move is the appointment's own window, which is what the test is about.
      slotDurationMinutes: 60,
      slotGranularityMinutes: 30,
    }).invoke({ eventId: "ev_1", start: AT("14:30"), end: AT("15:30") });
    expect(writes(h.fake).map((c) => c.tool)).toEqual(["update_event"]);
  });

  test("an edit that does not move the appointment needs no availability read", async () => {
    const h = harness();
    await owned(h, AT("14:00"), AT("15:00"));
    await toolFor(h, "calendar_update_event", HOURLY).invoke({
      eventId: "ev_1",
      summary: "Consulta (remarcada)",
    });
    expect(writes(h.fake)).toHaveLength(1);
    expect(reads(h.fake)).toHaveLength(0);
  });
});

describe.skipIf(!dbUp)(
  "calendar writes honor availability — round 1 (#345)",
  () => {
    function tzWeekday(isoStr: string, tz: string): number {
      const s = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        weekday: "short",
      }).format(new Date(isoStr));
      return WD[s] ?? 0;
    }

    test("a start with no offset is read in the calendar's timezone, not the server's", async () => {
      // Date.parse would read it in the SERVER's zone: 10:00 judged as 22:00 in Tokyo (from a -03:00
      // runner) or 19:00 (from a UTC one), both outside the service hours.
      const TOKYO = "Asia/Tokyo";
      const day = tzWeekday("2099-06-22T10:00:00+09:00", TOKYO);
      const h = harness();
      const out = (await toolFor(
        h,
        "calendar_create_event",
        { ...HOURLY, timeZone: TOKYO, businessHoursId: "5" },
        {
          resolveBusinessHours: async () => ({
            windows: [{ day, start: "09:00", end: "18:00" }],
            exceptions: [],
            timezone: TOKYO,
          }),
        },
      ).invoke({
        summary: "Consulta",
        start: "2099-06-22T10:00:00",
        end: "2099-06-22T11:00:00",
      })) as string;
      expect(out).not.toContain("not a bookable");
      expect(writes(h.fake)).toHaveLength(1);
      expect(writes(h.fake)[0]?.args).toMatchObject({
        startTime: "2099-06-22T10:00:00",
        timeZone: TOKYO,
      });
    });

    test("an operator closure is not punched through by the appointment being moved", async () => {
      const h = harness();
      await owned(h, AT("14:00"), AT("15:00"));
      h.fake.addEvent({
        calendarId: "holidays@demo",
        start: AT("13:00"),
        end: AT("16:00"),
      });
      const out = (await toolFor(h, "calendar_update_event", {
        slotDurationMinutes: 30,
        slotGranularityMinutes: 30,
        blockingCalendarIds: ["holidays@demo"],
      }).invoke({
        eventId: "ev_1",
        start: AT("14:00"),
        end: AT("14:30"),
      })) as string;
      expect(writes(h.fake)).toHaveLength(0);
      expect(out).toContain("not a bookable");
    });

    test("a legacy all-day appointment can still be converted to a timed slot on its own day", async () => {
      const h = harness();
      const ev = h.fake.addEvent({
        id: "ev_legacy",
        start: DAY,
        end: "2099-06-23",
      });
      ev.transparency = "opaque";
      await h.own(ev);
      await toolFor(h, "calendar_update_event", HOURLY).invoke({
        eventId: "ev_legacy",
        start: AT("14:00"),
        end: AT("15:00"),
      });
      expect(writes(h.fake).map((c) => c.tool)).toEqual(["update_event"]);
    });

    test("resending the same times while renaming is not a move, and is not checked", async () => {
      // The appointment is in the past, so judging it would refuse.
      const PAST_START = "2020-06-22T14:00:00-03:00";
      const PAST_END = "2020-06-22T15:00:00-03:00";
      const h = harness();
      await owned(h, PAST_START, PAST_END);
      await toolFor(h, "calendar_update_event", HOURLY).invoke({
        eventId: "ev_1",
        summary: "Consulta (nome novo)",
        start: PAST_START,
        end: PAST_END,
      });
      expect(writes(h.fake)).toHaveLength(1);
      expect(reads(h.fake)).toHaveLength(0);
    });
  },
);

describe.skipIf(!dbUp)(
  "calendar writes honor availability — round 3 (#345)",
  () => {
    test("unchanged all-day values are left out of the change, not reshaped", async () => {
      const h = harness();
      const ev = h.fake.addEvent({
        id: "ev_legacy",
        start: DAY,
        end: "2099-06-23",
      });
      await h.own(ev);
      await toolFor(h, "calendar_update_event", HOURLY).invoke({
        eventId: "ev_legacy",
        summary: "Feriado (nome novo)",
        start: DAY,
        end: "2099-06-23",
      });
      const args = writes(h.fake)[0]?.args ?? {};
      expect(args.summary).toBe("Feriado (nome novo)");
      expect(args.startTime).toBeUndefined();
      expect(args.endTime).toBeUndefined();
    });

    test("a runaway end does not widen the range the availability read asks Google for", async () => {
      const h = harness();
      const out = (await toolFor(h, "calendar_create_event", HOURLY).invoke({
        summary: "Consulta",
        start: AT("14:00"),
        end: "2200-06-22T15:00:00-03:00",
      })) as string;
      const read = reads(h.fake)[0]?.args ?? {};
      const from = zonedWallClock(String(read.startTime), TZ).ms;
      const to = zonedWallClock(String(read.endTime), TZ).ms;
      expect(to - from).toBeLessThan(36 * 3_600_000);
      expect(writes(h.fake)).toHaveLength(0);
      expect(out).toContain("not a bookable");
    });

    test("a wall clock the timezone skips is refused before any request", async () => {
      const h = harness();
      const out = (await toolFor(h, "calendar_create_event", {
        ...HOURLY,
        timeZone: "America/New_York",
      }).invoke({
        summary: "Consulta",
        start: "2026-03-08T02:30:00",
        end: "2026-03-08T03:30:00",
      })) as string;
      expect(h.fake.calls).toHaveLength(0);
      expect(out).toContain("ISO 8601 timestamps with an offset");
    });

    test("a wall clock the timezone keeps is still accepted", () => {
      expect(zonedWallClock("2026-03-08T04:30:00", "America/New_York")).toEqual(
        {
          ms: Date.parse("2026-03-08T04:30:00-04:00"),
          exists: true,
        },
      );
      expect(
        zonedWallClock("2026-03-08T02:30:00", "America/New_York").exists,
      ).toBe(false);
    });
  },
);

describe.skipIf(!dbUp)(
  "calendar writes honor availability — round 4 (#345)",
  () => {
    test("changing a legacy all-day date reaches the refusal instead of being dropped", async () => {
      const h = harness();
      const ev = h.fake.addEvent({
        id: "ev_legacy",
        start: DAY,
        end: "2099-06-23",
      });
      await h.own(ev);
      const out = (await toolFor(h, "calendar_update_event", HOURLY).invoke({
        eventId: "ev_legacy",
        start: "2099-06-23",
        end: "2099-06-24",
      })) as string;
      expect(writes(h.fake)).toHaveLength(0);
      expect(out).toContain("start and end time");
    });
  },
);
