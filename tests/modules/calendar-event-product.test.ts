import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  A,
  B,
  type Cell,
  OPS,
  type Op,
  PATHS,
  RECORDS,
  runCell,
} from "../utils/calendar-cell";
import { at, calendarSuite, listedIds } from "../utils/calendar-suite";

// Every combination of where a booking's event is, what its record says, when, which calendar is listed,
// which integration is in use and what Google answers. The exact answers are in
// calendar-event-states.test.ts. What has to hold here is said from the event alone:
// 1. A booking that stands ahead never drops out of a list without a word, nor out of its record.
// 2. Nothing says that a booking was cancelled when nobody cancelled it.
// 3. A closed record that cannot be read never takes the list down.

const s = await calendarSuite();
const HOUR = 3_600_000;
const ago = (hours: number) =>
  new Date(Date.now() - hours * HOUR).toISOString();
const AHEAD = at("10:00");
const LATER = at("15:00");
const RECORDED = { ahead: AHEAD, passed: ago(72), "long passed": ago(1440) };

const EVENTS: Pick<Cell, "on" | "trace">[] = [
  { on: A, trace: "none" },
  ...([B, null] as const).flatMap((on) =>
    (["left", "none", "copy"] as const).map((trace) => ({ on, trace })),
  ),
];
const TITLES = ["Consulta", "[CANCELADO] Consulta"];
const FAILS: Cell["fails"][] = [
  null,
  ...[A, B].flatMap((on) =>
    (["transient", "denied", "unseen"] as const).map((how) => ({ on, how })),
  ),
];

function cells(): (Omit<Cell, "path" | "record"> & { when: string })[] {
  return Object.entries(RECORDED).flatMap(([when, recorded]) =>
    EVENTS.flatMap((where) =>
      [...new Set([recorded, LATER, ago(24)])].flatMap((start) =>
        TITLES.flatMap((title) =>
          FAILS.map((fails) => ({
            when,
            recorded,
            ...where,
            start,
            title,
            fails,
          })),
        ),
      ),
    ),
  );
}

const FAILED = /returned HTTP|denied access|Failed to reach|unavailable/;
const SAYS_CANCELLED = /already cancelled|appointment was cancelled/i;

describe.skipIf(!s.dbUp)("a booking, in every combination", () => {
  beforeAll(() => s.start("gcal-product"));
  afterAll(() => s.stop());

  async function broken(cell: Cell, op: Op, listed: string) {
    const got = await runCell(s, cell, op, listed);
    const marked = cell.title.startsWith("[CANCELADO]");
    const ahead = Date.parse(cell.start) > Date.now();
    // On no allowed calendar, Google answers the same as for a deleted event: nobody can tell.
    const stands = cell.on !== null && ahead && !marked;
    const failed = FAILED.test(got.out);
    const wrong: string[] = [];
    if (op === "list" && stands) {
      const told =
        failed ||
        got.out.includes('"note"') ||
        listedIds(got.out).includes(got.id);
      // A booking that is where it was recorded is listed there, not on another calendar. The legacy
      // pack lists one a /reset closed as it always did, by its stamp, and leaves the record alone.
      const inPlace =
        cell.on === A &&
        listed === B &&
        (got.record === "standing" ||
          (cell.path !== "mcp" && got.record === "reset"));
      // CLOSED_READ_DAYS, for a cancelled record alone.
      const tooOld = cell.when === "long passed" && cell.record === "cancelled";
      if (!told && !inPlace && !tooOld) wrong.push("lost in silence");
    }
    if (stands && got.writes.length === 0) {
      if (cell.record === "standing" && got.record !== "standing")
        wrong.push("record closed");
      if (cell.record === "reset" && got.record === "cancelled")
        wrong.push("mark lost");
    }
    if (
      SAYS_CANCELLED.test(got.out) &&
      !marked &&
      !(op === "cancel" && got.writes.length > 0)
    )
      wrong.push("says cancelled");
    if (op === "list" && failed && cell.record !== "standing") {
      // The legacy pack lists the calendar itself.
      const packs =
        cell.path !== "mcp" &&
        cell.fails !== null &&
        cell.fails.how !== "transient" &&
        cell.fails.on === listed;
      if (!packs) wrong.push("list down");
    }
    return wrong.map((w) => ({ w, op, listed, ...cell, out: got.out }));
  }

  for (const path of PATHS)
    for (const record of RECORDS)
      test(`${path}, record ${record}`, async () => {
        const jobs = cells()
          // Over MCP an event that left is one that is not there.
          .filter((c) => path !== "mcp" || c.on === A || c.trace !== "left")
          .flatMap((c) => [
            ...[A, B].map((listed) => [c, "list", listed] as const),
            ...(Object.keys(OPS) as Op[])
              .filter((op) => op !== "list")
              .map((op) => [c, op, A] as const),
          ]);
        const found: Awaited<ReturnType<typeof broken>> = [];
        let next = 0;
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            while (next < jobs.length) {
              const [{ when, ...c }, op, listed] = jobs[
                next++
              ] as (typeof jobs)[number];
              found.push(
                ...(await broken({ path, record, when, ...c }, op, listed)),
              );
            }
          }),
        );
        expect({
          cells: jobs.length > 1000,
          broken: found.length,
          first: found.slice(0, 5),
        }).toEqual({ cells: true, broken: 0, first: [] });
      }, 120_000);
});
