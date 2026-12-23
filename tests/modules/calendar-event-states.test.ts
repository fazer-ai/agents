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

// Where a booking's event can be when a tool looks for it, by what its record says (standing, closed by a
// /reset, cancelled), and what each tool then answers, writes and leaves on the record: with the MCP
// integration, and with the legacy one after a switch back. The booking was recorded on A, which is also
// the calendar the model names. B is the other one the integration allows. No cell may lose a booking
// without a word, nor say that one was cancelled when nobody cancelled it. A legacy booking the MCP
// integration never wrote on is not here: that is the REST toolpack alone, as it always was.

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
// it is the same as none. `retimed` is on A at another time. The event of a cancelled record carries the
// mark in its title, unless the team took it off (`restored`).
interface State {
  a: "event" | "retimed" | "copy" | "left" | "none" | "denied";
  b?: "event";
  restored?: true;
}
const STATES = {
  "where it was booked": { a: "event" },
  "at another time": { a: "retimed" },
  "moved to B": { a: "left", b: "event" },
  "moved to B, and A does not know it": { a: "none", b: "event" },
  "moved to B, and A kept a guest's copy": { a: "copy", b: "event" },
  "moved off the allowed calendars, and A kept a guest's copy": { a: "copy" },
  "deleted, or moved off the allowed calendars": { a: "left" },
  "on a calendar the account no longer reads": { a: "denied" },
} satisfies Record<string, State>;
type StateName = keyof typeof STATES;
const RESTORED = {
  "brought back by the team": { a: "event", restored: true },
  "brought back by the team on B": { a: "left", b: "event", restored: true },
  "brought back on B, and A does not know it": {
    a: "none",
    b: "event",
    restored: true,
  },
} satisfies Record<string, State>;

// done: carried out on A, or listed there. followed: the same, on B. team: nothing changed, the team
// confirms. gone: no longer in the calendars, without saying it was cancelled. cancelled: it was.
// empty: an empty list. failed: an error, or a list that says to try again, never an empty one.
type Said =
  | "done"
  | "followed"
  | "team"
  | "gone"
  | "cancelled"
  | "empty"
  | "failed";
type Row = Record<Op, Said>;
const all = (x: Said): Row => ({ list: x, cancel: x, move: x, confirm: x });
const listing = (list: Said, rest: Said): Row => ({ ...all(rest), list });

const RECORDS = ["standing", "reset", "cancelled"] as const;
type RecordState = (typeof RECORDS)[number];
type Path = "mcp" | "back, booked over REST" | "back, booked over MCP";

const FOLLOWED: Row = { ...all("team"), list: "followed", cancel: "followed" };
const CANCELLED = listing("empty", "cancelled");
const MCP: Record<"standing" | "reset", Record<StateName, Row>> = {
  standing: {
    "where it was booked": all("done"),
    "at another time": all("done"),
    "moved to B": FOLLOWED,
    "moved to B, and A does not know it": FOLLOWED,
    "moved to B, and A kept a guest's copy": FOLLOWED,
    "moved off the allowed calendars, and A kept a guest's copy": all("team"),
    "deleted, or moved off the allowed calendars": listing("empty", "gone"),
    "on a calendar the account no longer reads": all("failed"),
  },
  reset: {
    "where it was booked": all("done"),
    "at another time": all("team"),
    "moved to B": all("team"),
    "moved to B, and A does not know it": all("team"),
    "moved to B, and A kept a guest's copy": all("team"),
    "moved off the allowed calendars, and A kept a guest's copy": all("team"),
    "deleted, or moved off the allowed calendars": listing("empty", "gone"),
    "on a calendar the account no longer reads": all("failed"),
  },
};
const WAY_BACK: Record<StateName, Row> = {
  "where it was booked": all("done"),
  "at another time": all("done"),
  "moved to B": all("team"),
  "moved to B, and A does not know it": all("team"),
  "moved to B, and A kept a guest's copy": all("team"),
  "moved off the allowed calendars, and A kept a guest's copy": all("team"),
  "deleted, or moved off the allowed calendars": listing("empty", "gone"),
  "on a calendar the account no longer reads": listing("failed", "team"),
};
function expected(path: Path, record: RecordState, name: string): Row {
  if (record === "cancelled") {
    if (name in RESTORED) return all("team");
    return path !== "mcp" && name.includes("no longer reads")
      ? listing("failed", "cancelled")
      : CANCELLED;
  }
  return path === "mcp"
    ? MCP[record][name as StateName]
    : WAY_BACK[name as StateName];
}

function saidOf(op: Op, out: string, id: string): Said | string {
  if (out.includes('"movedTo"')) return "followed";
  if (out.includes("no longer stands")) return "gone";
  if (/team (will|has to) (confirm|check)/.test(out)) return "team";
  if (/returned HTTP|denied access|again shortly/.test(out)) return "failed";
  if (op === "list")
    return out === "[]" ? "empty" : listedIds(out).includes(id) ? "done" : out;
  if (/already cancelled|was cancelled, so/.test(out)) return "cancelled";
  return /was cancelled\.|marked as confirmed|"id":/.test(out) ? "done" : out;
}

