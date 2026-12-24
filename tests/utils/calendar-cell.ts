import {
  cancelAppointmentRecord,
  recordAppointment,
} from "@/modules/appointments/record";
import {
  getToolpack,
  type ToolpackCtx,
} from "@/modules/integrations/toolpacks";
import {
  at,
  type CalendarSuite,
  HOUSE_CALENDAR,
  ROOM_CALENDAR,
  said,
} from "./calendar-suite";
import { fakeGoogleCalendarRest } from "./fake-google-calendar-rest";

// One booking, one state of its event and of its record, one tool call. The booking was recorded on A.
// B is the other calendar the integration allows.

export const A = HOUSE_CALENDAR;
export const B = ROOM_CALENDAR;

export const OPS = {
  list: ["calendar_list_events", {}],
  cancel: ["calendar_cancel_event", {}],
  move: ["calendar_update_event", { start: at("14:00"), end: at("15:00") }],
  confirm: ["calendar_confirm_appointment", {}],
} as const;
export type Op = keyof typeof OPS;

export const RECORDS = ["standing", "reset", "cancelled"] as const;
export type RecordState = (typeof RECORDS)[number];
export const PATHS = [
  "mcp",
  "back, booked over REST",
  "back, booked over MCP",
] as const;
export type Path = (typeof PATHS)[number];

export interface Cell {
  path: Path;
  record: RecordState;
  // The start on the record, and a name for it.
  recorded: string;
  when?: string;
  // Where the event is, or null on neither. What A keeps of one that is not there: `left` is what REST
  // answers of an event deleted or moved away, which over MCP is the same as none.
  on: typeof A | typeof B | null;
  trace: "left" | "none" | "copy";
  start: string;
  title: string;
  // A read that fails: for now, on the event alone, or for good, on the whole calendar. One the account
  // does not see answers "not found" to everything, as for an event that is not there.
  fails: { on: string; how: "transient" | "denied" | "unseen" } | null;
}

export function legacyTool(
  s: CalendarSuite,
  rest: ReturnType<typeof fakeGoogleCalendarRest>,
  contact: bigint,
  name: string,
  over: Partial<ToolpackCtx> = {},
) {
  const [tool] =
    getToolpack("GOOGLE_CALENDAR")?.build(
      {
        instanceId: 1n,
        catalogType: "GOOGLE_CALENDAR",
        config: { calendarIds: [A, B] },
        credentialRef: "vault:1",
        enabledTools: [name],
      },
      {
        tenantId: s.tenantId(),
        base: s.app,
        threadId: `${s.tenantId()}:1:${contact}`,
        contactDbId: contact,
        resolveCredential: async () => "tok",
        resolveGoogleAccess: async () => ({
          token: "tok",
          account: "clinica@example.com",
          subject: null,
          clientId: "c",
        }),
        assertSafe: async () => undefined,
        fetchImpl: rest.fetchImpl,
        ...over,
      } as ToolpackCtx,
    ) ?? [];
  if (!tool) throw new Error(`no ${name}`);
  return tool;
}

let seq = 0;

export async function runCell(
  s: CalendarSuite,
  cell: Cell,
  op: Op,
  listed: string = A,
) {
  const n = ++seq;
  const contact = BigInt(n);
  const id = `cell${s.tenantId()}x${n}`;
  const booked = {
    tenantId: s.tenantId(),
    threadId: `${s.tenantId()}:1:${n}`,
    externalId: id,
    startISO: cell.recorded,
    summary: "Consulta",
    calendarId: A,
    contactId: contact,
    credentialRef: "vault:1",
    googleAccount: "clinica@example.com",
    googlePath: "mcp" as const,
    base: s.app,
  };
  await recordAppointment(booked);
  const now = new Date();
  if (cell.record !== "standing")
    await s.su.appointment.updateMany({
      where: { tenantId: s.tenantId(), externalId: id },
      data: {
        cancelledAt: now,
        legacyResetAt: cell.record === "reset" ? now : null,
      },
    });
  const end = new Date(Date.parse(cell.start) + 3_600_000).toISOString();
  const [name, args] = OPS[op];
  const input = {
    ...args,
    ...(op === "list" ? {} : { eventId: id }),
    calendarId: listed,
  };
  const over: Partial<ToolpackCtx> = {
    cancelAppointment: (e) => cancelAppointmentRecord(s.tenantId(), e, s.app),
    appointmentBooked: async (b) => {
      await recordAppointment({
        ...booked,
        startISO: b.startISO,
        calendarId: b.calendarId,
      });
      return true;
    },
  };
  let out: string;
  let writes: string[];
  let calls: number;
  if (cell.path === "mcp") {
    const h = s.harness(contact);
    const add = (calendarId: string) =>
      h.fake.addEvent({
        id,
        summary: cell.title,
        calendarId,
        start: cell.start,
        end,
      });
    if (cell.on !== A && cell.trace === "copy")
      add(A).organizer = { email: cell.on ?? "fora@example.com" };
    if (cell.on) add(cell.on);
    h.fake.refuse = (tool, a) =>
      cell.fails &&
      a.calendarId === cell.fails.on &&
      (cell.fails.how !== "transient" || tool === "get_event")
        ? cell.fails.how === "unseen"
          ? {
              isError:
                "The requested event could not be found or has been deleted.",
            }
          : { http: cell.fails.how === "denied" ? 403 : 503 }
        : null;
    out = said(await h.tool(name, { calendarIds: [A, B] }, over).invoke(input));
    writes = h.fake
      .callsTo("update_event")
      .map((c) => String(c.args.calendarId));
    calls =
      h.fake.callsTo("get_event").length + h.fake.callsTo("list_events").length;
  } else {
    const rest = fakeGoogleCalendarRest();
    const event = () => ({
      id,
      summary: cell.title,
      start: { dateTime: cell.start },
      end: { dateTime: end },
      ...(cell.path === "back, booked over REST"
        ? {
            extendedProperties: {
              private: { secv4Contact: `${s.tenantId()}:${contact}` },
            },
          }
        : {}),
    });
    if (cell.on !== A && cell.trace === "left")
      rest.add({ ...event(), calendarId: A, status: "cancelled" });
    if (cell.on !== A && cell.trace === "copy")
      rest.add({
        id,
        calendarId: A,
        organizer: { email: cell.on ?? "fora@example.com" },
        start: { dateTime: cell.start },
        end: { dateTime: end },
      });
    if (cell.on) rest.add({ ...event(), calendarId: cell.on });
    rest.refuse = (c) =>
      cell.fails &&
      c.calendarId === cell.fails.on &&
      (cell.fails.how !== "transient" || c.eventId)
        ? {
            status: { transient: 503, denied: 403, unseen: 404 }[
              cell.fails.how
            ],
          }
        : null;
    out = said(await legacyTool(s, rest, contact, name, over).invoke(input));
    writes = rest.calls
      .filter((c) => c.method !== "GET")
      .map((c) => c.calendarId);
    calls = rest.calls.length;
  }
  const row = await s.row(id);
  return {
    id,
    out,
    writes: [...new Set(writes)],
    calls,
    record: (row?.standing
      ? "standing"
      : row?.marked
        ? "reset"
        : "cancelled") as RecordState,
    recordedOn: row?.calendarId,
  };
}
