import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { contractChecker } from "@/tests/utils/openapi-contract";

const json = (schema: Record<string, unknown>) => ({
  description: "OK.",
  content: { "application/json": { schema } },
});

const spec = {
  paths: {
    "/v1/things": {
      get: {
        responses: {
          "200": json({
            type: "object",
            properties: {
              things: {
                type: "array",
                items: { $ref: "#/components/schemas/Thing" },
              },
              nextCursor: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
            required: ["things", "nextCursor"],
          }),
          "404": json({
            type: "object",
            properties: { error: { type: "string" } },
            required: ["error"],
          }),
        },
      },
      post: {
        responses: {
          "201": json({ $ref: "#/components/schemas/Thing" }),
        },
      },
    },
    "/v1/things/{id}": {
      get: {
        responses: { "200": json({ $ref: "#/components/schemas/Thing" }) },
      },
      delete: { responses: { "204": { description: "No content." } } },
    },
    "/v1/things/seen": {
      get: {
        responses: {
          "200": json({
            type: "object",
            properties: { at: { type: "string", format: "date-time" } },
            required: ["at"],
          }),
        },
      },
    },
    "/v1/things/count": {
      get: {
        responses: {
          "200": json({
            type: "object",
            properties: { n: { type: "number" } },
            required: ["n"],
          }),
        },
      },
    },
    "/v1/things/{id}/pdf": {
      get: {
        responses: {
          "200": {
            description: "The PDF.",
            content: {
              "application/pdf": {
                schema: { type: "string", format: "binary" },
              },
            },
          },
        },
      },
    },
    "/v1/blob": {
      get: {
        responses: {
          "200": {
            description: "Any file.",
            content: { "*/*": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/v1/media": {
      get: {
        responses: {
          "200": {
            description: "Any file.",
            content: { "image/*": { schema: { type: "string" } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Thing: {
        type: "object",
        properties: {
          id: { type: "string" },
          tags: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["id"],
      },
    },
  },
};

const check = contractChecker(spec);
const JSON_TYPE = "application/json;charset=utf-8";
const get = (pathname: string) => ({ method: "GET", pathname });

describe("the openapi contract of a 2xx", () => {
  test("a body the schema describes keeps it, an empty list and a null cursor included", () => {
    expect(
      check(get("/api/v1/things"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { things: [], nextCursor: null },
      }),
    ).toBeNull();
    expect(
      check(get("/v1/things"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { things: [{ id: "1", tags: { a: "b" } }], nextCursor: "c" },
      }),
    ).toBeNull();
  });

  test("a missing field breaks it, and the message names the operation and the field", () => {
    const message = check(get("/api/v1/things"), {
      status: 200,
      contentType: JSON_TYPE,
      body: { things: [] },
    });
    expect(message).toContain("GET /v1/things answered 200");
    expect(message).toContain("nextCursor");
  });

  test("a field the schema does not list breaks it, inside a referenced DTO too", () => {
    expect(
      check(get("/api/v1/things/7"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { id: "7", secret: "x" },
      }),
    ).toContain("(secret)");
    expect(
      check(get("/api/v1/things"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { things: [{ id: "1", extra: true }], nextCursor: null },
      }),
    ).toContain("(extra)");
  });

  test("an open map keeps any key, with values of its type", () => {
    expect(
      check(get("/api/v1/things/7"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { id: "7", tags: { any: "x", other: "y" } },
      }),
    ).toBeNull();
    expect(
      check(get("/api/v1/things/7"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { id: "7", tags: { any: 1 } },
      }),
    ).not.toBeNull();
  });

  test("a wrong type breaks it", () => {
    expect(
      check(get("/api/v1/things/count"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { n: "3" },
      }),
    ).toContain("/n must be number");
  });

  test("a date-time is the ISO string a Date becomes in JSON", () => {
    const seen = (at: string) =>
      check(get("/api/v1/things/seen"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { at },
      });
    expect(seen("2026-12-07T12:00:00.000Z")).toBeNull();
    expect(seen("07/12/2026")).toContain("/at must match format");
  });

  test("the most literal path is the one checked", () => {
    expect(
      check(get("/api/v1/things/count"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { n: 3 },
      }),
    ).toBeNull();
  });

  test("a 2xx the spec does not declare breaks it, as a creation answered 200 instead of 201", () => {
    expect(
      check(
        { method: "POST", pathname: "/api/v1/things" },
        { status: 200, contentType: JSON_TYPE, body: { id: "1" } },
      ),
    ).toContain("a status the spec does not declare (it declares 201)");
    expect(
      check(
        { method: "POST", pathname: "/api/v1/things" },
        { status: 201, contentType: JSON_TYPE, body: { id: "1" } },
      ),
    ).toBeNull();
  });

  test("a 204 keeps it only with no body", () => {
    const del = { method: "DELETE", pathname: "/api/v1/things/7" };
    expect(check(del, { status: 204, contentType: null })).toBeNull();
    expect(
      check(del, { status: 204, contentType: JSON_TYPE, body: { ok: true } }),
    ).toContain("where the spec declares none");
  });

  test("a media type the spec does not declare breaks it, and a declared range covers its members", () => {
    expect(
      check(get("/api/v1/things/7/pdf"), {
        status: 200,
        contentType: "application/pdf",
      }),
    ).toBeNull();
    expect(
      check(get("/api/v1/things/7/pdf"), {
        status: 200,
        contentType: JSON_TYPE,
        body: { id: "7" },
      }),
    ).toContain(
      "with application/json, where the spec declares application/pdf",
    );
    expect(
      check(get("/api/v1/media"), { status: 200, contentType: "image/png" }),
    ).toBeNull();
    expect(
      check(get("/api/v1/blob"), { status: 200, contentType: "audio/ogg" }),
    ).toBeNull();
    expect(
      check(get("/api/v1/media"), { status: 200, contentType: "audio/ogg" }),
    ).not.toBeNull();
  });

  test("an error status, an unpublished route or another method is not checked", () => {
    expect(
      check(get("/api/v1/things"), {
        status: 404,
        contentType: JSON_TYPE,
        body: { anything: 1 },
      }),
    ).toBeNull();
    expect(
      check(get("/__test/route"), {
        status: 200,
        contentType: JSON_TYPE,
        body: 1,
      }),
    ).toBeNull();
    expect(
      check(
        { method: "PATCH", pathname: "/api/v1/things/7" },
        { status: 200, contentType: JSON_TYPE, body: 1 },
      ),
    ).toBeNull();
  });
});

describe("the suite's preload (tests/openapi-contract.ts)", () => {
  test("a published route answering a body the spec does not describe fails the request", async () => {
    const app = new Elysia().get("/api/health", () => ({ nope: true }));
    await expect(
      app.handle(new Request("http://localhost/api/health")),
    ).rejects.toThrow("openapi contract: GET /health answered 200");
  });

  test("a route the spec does not publish answers as it would", async () => {
    const app = new Elysia().get("/__contract/probe", () => ({ any: 1 }));
    const res = await app.handle(
      new Request("http://localhost/__contract/probe"),
    );
    expect(await res.json()).toEqual({ any: 1 });
  });
});
