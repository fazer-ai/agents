import { describe, expect, test } from "bun:test";
import { errorDescription, errorResponse, errors } from "@/api/lib/openapi";

// A route says why it refuses on the response of that status, not in its description: `errors()`
// takes `[status, description]` beside a bare status, and `errorResponse()` takes the description.
// The route's causes add to the shared description and never replace it.

describe("errorDescription", () => {
  test("a bare status is the shared description", () => {
    expect(errorDescription(404)).toBe("Not found.");
  });

  test("a route's causes follow the shared description, marked as some of the causes", () => {
    expect(errorDescription(404, "The theme belongs to another monitor.")).toBe(
      "Not found. Causes on this route include: The theme belongs to another monitor.",
    );
  });
});

describe("errors", () => {
  test("a bare status keeps the shared description", () => {
    const out = errors(401, 404) as Record<number, { description?: string }>;
    expect(out[401]?.description).toBe(errorDescription(401));
    expect(out[404]?.description).toBe(errorDescription(404));
  });

  test("a [status, description] pair adds the route's own causes", () => {
    const out = errors(400, [409, "The person is already a member."]) as Record<
      number,
      { description?: string }
    >;
    expect(Object.keys(out).sort()).toEqual(["400", "409"]);
    expect(out[409]?.description).toBe(
      errorDescription(409, "The person is already a member."),
    );
    expect(out[409]?.description).toEndWith("The person is already a member.");
    expect(out[400]?.description).toBe(errorDescription(400));
  });
});

describe("errorResponse", () => {
  test("a description adds to the shared one, on the response and its schema", () => {
    const res = errorResponse(503, "The delivery could not be recorded.");
    expect(res.description).toBe(
      errorDescription(503, "The delivery could not be recorded."),
    );
    expect(res.description).toEndWith("The delivery could not be recorded.");
    const schema = (
      res.content as Record<string, { schema: { description?: string } }>
    )["application/json"]?.schema;
    expect(schema?.description).toBe(res.description);
  });
});
