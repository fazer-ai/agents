import { describe, expect, test } from "bun:test";
import {
  binaryResponse,
  SUCCESS_RESPONSES_KEY,
  SUCCESS_STATUS_KEY,
  type SuccessDocument,
  successResponses,
  successStatus,
  withSuccessResponses,
} from "@/api/lib/openapi";

const error404 = { description: "Not found." };
const thing = { $ref: "#/components/schemas/ThingDto" };
const success: SuccessDocument = {
  components: {
    ThingDto: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  operations: {
    "GET /v1/things": { "200": { type: "array", items: thing } },
    "POST /v1/things": { "200": thing },
    "GET /v1/things/{id}": { "200": thing },
    "GET /auth/me": { "200": { type: "object" } },
  },
};

type Op = { responses?: Record<string, Record<string, unknown>> } & Record<
  string,
  unknown
>;
type Doc = {
  paths: Record<string, Record<string, Op>>;
  components?: { schemas?: Record<string, unknown> };
};

const merged = (paths: Doc["paths"], doc = success) =>
  withSuccessResponses({ paths } as Doc, doc);

describe("the success responses of the served spec", () => {
  test("an operation takes the 2xx read from its handler's type, ahead of its errors", () => {
    const out = merged({
      // the plugin spells a group's index route with a trailing slash
      "/v1/things/": { get: { responses: { "404": error404 } } },
    });
    const responses = out.paths["/v1/things/"]?.get?.responses ?? {};
    expect(Object.keys(responses)).toEqual(["200", "404"]);
    expect(responses["200"]).toEqual({
      description: "OK.",
      content: {
        "application/json": { schema: { type: "array", items: thing } },
      },
    });
    expect(out.components?.schemas?.ThingDto).toEqual(
      success.components.ThingDto,
    );
  });

  test("successStatus publishes the body under the status the route sets", () => {
    const out = merged({
      "/v1/things": {
        post: { ...(successStatus(201) as object), responses: {} },
      },
    });
    const post = out.paths["/v1/things"]?.post as Op;
    expect(Object.keys(post.responses ?? {})).toEqual(["201"]);
    expect(post.responses?.["201"]?.description).toBe("Created.");
    expect(SUCCESS_STATUS_KEY in post).toBe(false);
  });

  test("successResponses replaces the inferred 2xx with what the route declares by hand", () => {
    const pdf = binaryResponse("The PDF.", ["application/pdf"]);
    const out = merged({
      "/v1/things/{id}": {
        get: {
          ...(successResponses({ 200: pdf }) as object),
          responses: { "404": error404 },
        },
      },
    });
    const get = out.paths["/v1/things/{id}"]?.get as Op;
    expect(get.responses).toEqual({
      "200": {
        description: "The PDF.",
        content: {
          "application/pdf": { schema: { type: "string", format: "binary" } },
        },
      },
      "404": error404,
    });
    expect(SUCCESS_RESPONSES_KEY in get).toBe(false);
  });

  test("a hand-declared success with only a description takes the body from the type", () => {
    const out = merged({
      "/auth/me": {
        get: { responses: { "200": { description: "Session and state." } } },
      },
    });
    expect(out.paths["/auth/me"]?.get?.responses?.["200"]).toEqual({
      description: "Session and state.",
      content: { "application/json": { schema: { type: "object" } } },
    });
  });

  test("a hand-declared success with its own body is kept as declared", () => {
    const declared = {
      description: "Liveness.",
      content: { "application/json": { schema: { type: "string" } } },
    };
    const out = merged({
      "/v1/things/{id}": { get: { responses: { "200": declared } } },
    });
    expect(out.paths["/v1/things/{id}"]?.get?.responses?.["200"]).toEqual(
      declared,
    );
  });

  test("an operation the types say nothing about is left as it was, for the check to report", () => {
    const out = merged({
      "/v1/other": { get: { responses: { "404": error404 } } },
    });
    expect(out.paths["/v1/other"]?.get?.responses).toEqual({ "404": error404 });
  });

  test("the generated document is a copy, the plugin's cached one untouched", () => {
    const paths = {
      "/v1/things": { get: { responses: { "404": error404 } } },
    };
    merged(paths);
    expect(Object.keys(paths["/v1/things"].get.responses)).toEqual(["404"]);
  });

  test("a DTO whose name a route schema already took is refused, not overwritten", () => {
    expect(() =>
      withSuccessResponses(
        {
          paths: {},
          components: { schemas: { ThingDto: { type: "string" } } },
        },
        success,
      ),
    ).toThrow("ThingDto");
  });
});
