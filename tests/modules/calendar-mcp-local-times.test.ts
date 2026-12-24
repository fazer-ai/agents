import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { ToolpackCtx } from "@/modules/integrations/toolpacks/types";
import { dbProbeFailed } from "@/tests/db-gate";
import { calendarHarness } from "../utils/calendar-toolpack-harness";

// Every time a calendar tool hands the model is in the timezone in use, with its offset. Google
// answers in the calendar's own zone, so the fake one here answers in UTC.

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
    data: { name: "GCALT", slug: `gcal-times-${process.pid}` },
  });
  tenantId = t.id;
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.tenant.delete({ where: { id: tenantId } });
});

const NINE_UTC = {
  start: "2099-06-22T12:00:00.000Z",
  end: "2099-06-22T13:00:00.000Z",
};
const NINE_LOCAL = {
  start: "2099-06-22T09:00:00-03:00",
  end: "2099-06-22T10:00:00-03:00",
};

function calendar(config: Record<string, unknown> = {}, scheduleZone?: string) {
  const h = calendarHarness({ tenantId, db: appDb });
  const recorded: string[] = [];
  const over: Partial<ToolpackCtx> = {
    resolveBusinessHours: async () =>
      scheduleZone
        ? { windows: [], exceptions: [], timezone: scheduleZone }
        : null,
    appointmentBooked: async (a) => {
      recorded.push(a.startISO);
    },
  };
  const call = async (name: string, input: Record<string, unknown>) =>
    JSON.parse(
      (await h
        .tool(
          name,
          {
            timeZone: "America/Sao_Paulo",
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
            createMeetLink: false,
            ...config,
          },
          over,
        )
        .invoke(input)) as string,
    );
  const own = async (id: string, times: { start: string; end: string }) =>
    h.own(h.fake.addEvent({ id, ...times }));
  const written = () =>
    h.fake.calls
      .filter((c) => c.tool === "create_event" || c.tool === "update_event")
      .flatMap((c) => (c.args.startTime ? [c.args.startTime] : []));
  return { call, own, written, recorded };
}

describe.skipIf(!dbUp)("calendar tools answer in the timezone in use", () => {
  test("the hour copied from a slot, without its offset, books the slot's own instant", async () => {
    const { call, written } = calendar();
    const { slots } = await call("calendar_check_availability", {
      timeMin: "2099-06-22T00:00:00-03:00",
      timeMax: "2099-06-23T00:00:00-03:00",
    });
    const ten = slots.find((s: { label: string }) => s.label.endsWith("10:00"));
    await call("calendar_create_event", {
      summary: "Consulta",
      start: ten.start.slice(0, 19),
      end: ten.end.slice(0, 19),
    });
    expect(written()).toEqual(["2099-06-22T10:00:00-03:00"]);
  });

  test("a listed appointment is local, and an all-day one stays a date", async () => {
    const { call, own } = calendar();
    await own("day", { start: "2099-06-22", end: "2099-06-23" });
    await own("timed", NINE_UTC);
    const listed = await call("calendar_list_events", {});
    expect(listed).toMatchObject([
      { id: "day", start: "2099-06-22", end: "2099-06-23" },
      { id: "timed", ...NINE_LOCAL },
    ]);
  });

  test("the replies to a create and to an update are local", async () => {
    const { call, own } = calendar();
    await own("ev_1", NINE_UTC);
    expect(
      await call("calendar_update_event", { eventId: "ev_1", summary: "Novo" }),
    ).toMatchObject(NINE_LOCAL);
    const TEN = {
      start: "2099-06-22T10:00:00-03:00",
      end: "2099-06-22T11:00:00-03:00",
    };
    expect(
      await call("calendar_create_event", { summary: "Consulta", ...TEN }),
    ).toMatchObject(TEN);
  });

  test("the start recorded for the prompt and the reminders is local", async () => {
    const { call, own, recorded } = calendar();
    await own("ev_1", NINE_UTC);
    await call("calendar_update_event", {
      eventId: "ev_1",
      start: "2099-06-22T14:00:00Z",
      end: "2099-06-22T15:00:00Z",
    });
    await call("calendar_create_event", {
      summary: "Consulta",
      start: NINE_UTC.start,
      end: NINE_UTC.end,
    });
    expect(recorded).toEqual(["2099-06-22T11:00:00-03:00", NINE_LOCAL.start]);
  });

  test("a schedule in another timezone than the integration's decides every time read and written", async () => {
    const { call, own, written } = calendar(
      { businessHoursId: "1" },
      "America/Manaus",
    );
    await own("ev_1", NINE_UTC);
    const EIGHT = {
      start: "2099-06-22T08:00:00-04:00",
      end: "2099-06-22T09:00:00-04:00",
    };
    expect((await call("calendar_list_events", {}))[0]).toMatchObject(EIGHT);
    // The current times resent beside a rename are not a move, so they write no start.
    await call("calendar_update_event", {
      eventId: "ev_1",
      summary: "Novo",
      start: "2099-06-22T08:00:00",
      end: "2099-06-22T09:00:00",
    });
    expect(written()).toEqual([]);
    expect(
      await call("calendar_update_event", {
        eventId: "ev_1",
        start: "2099-06-22T10:00:00",
        end: "2099-06-22T11:00:00",
      }),
    ).toMatchObject({
      start: "2099-06-22T10:00:00-04:00",
      end: "2099-06-22T11:00:00-04:00",
    });
    expect(
      await call("calendar_create_event", {
        summary: "Consulta",
        start: "2099-06-22T08:00:00",
        end: "2099-06-22T09:00:00",
      }),
    ).toMatchObject(EIGHT);
    expect(written()).toEqual(["2099-06-22T10:00:00-04:00", EIGHT.start]);
  });

  test("a search without an offset covers the schedule's day, whatever the server's timezone", async () => {
    const { call, own } = calendar({ businessHoursId: "1" }, "America/Manaus");
    await own("late", {
      start: "2099-06-22T22:00:00-04:00",
      end: "2099-06-22T23:00:00-04:00",
    });
    const starts = async (timeMin: string, timeMax: string) => {
      const { slots } = await call("calendar_check_availability", {
        timeMin,
        timeMax,
      });
      return slots.map((s: { start: string }) => s.start);
    };
    const day = await starts(
      "2099-06-22T00:00:00-04:00",
      "2099-06-23T00:00:00-04:00",
    );
    expect(day).toHaveLength(23);
    expect(day[0]).toBe("2099-06-22T00:00:00-04:00");
    expect(await starts("2099-06-22T00:00:00", "2099-06-23T00:00:00")).toEqual(
      day,
    );
    expect(await starts("2099-06-22", "2099-06-22")).toEqual(day);
    expect(await starts("2099-06-22T10:00", "2099-06-22T12:00")).toEqual([
      "2099-06-22T10:00:00-04:00",
      "2099-06-22T11:00:00-04:00",
    ]);
  });

  test("the day the clocks go back, 25 hours long, is still one day", async () => {
    const { call } = calendar({ timeZone: "America/New_York" });
    const { slots } = await call("calendar_check_availability", {
      timeMin: "2099-11-01",
      timeMax: "2099-11-01",
    });
    expect(slots).toHaveLength(25);
    expect(slots.at(-1).end).toBe("2099-11-02T00:00:00-05:00");
  });

  test("a configured timezone Intl does not know leaves Google's own time in the reply", async () => {
    const { call, own } = calendar({ timeZone: "Brasilia" });
    await own("ev_1", NINE_UTC);
    expect(
      await call("calendar_update_event", { eventId: "ev_1", summary: "Novo" }),
    ).toMatchObject(NINE_UTC);
  });
});
