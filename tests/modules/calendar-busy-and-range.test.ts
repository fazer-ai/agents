import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, listedIds, said } from "../utils/calendar-suite";

const s = await calendarSuite();
beforeAll(() => s.start("gcal-range"));
afterAll(() => s.stop());
describe.skipIf(!s.dbUp)("what takes a calendar's time", () => {
  test("an invitation the calendar's owner declined leaves its hour free, for the offer and for the booking", async () => {
    const h = s.harness(1n);
    const ev = h.fake.addEvent({
      start: at("14:00"),
      end: at("15:00"),
      attendees: [
        {
          email: "clinica@example.com",
          self: true,
          responseStatus: "declined",
        },
        { email: "outra@example.com", responseStatus: "accepted" },
      ],
    });
    const ask = { summary: "Consulta", start: at("14:00"), end: at("15:00") };
    const offered = said(
      await h.tool("calendar_check_availability").invoke({
        timeMin: at("14:00"),
        timeMax: at("15:00"),
        durationMinutes: 60,
      }),
    );
    const booked = said(
      await h
        .tool("calendar_create_event", { createMeetLink: false })
        .invoke(ask),
    );
    expect(offered).toContain("14:00");
    expect(booked).toContain('"id"');
    // Someone else's refusal says nothing about the owner's hour.
    h.fake.events.splice(0, h.fake.events.length, ev);
    ev.attendees = [
      { email: "clinica@example.com", self: true, responseStatus: "accepted" },
      { email: "outra@example.com", responseStatus: "declined" },
    ];
    expect(
      said(
        await h
          .tool("calendar_create_event", { createMeetLink: false })
          .invoke(ask),
      ),
    ).toContain("not a bookable");
  });

  test("moving a booking that takes no time never hides who took that hour since", async () => {
    const outcomes: boolean[] = [];
    for (const [i, how] of ["declined", "free"].entries()) {
      const h = s.harness(BigInt(20 + i));
      const mine = h.fake.addEvent({
        start: at("10:00"),
        end: at("11:00"),
        ...(how === "free"
          ? { availability: "AVAILABILITY_FREE" }
          : {
              attendees: [
                {
                  email: "clinica@example.com",
                  self: true,
                  responseStatus: "declined",
                },
              ],
            }),
      });
      await h.own(mine);
      h.fake.addEvent({ start: at("10:00"), end: at("11:00") });
      const out = said(
        await h.tool("calendar_update_event").invoke({
          eventId: mine.id,
          start: at("10:30"),
          end: at("11:30"),
        }),
      );
      outcomes.push(out.includes("not a bookable"));
    }
    expect(outcomes).toEqual([true, true]);
  });

  test("a legacy all-day appointment does not collide with itself when the calendar is in another zone", async () => {
    const h = s.harness(2n);
    h.fake.calendars = [
      { id: "primary", summary: "Agenda", timeZone: "Asia/Tokyo" },
    ];
    const ev = h.fake.addEvent({ start: "2099-06-22", end: "2099-06-23" });
    await h.own(ev);
    // 22/06 in Tokyo is 21/06 12:00 to 22/06 12:00 in São Paulo.
    const out = said(
      await h
        .tool("calendar_update_event", { timeZone: "America/Sao_Paulo" })
        .invoke({
          eventId: ev.id,
          start: at("13:00", "2099-06-21"),
          end: at("14:00", "2099-06-21"),
        }),
    );
    expect(out).toContain('"id"');
  });
});

describe.skipIf(!s.dbUp)("the range of a listing", () => {
  const TOKYO = {
    windows: [],
    exceptions: [],
    timezone: "Asia/Tokyo",
  };
  test("bounds without an offset are read in the schedule's zone, or the integration's without one", async () => {
    const h = s.harness(3n);
    // 23:00 in São Paulo, past midnight in UTC and in Tokyo.
    const late = h.fake.addEvent({
      start: at("23:00"),
      end: "2099-06-23T00:00:00-03:00",
    });
    await h.own(late);
    const list = async (
      args: Record<string, unknown>,
      config: Record<string, unknown> = { timeZone: "America/Sao_Paulo" },
      over = {},
    ) =>
      listedIds(await h.tool("calendar_list_events", config, over).invoke(args))
        .length;
    const day = {
      timeMin: "2099-06-22T00:00:00",
      timeMax: "2099-06-22T23:59:59",
    };
    const dates = { timeMin: "2099-06-22", timeMax: "2099-06-22" };
    const before = { timeMin: "2099-06-20", timeMax: "2099-06-21" };
    const next = {
      timeMin: "2099-06-23T00:00:00",
      timeMax: "2099-06-23T23:59:59",
    };
    const tokyo = [
      { businessHoursId: "1", timeZone: "America/Sao_Paulo" },
      { resolveBusinessHours: async () => TOKYO },
    ] as const;
    expect({
      day: await list(day),
      dates: await list(dates),
      before: await list(before),
      after: await list({ timeMin: "2099-06-23" }),
      next: await list(next),
      dayTokyo: await list(day, ...tokyo),
      nextTokyo: await list(next, ...tokyo),
      offset: await list(
        { timeMin: "2099-06-23T01:00:00Z", timeMax: "2099-06-23T03:00:00Z" },
        ...tokyo,
      ),
    }).toEqual({
      day: 1,
      dates: 1,
      before: 0,
      after: 0,
      next: 0,
      dayTokyo: 0,
      nextTokyo: 1,
      offset: 1,
    });
  });
});
