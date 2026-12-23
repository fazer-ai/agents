import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  calendarSuite,
  HOUSE_CALENDAR,
  listedIds,
  ROOM_CALENDAR,
  said,
} from "../utils/calendar-suite";
import { fakeGoogleCalendarRest } from "../utils/fake-google-calendar-rest";

// Where a booking's event can be when a tool looks for it, and what each tool then answers, writes and
// leaves on the record: with the MCP integration, and with the legacy one after a switch back. The
// booking was recorded on A, which is also the calendar the model names. B is the other one the
// integration allows. A legacy booking the MCP integration never wrote on is not here: that is the REST
// toolpack alone, as it always was.

const s = await calendarSuite();
const A = HOUSE_CALENDAR;
const B = ROOM_CALENDAR;

const OPS = {
  list: ["calendar_list_events", {}],
  cancel: ["calendar_cancel_event", {}],
  move: ["calendar_update_event", { start: at("14:00"), end: at("15:00") }],
  confirm: ["calendar_confirm_appointment", {}],
} as const;
type Op = keyof typeof OPS;

// What stands on each calendar. `left` is what REST answers of an event deleted or moved away: over MCP
// it is the same as none.
interface State {
  a: "event" | "copy" | "left" | "none" | "denied";
  b?: "event";
}
const STATES = {
  "where it was booked": { a: "event" },
  "moved to B": { a: "left", b: "event" },
  "moved to B, and A does not know it": { a: "none", b: "event" },
  "moved to B, and A kept a guest's copy": { a: "copy", b: "event" },
  "moved off the allowed calendars, and A kept a guest's copy": { a: "copy" },
  "deleted, or moved off the allowed calendars": { a: "left" },
  "on a calendar the account no longer reads": { a: "denied" },
} satisfies Record<string, State>;
type StateName = keyof typeof STATES;

// done: carried out on A, or listed there. followed: the same, on B. team: nothing changed, the team
// confirms. gone: no longer in the calendars, without saying who removed it. empty: an empty list.
// failed: an error, never an empty list.
type Said = "done" | "followed" | "team" | "gone" | "empty" | "failed";
type Row = Record<Op, Said>;
const all = (x: Said): Row => ({ list: x, cancel: x, move: x, confirm: x });

const WAY_BACK: Record<StateName, Row> = {
  "where it was booked": all("done"),
  "moved to B": all("team"),
  "moved to B, and A does not know it": all("team"),
  "moved to B, and A kept a guest's copy": all("team"),
  "moved off the allowed calendars, and A kept a guest's copy": all("team"),
  "deleted, or moved off the allowed calendars": {
    ...all("gone"),
    list: "empty",
  },
  "on a calendar the account no longer reads": {
    ...all("team"),
    list: "failed",
  },
};
const FOLLOWED: Row = { ...all("team"), list: "followed", cancel: "followed" };
const MCP: Record<StateName, Row> = {
  "where it was booked": all("done"),
  "moved to B": FOLLOWED,
  "moved to B, and A does not know it": FOLLOWED,
  "moved to B, and A kept a guest's copy": FOLLOWED,
  "moved off the allowed calendars, and A kept a guest's copy": all("team"),
  "deleted, or moved off the allowed calendars": {
    ...all("gone"),
    list: "empty",
  },
  "on a calendar the account no longer reads": all("failed"),
};

function saidOf(op: Op, out: string, id: string): Said | string {
  if (out.includes('"movedTo"')) return "followed";
  if (/team (will|has to) confirm/.test(out) && !out.includes("no longer"))
    return "team";
  if (out.includes("no longer stands")) return "gone";
  if (/returned HTTP|denied access/.test(out)) return "failed";
  if (op === "list")
    return out === "[]" ? "empty" : listedIds(out).includes(id) ? "done" : out;
  return /was cancelled\.|marked as confirmed|"id":/.test(out) ? "done" : out;
}

