import { zonedWallClock } from "@/modules/integrations/toolpacks/calendar-slots";

// An in-memory Google Calendar behind the MCP wire (`calendarmcp.googleapis.com/mcp/v1self`), for
// tests of everything that reads or writes a calendar: the six tools, the reminder and the picker.
// It answers the five tools the server lists (list_events, get_event, create_event, update_event,
// list_calendars) in the shapes recorded in tests/fixtures/google-mcp, keeps every request, and
// records any request to another host in `foreign`, which is how a test proves no REST call left.

export interface FakeEvent {
  id: string;
  calendarId: string;
  summary: string;
  description?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  status?: string;
  transparency?: "transparent" | "opaque";
  availability?: string;
  attendees?: Array<{
    email: string;
    self?: boolean;
    organizer?: boolean;
    responseStatus?: string;
  }>;
  conferenceData?: Record<string, unknown>;
  conferenceUrl?: string;
  recurringEventId?: string;
  eventType?: string;
  created?: string;
  creator?: { email: string };
  // As Google sends it: `self` comes only on the calendar that organizes the event, and is left out of
  // a guest's copy. By default the event's own calendar organizes it, and one seen without its title
  // names nobody.
  organizer?: { email: string; self?: true };
}

export interface FakeCall {
  url: string;
  tool: string;
  args: Record<string, unknown>;
  authorization: string | null;
  headers: Headers;
}

// What a test can make Google answer instead of doing the call. `approval` is the measured
// `-32021` MissingRequiredClientCapability; `isError` is a tool error with that text; `answer` is a
// successful result carrying that object, whatever the call asked for. `lost` does the call and then
// drops the connection; `garbled` does it and answers what no client can read. `admin` is a Workspace
// administrator's policy refusing the action.
export type FakeRefusal =
  | "approval"
  | "admin"
  | "lost"
  | "garbled"
  | { isError: string }
  | { http: number; body?: unknown }
  | { answer: unknown };

export interface FakeGoogleCalendar {
  fetchImpl: typeof fetch;
  calls: FakeCall[];
  foreign: string[];
  // The account the events it creates are made by, as Google names it in `creator`.
  account: string;
  // Ids of the events it creates start with this: Google's are unique across calendars.
  idPrefix: string;
  events: FakeEvent[];
  calendars: Array<{ id: string; summary: string; timeZone?: string }>;
  addEvent(e: Partial<FakeEvent> & { start: string; end: string }): FakeEvent;
  refuse: (tool: string, args: Record<string, unknown>) => FakeRefusal | null;
  callsTo(tool: string): FakeCall[];
  // How a 200 is framed: one JSON body, or the same JSON-RPC message as a text/event-stream event.
  transport: "json" | "sse";
}

const DEFAULT_TZ = "America/Sao_Paulo";

// Measured on the live server: with a `timeZone` argument the offset is
// DROPPED and the wall clock read in that zone, the repeated DST hour as its first occurrence.
// Without one, the offset is honored exactly.
function instant(wall: unknown, tz: unknown): string | null {
  if (typeof wall !== "string") return null;
  const OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;
  if (OFFSET.test(wall) && typeof tz !== "string") {
    const ms = Date.parse(wall);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  const { ms, exists } = zonedWallClock(
    wall.replace(OFFSET, ""),
    typeof tz === "string" ? tz : DEFAULT_TZ,
  );
  return exists ? new Date(ms).toISOString() : null;
}

// An all-day date is a day of its calendar's zone.
function rangeMs(t: FakeEvent["start"], tz = DEFAULT_TZ): number {
  if (t.dateTime) return Date.parse(t.dateTime);
  if (t.date) return zonedWallClock(`${t.date}T00:00:00`, tz).ms;
  return Number.NaN;
}

function rpcResult(body: unknown, id: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result: body });
}

function ok(obj: unknown, id: unknown): Response {
  return rpcResult(
    {
      content: [{ type: "text", text: JSON.stringify(obj) }],
      structuredContent: obj,
      resultType: "complete",
    },
    id,
  );
}

function toolError(text: string, id: unknown): Response {
  return rpcResult(
    {
      content: [{ type: "text", text }],
      isError: true,
      resultType: "complete",
    },
    id,
  );
}

const NOT_FOUND = "The requested event could not be found or has been deleted.";

