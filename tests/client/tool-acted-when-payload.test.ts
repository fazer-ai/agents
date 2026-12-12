import { describe, expect, test } from "bun:test";
import { actedWhenPayload } from "@/client/pages/resources/ToolEditModal";

// What the HTTP tool editor sends as `actedWhen`. A tool that declares an appointment counts by the
// appointment's id with no path, and a condition it already carries is sent back as it is, never
// dropped by a save in the console.
describe("the acted-when declaration the editor sends", () => {
  const off = { actedPath: "", actedEquals: "", apptAction: "" as const };

  test("off is null, and on needs no path only for an appointment", () => {
    expect([
      actedWhenPayload({ ...off, actedOn: false }),
      actedWhenPayload({ ...off, actedOn: true, apptAction: "book" }),
      actedWhenPayload({
        ...off,
        actedOn: true,
        actedPath: " status ",
        actedEquals: " confirmed ",
      }),
      actedWhenPayload({ ...off, actedOn: true, actedEquals: "confirmed" }),
    ]).toEqual([null, {}, { path: "status", equals: "confirmed" }, {}]);
  });

  test("an appointment tool keeps the condition it carries", () => {
    expect(
      actedWhenPayload({
        actedOn: true,
        actedPath: "booking.status",
        actedEquals: "confirmed",
        apptAction: "book",
      }),
    ).toEqual({ path: "booking.status", equals: "confirmed" });
  });
});
