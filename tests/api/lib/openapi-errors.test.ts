import { describe, expect, test } from "bun:test";
import { errorResponse, errors } from "@/api/lib/openapi";

// A route says why it refuses on the response of that status, not in its description: `errors()`
// takes `[status, description]` beside a bare status, and `errorResponse()` takes the description.

describe("errors", () => {
  test("a bare status keeps the shared description", () => {
    const out = errors(401, 404) as Record<number, { description?: string }>;
    expect(out[401]?.description).toBe(errorResponse(401).description);
    expect(out[404]?.description).toBe(errorResponse(404).description);
  });

  test("a [status, description] pair carries the route's own reason", () => {
    const out = errors(400, [409, "The person is already a member."]) as Record<
      number,
      { description?: string }
    >;
    expect(Object.keys(out).sort()).toEqual(["400", "409"]);
    expect(out[409]?.description).toBe("The person is already a member.");
    expect(out[400]?.description).toBe(errorResponse(400).description);
  });
});

describe("errorResponse", () => {
  test("a description replaces the shared one, on the response and its schema", () => {
    const res = errorResponse(503, "The delivery could not be recorded.");
    expect(res.description).toBe("The delivery could not be recorded.");
    const schema = (
      res.content as Record<string, { schema: { description?: string } }>
    )["application/json"]?.schema;
    expect(schema?.description).toBe("The delivery could not be recorded.");
  });
});