describe.skipIf(!s.dbUp)("where a booking's event can be", () => {
  beforeAll(() => s.start("gcal-states"));
  afterAll(() => s.stop());
  let seq = 0;

  const legacy = (
    rest: ReturnType<typeof fakeGoogleCalendarRest>,
    contact: bigint,
    name: string,
    over: Partial<ToolpackCtx>,
  ) =>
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

  async function run(path: Path, record: RecordState, state: State, op: Op) {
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
    if (record !== "standing") {
      const now = new Date();
      await s.su.appointment.updateMany({
        where: { tenantId: s.tenantId(), externalId: id },
        data: {
          cancelledAt: now,
          legacyResetAt: record === "reset" ? now : null,
        },
      });
    }
    const summary =
      record === "cancelled" && !state.restored
        ? "[CANCELADO] Consulta"
        : "Consulta";
    const start = state.a === "retimed" ? at("15:00") : at("10:00");
    const end = state.a === "retimed" ? at("16:00") : at("11:00");
    const [name, args] = OPS[op];
    const input = {
      ...args,
      ...(op === "list" ? {} : { eventId: id }),
      calendarId: A,
    };
    const over: Partial<ToolpackCtx> = {
      cancelAppointment: (e, o) =>
        cancelAppointmentRecord(
          s.tenantId(),
          e,
          s.app,
          undefined,
          o?.unconfirmed,
        ),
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
          summary,
          calendarId,
          start,
          end,
        });
      if (["event", "retimed", "denied"].includes(state.a)) add(A);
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
      const stamped = {
        summary,
        start: { dateTime: start },
        end: { dateTime: end },
        ...(path === "back, booked over REST"
          ? {
              extendedProperties: {
                private: { secv4Contact: `${s.tenantId()}:${contact}` },
              },
            }
          : {}),
      };
      if (state.a === "copy")
        rest.add({ id, calendarId: A, organizer: { email: B } });
      else if (state.a !== "none")
        rest.add({ id, calendarId: A, ...structuredClone(stamped) });
      if (state.a === "left") rest.remove(id);
      if (state.b) rest.add({ id, calendarId: B, ...structuredClone(stamped) });
      rest.refuse = (c) =>
        state.a === "denied" && c.calendarId === A ? { status: 403 } : null;
      const [tool] = legacy(rest, contact, name, over);
      out = said(await tool?.invoke(input));
      writes = rest.calls
        .filter((c) => c.method !== "GET")
        .map((c) => c.calendarId);
    }
    const row = await s.row(id);
    return {
      says: saidOf(op, out, id),
      wrote: [...new Set(writes)],
      record: row?.standing ? "standing" : row?.marked ? "reset" : "cancelled",
      recordedOn: row?.calendarId,
    };
  }

  for (const path of [
    "mcp",
    "back, booked over REST",
    "back, booked over MCP",
  ] as const)
    for (const record of RECORDS)
      for (const [name, state] of Object.entries({
        ...STATES,
        ...(record === "cancelled" ? RESTORED : {}),
      }) as [string, State][])
        test(`${path}, record ${record}: ${name}`, async () => {
          for (const op of Object.keys(OPS) as Op[]) {
            const want = expected(path, record, name)[op];
            const got = await run(path, record, state, op);
            const acted = want === "done" || want === "followed";
            // The way back stamps a booking of the MCP integration when it lists it, and takes the stamp
            // off one that was cancelled where it was booked.
            const stamps =
              path === "back, booked over MCP"
                ? op === "list" && want === "done"
                : path === "back, booked over REST" &&
                  record === "cancelled" &&
                  ["event", "retimed"].includes(state.a) &&
                  !state.restored;
            // What the record says afterwards. The way back closes a proven miss when it looks, the MCP
            // one on the cancel alone, and neither calls it a cancel.
            let after: RecordState = record;
            if (acted && op === "cancel") after = "cancelled";
            else if (
              record === "standing" &&
              (want === "gone" || want === "empty")
            )
              after = path !== "mcp" || op === "cancel" ? "reset" : "standing";
            else if (record === "reset" && want === "done")
              after = path === "mcp" || op === "move" ? "standing" : "reset";
            expect({ op, ...got }).toEqual({
              op,
              // A cancel followed to B answers as one on A does: where it wrote tells them apart.
              says: op === "cancel" && want === "followed" ? "done" : want,
              wrote:
                want === "followed" && op === "cancel"
                  ? [B]
                  : (want === "done" && op !== "list") || stamps
                    ? [A]
                    : [],
              record: after,
              recordedOn: A,
            });
          }
        });

  // The stamp stays on an event the team moved to B and the MCP integration cancelled there.
  test("back: an appointment cancelled on B is not listed there", async () => {
    const contact = 9001n;
    const id = `state${s.tenantId()}xb`;
    await recordAppointment({
      tenantId: s.tenantId(),
      threadId: `${s.tenantId()}:1:9001`,
      externalId: id,
      startISO: at("10:00"),
      summary: "Consulta",
      calendarId: A,
      contactId: contact,
      credentialRef: "vault:1",
      googlePath: "mcp",
      base: s.app,
    });
    await cancelAppointmentRecord(s.tenantId(), id, s.app);
    const rest = fakeGoogleCalendarRest();
    const own = {
      extendedProperties: {
        private: { secv4Contact: `${s.tenantId()}:${contact}` },
      },
    };
    rest.add({
      id,
      calendarId: B,
      summary: "[CANCELADO] Consulta",
      ...structuredClone(own),
    });
    rest.add({ id: `${id}2`, calendarId: B, ...structuredClone(own) });
    const [tool] = legacy(rest, contact, "calendar_list_events", {});
    const out = said(await tool?.invoke({ calendarId: B }));
    expect(listedIds(out)).toEqual([`${id}2`]);
    expect(rest.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
