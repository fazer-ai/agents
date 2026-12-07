import { describe, expect, test } from "bun:test";
import { inlinedComponents, sharedComponents } from "@/api/lib/openapi";
import { operationDescriptionProblems } from "../../../scripts/lib/openapi-descriptions";

const error = (description: string) => ({
  description,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
    },
  },
});
const unauthorized = error("Unauthorized.");
const tenant = {
  name: "x-tenant-id",
  in: "header",
  required: false,
  description: "Tenant this request runs in.",
  schema: { type: "string" },
};
const ok = { description: "OK." };

type Operation = {
  responses?: Record<string, unknown>;
  parameters?: unknown[];
  description?: string;
};
type Doc = {
  paths: Record<string, Record<string, Operation>>;
  components?: Record<string, Record<string, unknown>>;
};

// One operation of a document, which every test here builds with it.
function at(spec: Doc, path: string, method: string): Operation {
  const op = spec.paths[path]?.[method];
  if (!op) throw new Error(`no ${method} ${path}`);
  return op;
}

const doc = (): Doc => ({
  paths: {
    "/a": {
      get: {
        parameters: [tenant],
        responses: {
          "200": ok,
          "401": unauthorized,
          "404": error("Not found."),
        },
      },
      post: {
        parameters: [tenant],
        responses: { "200": ok, "401": unauthorized, "400": error("Bad A.") },
      },
    },
    "/b": {
      get: {
        responses: { "200": ok, "401": unauthorized, "400": error("Bad B.") },
      },
      delete: { responses: { "200": ok, "400": error("Bad B.") } },
    },
  },
});

describe("the shared components of the served spec", () => {
  test("an error two operations publish alike is one component, and each points at it", () => {
    const out = sharedComponents(doc());
    expect(out.paths["/a"]?.get?.responses).toEqual({
      "200": ok,
      "401": { $ref: "#/components/responses/Unauthorized" },
      "404": error("Not found."),
    });
    expect(out.components?.responses).toEqual({
      BadRequest: error("Bad B."),
      Unauthorized: unauthorized,
    });
  });

  test("a success, or an error only one operation publishes, stays where it is", () => {
    const out = sharedComponents(doc());
    expect(out.paths["/b"]?.delete?.responses?.["200"]).toEqual(ok);
    expect(out.paths["/a"]?.post?.responses?.["400"]).toEqual(error("Bad A."));
  });

  test("the variant most operations share takes the plain name, the others a number", () => {
    const spec = doc();
    const second = error("Unauthorized, again.");
    spec.paths["/c"] = {
      get: { responses: { "200": ok, "401": second } },
      put: { responses: { "200": ok, "401": second } },
    };
    const out = sharedComponents(spec);
    expect(out.components?.responses?.Unauthorized).toEqual(unauthorized);
    expect(out.components?.responses?.Unauthorized2).toEqual(second);
    expect(out.paths["/c"]?.get?.responses?.["401"]).toEqual({
      $ref: "#/components/responses/Unauthorized2",
    });
  });

  test("a tie is broken by the content, not by where the operations sit", () => {
    const build = (order: "xy" | "yx") => {
      const x = error("X.");
      const y = error("Y.");
      const [first, second] = order === "xy" ? [x, y] : [y, x];
      return sharedComponents({
        paths: {
          "/p": {
            get: { responses: { "409": first } },
            put: { responses: { "409": first } },
          },
          "/q": {
            get: { responses: { "409": second } },
            put: { responses: { "409": second } },
          },
        },
      } as Doc);
    };
    expect(build("xy").components?.responses).toEqual(
      build("yx").components?.responses,
    );
    expect(build("xy").components?.responses?.Conflict).toEqual(error("X."));
  });

  test("two errors that differ only in key order are the same component", () => {
    const reordered = {
      content: unauthorized.content,
      description: unauthorized.description,
    };
    const out = sharedComponents({
      paths: {
        "/p": { get: { responses: { "401": unauthorized } } },
        "/q": { get: { responses: { "401": reordered } } },
      },
    } as Doc);
    expect(out.paths["/q"]?.get?.responses?.["401"]).toEqual({
      $ref: "#/components/responses/Unauthorized",
    });
  });

  test("a status without a name of its own is named by its code", () => {
    const teapot = error("Teapot.");
    const out = sharedComponents({
      paths: {
        "/p": { get: { responses: { "418": teapot } } },
        "/q": { get: { responses: { "418": teapot } } },
      },
    } as Doc);
    expect(Object.keys(out.components?.responses ?? {})).toEqual(["Status418"]);
  });

  test("the tenant header is one parameter, and a different spelling of it stays in place", () => {
    const spec = doc();
    const required = { ...tenant, required: true };
    at(spec, "/b", "get").parameters = [{ name: "q", in: "query" }, required];
    const out = sharedComponents(spec);
    expect(out.paths["/a"]?.get?.parameters).toEqual([
      { $ref: "#/components/parameters/TenantId" },
    ]);
    expect(out.components?.parameters).toEqual({ TenantId: tenant });
    expect(out.paths["/b"]?.get?.parameters).toEqual([
      { name: "q", in: "query" },
      required,
    ]);
  });

  test("a query parameter that happens to share the header's name is left alone", () => {
    const query = { ...tenant, in: "query" };
    const spec: Doc = { paths: { "/q": { get: { parameters: [query] } } } };
    expect(sharedComponents(spec)).toEqual(spec);
  });

  test("components come out sorted by name, and a document with nothing to share gets none", () => {
    const out = sharedComponents(doc());
    expect(Object.keys(out.components ?? {})).toEqual([
      "responses",
      "parameters",
    ]);
    expect(Object.keys(out.components?.responses ?? {})).toEqual([
      "BadRequest",
      "Unauthorized",
    ]);
    expect(
      sharedComponents({
        paths: { "/x": { get: { responses: { "200": ok } } } },
      }),
    ).toEqual({ paths: { "/x": { get: { responses: { "200": ok } } } } });
  });

  test("the input is not changed, and the same document gives the same output", () => {
    const input = doc();
    const before = JSON.stringify(input);
    const first = JSON.stringify(sharedComponents(input));
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(sharedComponents(doc()))).toBe(first);
  });

  test("inlining the components gives back every operation as it was", () => {
    const shared = sharedComponents(doc());
    expect(inlinedComponents(shared).paths).toEqual(doc().paths);
    const strange = {
      paths: {
        "/x": { get: { responses: { "401": { $ref: "#/elsewhere" } } } },
      },
    };
    expect(inlinedComponents(strange)).toEqual(strange);
  });

  test("the description check still reads a shared error, under each operation that points at it", () => {
    const spec = doc();
    for (const op of [
      at(spec, "/a", "get"),
      at(spec, "/a", "post"),
      at(spec, "/b", "get"),
    ])
      op.responses = { ...(op.responses as object), "401": error("See #478.") };
    for (const item of Object.values(spec.paths))
      for (const op of Object.values(item)) op.description = "Does a thing.";
    const problems = operationDescriptionProblems(sharedComponents(spec));
    expect(
      problems
        .filter((p) => p.where === "response 401")
        .map((p) => `${p.method} ${p.path}`),
    ).toEqual(["GET /a", "POST /a", "GET /b"]);
  });
});
