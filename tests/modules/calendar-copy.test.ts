import { describe, expect, test } from "bun:test";
import { isEventItself } from "@/modules/integrations/toolpacks/calendar-copy";

// The organizer as Google sent it on 2026-12-23 for one event with a guest, read on the calendar that
// organizes it and on the guest's, over MCP (v1self get_event) and over REST (events.get). Only the
// names and addresses are made up.
const organizing = {
  mcp: { displayName: "Clinica", email: "clinica@example.com", self: true },
  rest: { email: "clinica@example.com", displayName: "Clinica", self: true },
};
const guest = {
  mcp: { displayName: "Clinica", email: "clinica@example.com" },
  rest: { email: "clinica@example.com", displayName: "Clinica" },
};

describe("whether an event is the booking or a guest's copy", () => {
  for (const via of ["mcp", "rest"] as const)
    test(`as ${via} answers it`, () => {
      expect([
        isEventItself({ id: "e", organizer: organizing[via] }),
        isEventItself({ id: "e", organizer: guest[via] }),
      ]).toEqual([true, false]);
    });

  test("one that names no organizer is not taken for a copy", () => {
    expect([isEventItself({ id: "e" }), isEventItself(null)]).toEqual([
      true,
      true,
    ]);
  });
});
