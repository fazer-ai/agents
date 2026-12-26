// A Google Calendar REST API in memory, for the legacy integration and what surrounds it: events by
// calendar, with the private properties a PATCH merges (null removes one) and a list filters by.

export interface RestEvent {
  id: string;
  calendarId: string;
  summary?: string;
  status?: string;
  start: { dateTime: string };
  end: { dateTime: string };
  // As Google sends it: `self` comes only on the calendar that organizes the event, and is left out of
  // a guest's copy. By default the event's own calendar organizes it.
  organizer?: { email: string; self?: true };
  extendedProperties?: { private: Record<string, string> };
}

export interface RestCall {
  method: string;
  calendarId: string;
  eventId: string | null;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
}

export interface FakeRestCalendar {
  events: RestEvent[];
  calls: RestCall[];
  // Answers a call instead of the fake: a status, with an optional body.
  refuse: (call: RestCall) => { status: number; json?: unknown } | null;
  add: (ev: Partial<RestEvent> & { id: string }) => RestEvent;
  // Leaves an event as Google's reference says a calendar answers for one that left it: still there by
  // id, cancelled, and out of the lists. Deleting does that; moving also puts it on the other calendar.
  remove: (id: string) => void;
  move: (id: string, to: string) => void;
  stampOf: (id: string) => string | null;
  fetchImpl: typeof fetch;
}

const ORIGIN = "https://www.googleapis.com/calendar/v3/calendars/";
const FREE_BUSY = "https://www.googleapis.com/calendar/v3/freeBusy";

export function fakeGoogleCalendarRest(): FakeRestCalendar {
  const fake: FakeRestCalendar = {
    events: [],
    calls: [],
    refuse: () => null,
    add(ev) {
      const full: RestEvent = {
        calendarId: "primary",
        summary: "Consulta",
        status: "confirmed",
        start: { dateTime: "2099-06-22T10:00:00-03:00" },
        end: { dateTime: "2099-06-22T11:00:00-03:00" },
        ...ev,
      };
      fake.events.push(full);
      return full;
    },
    remove(id) {
      const ev = fake.events.find((e) => e.id === id);
      if (ev) ev.status = "cancelled";
    },
    move(id, to) {
      const ev = fake.events.find((e) => e.id === id) as RestEvent;
      fake.events.push({ ...ev, calendarId: to });
      ev.status = "cancelled";
    },
    stampOf: (id) =>
      fake.events.find((e) => e.id === id && e.status !== "cancelled")
        ?.extendedProperties?.private.secv4Contact ?? null,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input instanceof Request ? input.url : input);
      // Nobody is busy: what a move is judged by is not what this fake is for.
      if (href === FREE_BUSY) {
        const { items } = JSON.parse(String(init?.body)) as {
          items: { id: string }[];
        };
        return Response.json({
          calendars: Object.fromEntries(items.map((i) => [i.id, { busy: [] }])),
        });
      }
      if (!href.startsWith(ORIGIN))
        throw new Error(`not the REST API: ${href}`);
      const url = new URL(href);
      const [calendarId, , eventId] = url.pathname
        .slice("/calendar/v3/calendars/".length)
        .split("/")
        .map(decodeURIComponent);
      const call: RestCall = {
        method: init?.method ?? "GET",
        calendarId: calendarId as string,
        eventId: eventId ?? null,
        query: url.searchParams,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      };
      fake.calls.push(call);
      const no = fake.refuse(call);
      if (no) return Response.json(no.json ?? {}, { status: no.status });
      const here = fake.events.filter(
        (e) => e.calendarId === call.calendarId && e.status !== "cancelled",
      );
      if (!call.eventId) {
        const wanted = call.query.get("privateExtendedProperty")?.split("=");
        const items = wanted
          ? here.filter(
              (e) =>
                e.extendedProperties?.private[wanted[0] as string] ===
                wanted[1],
            )
          : here;
        return Response.json({ items });
      }
      const ev = fake.events.find(
        (e) => e.calendarId === call.calendarId && e.id === call.eventId,
      );
      if (!ev) return Response.json({}, { status: 404 });
      if (call.method === "DELETE") {
        ev.status = "cancelled";
        return new Response(null, { status: 204 });
      }
      if (call.method === "PATCH") {
        const { extendedProperties, ...rest } = (call.body ?? {}) as {
          extendedProperties?: { private?: Record<string, string | null> };
        };
        Object.assign(ev, rest);
        const kept = { ...ev.extendedProperties?.private };
        for (const [k, v] of Object.entries(extendedProperties?.private ?? {}))
          if (v === null) delete kept[k];
          else kept[k] = v;
        ev.extendedProperties = { private: kept };
      }
      const { calendarId: at, ...sent } = ev;
      return Response.json({ organizer: { email: at, self: true }, ...sent });
    }) as unknown as typeof fetch,
  };
  return fake;
}
