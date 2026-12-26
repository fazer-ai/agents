import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cancelAppointmentRecord,
  recordAppointment,
} from "@/modules/appointments/record";
import {
  A,
  B,
  legacyTool,
  OPS,
  type Op,
  PATHS,
  type Path,
  RECORDS,
  type RecordState,
  runCell,
} from "../utils/calendar-cell";
import { at, calendarSuite, listedIds, said } from "../utils/calendar-suite";
import { fakeGoogleCalendarRest } from "../utils/fake-google-calendar-rest";

// Where a booking's event can be when a tool looks for it, by what its record says (standing, closed by a
// /reset, cancelled), and what each tool then answers, writes and leaves on the record: with the MCP
// integration, and with the legacy one after a switch back. The booking was recorded on A, which is also
// the calendar the model names. B is the other one the integration allows. What has to hold in every
// combination is in calendar-event-product.test.ts. A legacy booking the MCP
// integration never wrote on is not here: that is the REST toolpack alone, as it always was.

const s = await calendarSuite();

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
    // Cancelled is said only when the calendar shows it.
    if (name.startsWith("deleted")) return listing("empty", "gone");
    if (name.startsWith("moved off")) return all("team");
    if (name.includes("no longer reads"))
      return path === "mcp" ? all("failed") : listing("failed", "team");
    return CANCELLED;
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

  async function run(path: Path, record: RecordState, state: State, op: Op) {
    const got = await runCell(
      s,
      {
        path,
        record,
        recorded: at("10:00"),
        on: state.b ? B : state.a === "copy" || state.a === "left" ? null : A,
        trace: state.a === "copy" || state.a === "left" ? state.a : "none",
        start: state.a === "retimed" ? at("15:00") : at("10:00"),
        title:
          record === "cancelled" && !state.restored
            ? "[CANCELADO] Consulta"
            : "Consulta",
        fails: state.a === "denied" ? { on: A, how: "denied" } : null,
      },
      op,
    );
    return {
      says: saidOf(op, got.out, got.id),
      wrote: got.writes,
      record: got.record,
      recordedOn: got.recordedOn,
    };
  }

  for (const path of PATHS)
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
            // What the record says afterwards. The way back closes a proven miss when it looks, and the
            // MCP one on the cancel alone. The mark of a /reset goes with a proven miss.
            let after: RecordState = record;
            if (acted && op === "cancel") after = "cancelled";
            else if (
              record === "standing" &&
              (want === "gone" || want === "empty")
            )
              after =
                path !== "mcp" || op === "cancel" ? "cancelled" : "standing";
            else if (want === "gone" || want === "empty") after = "cancelled";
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
    const tool = legacyTool(s, rest, contact, "calendar_list_events");
    const out = said(await tool.invoke({ calendarId: B }));
    expect(listedIds(out)).toEqual([`${id}2`]);
    expect(rest.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
