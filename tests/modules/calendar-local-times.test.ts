import { describe, expect, test } from "bun:test";
import type { PrismaClient } from "@/../generated/prisma/client";
import { googleCalendarToolpack } from "@/modules/integrations/toolpacks/google-calendar";

// Every time a calendar tool hands the model is in the timezone in use, with its offset. Google
// answers in the calendar's own zone, so the fake one here answers in UTC.

type Written = { start: { dateTime: string; timeZone: string } };

const CUSTOMER = { extendedProperties: { private: { secv4Contact: "1:7" } } };
const NINE_UTC = {
  start: { dateTime: "2099-06-22T12:00:00Z" },
  end: { dateTime: "2099-06-22T13:00:00Z" },
};
const ALL_DAY = { start: { date: "2099-06-22" }, end: { date: "2099-06-23" } };

function calendar(config: Record<string, unknown> = {}) {
  const written: Written[] = [];
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const u = String(url);
    if (u.includes("/freeBusy"))
      return Response.json({ calendars: { primary: { busy: [] } } });
    if (init?.method === "POST" || init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Partial<Written>;
      if (body.start) written.push(body as Written);
      return Response.json({ id: "ev_1", ...NINE_UTC });
    }
    if (u.includes("/events/"))
      return Response.json({ id: "ev_1", ...CUSTOMER, ...NINE_UTC });
    return Response.json({
      items: [
        { id: "timed", ...CUSTOMER, ...NINE_UTC },
        { id: "day", ...CUSTOMER, ...ALL_DAY },
      ],
    });
  }) as unknown as typeof fetch;
  const call = async (name: string, input: Record<string, unknown>) => {
    const [tool] = googleCalendarToolpack.build(
      {
        instanceId: 1n,
        catalogType: "GOOGLE_CALENDAR",
        config: {
          calendarIds: ["primary"],
          timeZone: "America/Sao_Paulo",
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
          createMeetLink: false,
          ...config,
        },
        credentialRef: "gcal-cred",
        enabledTools: [name],
      },
      {
        tenantId: 1n,
        base: undefined as unknown as PrismaClient,
        threadId: "1:1:1",
        contactDbId: 7n,
        resolveCredential: async () => "tok_live",
        assertSafe: async () => undefined,
        fetchImpl,
      },
    );
    return JSON.parse((await tool?.invoke(input)) as string);
  };
  return { call, written };
}

const NINE_LOCAL = {
  start: "2099-06-22T09:00:00-03:00",
  end: "2099-06-22T10:00:00-03:00",
};

describe("calendar tools answer in the timezone in use", () => {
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
    expect(written[0]?.start).toEqual({
      dateTime: "2099-06-22T10:00:00",
      timeZone: "America/Sao_Paulo",
    });
  });

  test("a listed appointment is local, and an all-day one stays a date", async () => {
    const listed = await calendar().call("calendar_list_events", {});
    expect(listed[0]).toMatchObject(NINE_LOCAL);
    expect(listed[1]).toMatchObject({ start: "2099-06-22", end: "2099-06-23" });
  });

  test("the replies to a create and to an update are local", async () => {
    const { call } = calendar();
    expect(
      await call("calendar_create_event", {
        summary: "Consulta",
        ...NINE_LOCAL,
      }),
    ).toMatchObject(NINE_LOCAL);
    expect(
      await call("calendar_update_event", { eventId: "ev_1", summary: "Novo" }),
    ).toMatchObject(NINE_LOCAL);
  });

  test("a configured timezone Intl does not know leaves Google's own time in the reply", async () => {
    const { call } = calendar({ timeZone: "Brasilia" });
    expect(
      await call("calendar_update_event", { eventId: "ev_1", summary: "Novo" }),
    ).toMatchObject({ start: NINE_UTC.start.dateTime });
  });
});
