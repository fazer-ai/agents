import { describe, expect, test } from "bun:test";
import {
  missingSuccessReport,
  operationsWithoutSuccess,
} from "../../scripts/lib/openapi-responses";

const ok = { description: "OK." };
const error = { description: "Not found." };

describe("operationsWithoutSuccess", () => {
  test("lists every operation that declares no 2xx response", () => {
    const spec = {
      paths: {
        "/a": {
          get: { responses: { "200": ok, "404": error } },
          post: { responses: { "400": error } },
        },
        "/b/{id}": {
          delete: { responses: { "204": { description: "Deleted." } } },
          patch: {},
        },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([
      { method: "POST", path: "/a" },
      { method: "PATCH", path: "/b/{id}" },
    ]);
  });

  test("any 2xx counts, the 2XX range included", () => {
    const spec = {
      paths: {
        "/created": { post: { responses: { "201": ok } } },
        "/accepted": { post: { responses: { "202": ok } } },
        "/range": { get: { responses: { "2XX": ok } } },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([]);
  });

  test("the OAuth authorization endpoint, by name, has its 302 as the success", () => {
    const spec = {
      paths: {
        "/v1/mcp/oauth/authorize": {
          get: { responses: { "302": ok, "400": error } },
        },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([]);
  });

  test("a redirect anywhere else is not a success", () => {
    const spec = {
      paths: {
        "/r": { get: { responses: { "302": ok, "400": error } } },
        "/v1/mcp/oauth/authorize": { post: { responses: { "302": ok } } },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([
      { method: "GET", path: "/r" },
      { method: "POST", path: "/v1/mcp/oauth/authorize" },
    ]);
  });

  test("the authorization endpoint without its 302 is reported, a 200 does not stand in", () => {
    const spec = {
      paths: {
        "/v1/mcp/oauth/authorize": { get: { responses: { "200": ok } } },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([
      { method: "GET", path: "/v1/mcp/oauth/authorize" },
    ]);
  });

  test("the default response, a 1xx or an error alone is not a success", () => {
    const spec = {
      paths: {
        "/d": { get: { responses: { default: error } } },
        "/i": { get: { responses: { "101": ok } } },
        "/e": { get: { responses: { "405": error } } },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([
      { method: "GET", path: "/d" },
      { method: "GET", path: "/i" },
      { method: "GET", path: "/e" },
    ]);
  });

  test("path-level keys that are not operations are ignored", () => {
    const spec = {
      paths: {
        "/p": {
          parameters: [{ name: "id", in: "path" }],
          summary: "x",
          get: { responses: { "200": ok } },
        },
      },
    };
    expect(operationsWithoutSuccess(spec)).toEqual([]);
  });

  test("a document without paths has nothing to report", () => {
    expect(operationsWithoutSuccess({})).toEqual([]);
  });
});

describe("missingSuccessReport", () => {
  test("says the operations were published without a 2xx and names each one", () => {
    const report = missingSuccessReport({
      paths: {
        "/a": { get: { responses: { "404": error } } },
        "/b/{id}": { delete: {} },
      },
    });
    expect(report).toBe(
      [
        "Error: 2 operation(s) published without a 2xx response (the success status with its body schema, or 204 without a body. The OAuth authorization endpoint, which only redirects, declares its 302 instead):",
        "  GET /a",
        "  DELETE /b/{id}",
      ].join("\n"),
    );
  });

  test("is null when every operation has a success", () => {
    expect(
      missingSuccessReport({
        paths: { "/a": { get: { responses: { "200": ok } } } },
      }),
    ).toBeNull();
  });
});
