import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  at,
  calendarSuite,
  listedIds,
  SHARED_CALENDAR,
  said,
} from "../utils/calendar-suite";

// The employee who connected the credential leaves and a colleague signs in on it. A shared
// calendar's id is the same calendar under every account; `primary` and an email are not.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-shared"));
afterAll(() => s.stop());
const ANA = { account: "ana@example.com", subject: "sub-ana" };
const BOB = { account: "bob@example.com", subject: "sub-bob" };

async function bookedByAna(contact: bigint, calendarId: string) {
  const h = s.harness(contact);
  const config = { calendarIds: [calendarId], createMeetLink: false };
  const made = JSON.parse(
    said(
      await h
        .tool("calendar_create_event", config, ANA)
        .invoke({ summary: "Consulta", start: at("10:00"), end: at("11:00") }),
    ),
  ) as { id: string };
  const asBob = (tool: string, args: Record<string, unknown> = {}) =>
    h.tool(tool, config, BOB).invoke(args);
  return { h, id: made.id, asBob };
}

describe.skipIf(!s.dbUp)("a credential reconnected to another account", () => {
  test("still reaches the customer's booking on a shared calendar", async () => {
    const { id, asBob } = await bookedByAna(1n, SHARED_CALENDAR);
    expect(listedIds(await asBob("calendar_list_events"))).toEqual([id]);
    expect(said(await asBob("calendar_cancel_event", { eventId: id }))).toBe(
      "The appointment was cancelled.",
    );
  });

  test("does not reach one on primary or on a calendar named by an email", async () => {
    for (const [i, cal] of ["primary", "ana@example.com"].entries()) {
      const { id, asBob } = await bookedByAna(BigInt(2 + i), cal);
      expect(listedIds(await asBob("calendar_list_events"))).toEqual([]);
      expect(
        said(await asBob("calendar_cancel_event", { eventId: id })),
      ).toContain("not associated with this customer");
    }
  });

  test("another customer's booking there is still not theirs", async () => {
    const { h, id } = await bookedByAna(4n, SHARED_CALENDAR);
    const other = s.harness(5n, h.fake);
    expect(
      said(
        await other
          .tool(
            "calendar_cancel_event",
            { calendarIds: [SHARED_CALENDAR] },
            BOB,
          )
          .invoke({ eventId: id }),
      ),
    ).toContain("not associated with this customer");
  });

  test("an account that cannot read the event there changes nothing", async () => {
    const seen: unknown[] = [];
    for (const [i, blind] of [
      {
        isError: "The requested event could not be found or has been deleted.",
      },
      "hidden" as const,
    ].entries()) {
      const { h, id, asBob } = await bookedByAna(
        BigInt(6 + i),
        SHARED_CALENDAR,
      );
      const ev = h.fake.events.find((e) => e.id === id);
      h.fake.refuse = (tool) =>
        blind !== "hidden"
          ? blind
          : tool === "get_event"
            ? {
                answer: {
                  id,
                  status: "confirmed",
                  start: ev?.start,
                  end: ev?.end,
                },
              }
            : null;
      const list = said(await asBob("calendar_list_events"));
      // Only what Google answered to exist is missing from the list.
      expect(list.includes("without its details")).toBe(blind === "hidden");
      const out = said(await asBob("calendar_cancel_event", { eventId: id }));
      seen.push([
        h.fake.callsTo("update_event").length,
        (await s.row(id))?.standing,
        out.includes("team will confirm"),
      ]);
    }
    expect(seen).toEqual([
      [0, true, true],
      [0, true, true],
    ]);
  });
});