describe.skipIf(!s.dbUp)("where a booking's event can be", () => {
  beforeAll(() => s.start("gcal-states"));
  afterAll(() => s.stop());
  let seq = 0;

  async function run(
    path: "mcp" | "back, booked over REST" | "back, booked over MCP",
    state: State,
    op: Op,
  ) {
    const n = ++seq;
    const contact = BigInt(n);
    const id = `state${s.tenantId()}x${n}`;
    const threadId = `${s.tenantId()}:1:${n}`;
    const booked = {
      tenantId: s.tenantId(),
      threadId,
      externalId: id,
      startISO: at("10:00"),
      summary: "Consulta",
      calendarId: A,
      contactId: contact,
      credentialRef: "vault:1",
      googleAccount: "clinica@example.com",
      googlePath: "mcp" as const,
      base: s.app,
    };
    await recordAppointment(booked);
    const [name, args] = OPS[op];
    const input = {
      ...args,
      ...(op === "list" ? {} : { eventId: id }),
      calendarId: A,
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
    if (path === "mcp") {
      const h = s.harness(contact);
      const add = (calendarId: string) =>
        h.fake.addEvent({
          id,
          summary: "Consulta",
          calendarId,
          start: at("10:00"),
          end: at("11:00"),
        });
      if (state.a === "event" || state.a === "denied") add(A);
      if (state.a === "copy") add(A).organizer = { email: B };
      if (state.b) add(B);
      h.fake.refuse = (_tool, a) =>
        state.a === "denied" && a.calendarId === A ? { http: 403 } : null;
      out = said(
        await h.tool(name, { calendarIds: [A, B] }, over).invoke(input),
      );
      writes = h.fake
        .callsTo("update_event")
        .map((c) => String(c.args.calendarId));
    } else {
      const rest = fakeGoogleCalendarRest();
      const stamped =
        path === "back, booked over REST"
          ? {
              extendedProperties: {
                private: { secv4Contact: `${s.tenantId()}:${contact}` },
              },
            }
          : {};
      if (state.a === "copy")
        rest.add({ id, calendarId: A, organizer: { email: B } });
      else if (state.a !== "none")
        rest.add({ id, calendarId: A, ...structuredClone(stamped) });
      if (state.a === "left") rest.remove(id);
      if (state.b) rest.add({ id, calendarId: B, ...structuredClone(stamped) });
      rest.refuse = (c) =>
        state.a === "denied" && c.calendarId === A ? { status: 403 } : null;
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
            threadId,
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
      out = said(await tool?.invoke(input));
      writes = rest.calls
        .filter((c) => c.method !== "GET")
        .map((c) => c.calendarId);
    }
    const row = await s.row(id);
    return {
      says: saidOf(op, out, id),
      wrote: [...new Set(writes)],
      standing: row?.standing,
      recordedOn: row?.calendarId,
    };
  }

  for (const path of [
    "mcp",
    "back, booked over REST",
    "back, booked over MCP",
  ] as const)
    for (const [name, state] of Object.entries(STATES) as [StateName, State][])
      test(`${path}: ${name}`, async () => {
        const table = path === "mcp" ? MCP : WAY_BACK;
        for (const op of Object.keys(OPS) as Op[]) {
          const want = table[name][op];
          const got = await run(path, state, op);
          const cancelled =
            op === "cancel" && (want === "done" || want === "followed");
          // The way back closes a proven miss when it looks. The MCP one, on the cancel alone.
          const missed =
            want === "gone" || want === "empty"
              ? path !== "mcp" || op === "cancel"
              : false;
          const brought =
            path === "back, booked over MCP" &&
            op === "list" &&
            want === "done";
          expect({ op, ...got }).toEqual({
            op,
            // A cancel followed to B answers as one on A does: where it wrote tells them apart.
            says: op === "cancel" && want === "followed" ? "done" : want,
            wrote:
              want === "followed" && op === "cancel"
                ? [B]
                : (want === "done" && op !== "list") || brought
                  ? [A]
                  : [],
            standing: !(cancelled || missed),
            recordedOn: A,
          });
        }
      });
});