export function fakeGoogleCalendar(
  init: {
    calendars?: Array<{ id: string; summary: string; timeZone?: string }>;
  } = {},
): FakeGoogleCalendar {
  let seq = 0;
  const fake: FakeGoogleCalendar = {
    calls: [],
    foreign: [],
    account: "clinica@example.com",
    idPrefix: "ev_",
    events: [],
    calendars: init.calendars ?? [{ id: "primary", summary: "Agenda" }],
    refuse: () => null,
    transport: "json",
    callsTo: (tool) => fake.calls.filter((c) => c.tool === tool),
    addEvent(e) {
      seq += 1;
      const ev: FakeEvent = {
        id: e.id ?? `ev_seed_${seq}`,
        calendarId: e.calendarId ?? "primary",
        summary: e.summary ?? "Evento",
        start: { dateTime: e.start },
        end: { dateTime: e.end },
        ...(e.transparency ? { transparency: e.transparency } : {}),
        ...(e.availability ? { availability: e.availability } : {}),
        ...(e.attendees ? { attendees: e.attendees } : {}),
        ...(e.status ? { status: e.status } : {}),
        ...(e.eventType ? { eventType: e.eventType } : {}),
      };
      if (/^\d{4}-\d{2}-\d{2}$/.test(e.start)) {
        ev.start = { date: e.start };
        ev.end = { date: e.end };
      }
      fake.events.push(ev);
      return ev;
    },
    fetchImpl: (async (input: string | URL | Request, rinit?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://calendarmcp.googleapis.com/")) {
        fake.foreign.push(url);
        return new Response("unexpected host", { status: 599 });
      }
      const headers = new Headers(rinit?.headers);
      const body = JSON.parse(String(rinit?.body ?? "{}")) as {
        id?: unknown;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const tool = body.params?.name ?? "";
      const args = body.params?.arguments ?? {};
      fake.calls.push({
        url,
        tool,
        args,
        authorization: headers.get("authorization"),
        headers,
      });
      const refusal = fake.refuse(tool, args);
      if (refusal === "approval") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            error: {
              code: -32021,
              message:
                "Não foi possível concluir a ação. Ela exige confirmação do usuário.",
              data: { requiredCapabilities: { elicitation: { form: {} } } },
            },
          },
          { status: 400 },
        );
      }
      if (refusal === "admin")
        return frame(
          rpcResult(
            {
              content: [
                {
                  type: "text",
                  text: "Action could not be completed. Your administrator has blocked third-party agents from performing this action.",
                },
              ],
              _meta: {
                "google.com/error": {
                  details: [{ reason: "AdminPolicyBlock" }],
                },
              },
              isError: true,
              resultType: "complete",
            },
            body.id,
          ),
        );
      if (refusal === "lost" || refusal === "garbled") {
        answer(tool, args, body.id);
        if (refusal === "lost") throw new Error("socket hang up");
        return new Response("<html>", { status: 200 });
      }
      if (refusal && "isError" in refusal)
        return frame(toolError(refusal.isError, body.id));
      if (refusal && "http" in refusal)
        return Response.json(refusal.body ?? {}, { status: refusal.http });
      if (refusal && "answer" in refusal)
        return frame(ok(refusal.answer, body.id));
      return frame(answer(tool, args, body.id));
    }) as unknown as typeof fetch,
  };

  async function frame(res: Response): Promise<Response> {
    if (fake.transport === "json" || res.status !== 200) return res;
    const text = await res.text();
    return new Response(`event: message\ndata: ${text}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  function find(args: Record<string, unknown>): FakeEvent | undefined {
    const cal =
      typeof args.calendarId === "string" ? args.calendarId : "primary";
    return fake.events.find(
      (e) => e.id === args.eventId && e.calendarId === cal,
    );
  }

  function project(e: FakeEvent): Record<string, unknown> {
    const { calendarId, ...rest } = e;
    return {
      ...(typeof e.summary === "string"
        ? {
            organizer: {
              email: calendarId === "primary" ? fake.account : calendarId,
              self: true,
            },
          }
        : {}),
      ...rest,
      status: e.status ?? "confirmed",
      htmlLink: `https://calendar.example/${e.id}`,
      eventType: e.eventType ?? "DEFAULT",
    };
  }

  function answer(
    tool: string,
    args: Record<string, unknown>,
    id: unknown,
  ): Response {
    switch (tool) {
      case "list_calendars": {
        const size = typeof args.pageSize === "number" ? args.pageSize : 100;
        const from = Number(args.pageToken ?? 0);
        const next = from + size < fake.calendars.length ? from + size : null;
        return ok(
          {
            calendars: fake.calendars.slice(from, from + size),
            ...(next ? { nextPageToken: String(next) } : {}),
          },
          id,
        );
      }
      case "get_event": {
        const e = find(args);
        return e ? ok(project(e), id) : toolError(NOT_FOUND, id);
      }
      case "list_events": {
        const cal =
          typeof args.calendarId === "string" ? args.calendarId : "primary";
        const from = instant(args.startTime, args.timeZone);
        const to = instant(args.endTime, args.timeZone);
        const fromMs = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
        const toMs = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
        // Google's own default when no type is named.
        const types = Array.isArray(args.eventType)
          ? (args.eventType as string[])
          : ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "FROM_GMAIL"];
        const zone =
          fake.calendars.find((c) => c.id === cal)?.timeZone ?? DEFAULT_TZ;
        const all = fake.events
          .filter((e) => e.calendarId === cal)
          .filter((e) => types.includes(e.eventType ?? "DEFAULT"))
          .filter(
            (e) =>
              rangeMs(e.end, zone) > fromMs && rangeMs(e.start, zone) < toMs,
          )
          .sort((a, b) => rangeMs(a.start) - rangeMs(b.start));
        const size = typeof args.pageSize === "number" ? args.pageSize : 100;
        const offset =
          typeof args.pageToken === "string" ? Number(args.pageToken) : 0;
        const page = all.slice(offset, offset + size);
        const next = offset + size < all.length ? String(offset + size) : null;
        return ok(
          {
            events: page.map(project),
            timeZone: zone,
            ...(next ? { nextPageToken: next } : {}),
          },
          id,
        );
      }
      case "create_event": {
        seq += 1;
        const tz = args.timeZone;
        const ev: FakeEvent = {
          id: `${fake.idPrefix}${seq}`,
          calendarId:
            typeof args.calendarId === "string" ? args.calendarId : "primary",
          summary: String(args.summary ?? ""),
          created: new Date().toISOString(),
          creator: { email: fake.account },
          start: {
            dateTime: instant(args.startTime, tz) ?? String(args.startTime),
            timeZone: typeof tz === "string" ? tz : DEFAULT_TZ,
          },
          end: {
            dateTime: instant(args.endTime, tz) ?? String(args.endTime),
            timeZone: typeof tz === "string" ? tz : DEFAULT_TZ,
          },
          availability:
            typeof args.availability === "string"
              ? args.availability
              : "AVAILABILITY_BUSY",
          ...(typeof args.description === "string"
            ? { description: args.description }
            : {}),
          ...(Array.isArray(args.attendees)
            ? {
                attendees: (args.attendees as Array<{ email: string }>).map(
                  (a) => ({ email: a.email }),
                ),
              }
            : {}),
          // The shape Google's MCP server returns, measured live: no `hangoutLink`, no
          // `entryPoints`, the room under `videoEntryPoint` plus the deprecated `conferenceUrl`.
          ...(args.addGoogleMeetUrl === true
            ? {
                conferenceData: {
                  solutionName: "Google Meet",
                  videoEntryPoint: {
                    uri: `https://meet.google.com/fak-${seq}`,
                  },
                },
                conferenceUrl: `https://meet.google.com/fak-${seq}`,
              }
            : {}),
        };
        fake.events.push(ev);
        return ok(project(ev), id);
      }
      case "update_event": {
        const e = find(args);
        if (!e) return toolError(NOT_FOUND, id);
        const tz = args.timeZone;
        if (typeof args.summary === "string") e.summary = args.summary;
        if (typeof args.description === "string")
          e.description = args.description;
        if (typeof args.startTime === "string")
          e.start = {
            dateTime: instant(args.startTime, tz) ?? args.startTime,
            timeZone: typeof tz === "string" ? tz : DEFAULT_TZ,
          };
        if (typeof args.endTime === "string")
          e.end = {
            dateTime: instant(args.endTime, tz) ?? args.endTime,
            timeZone: typeof tz === "string" ? tz : DEFAULT_TZ,
          };
        if (typeof args.availability === "string") {
          e.availability = args.availability;
          e.transparency =
            args.availability === "AVAILABILITY_FREE"
              ? "transparent"
              : "opaque";
        }
        if (Array.isArray(args.removedAttendeeEmails)) {
          const gone = new Set(args.removedAttendeeEmails as string[]);
          e.attendees = (e.attendees ?? []).filter((a) => !gone.has(a.email));
        }
        return ok(project(e), id);
      }
      default:
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool ${tool}` },
          },
          { status: 400 },
        );
    }
  }

  return fake;
}
