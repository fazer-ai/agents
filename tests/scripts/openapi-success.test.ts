import { describe, expect, test } from "bun:test";
import ts from "typescript5";
import { specPath, successDocumentOf } from "../../scripts/lib/openapi-success";

// The generator over a program of one in-memory file that declares an `App` the way Elysia types
// one: `~Routes`, nested by path segment, each operation's `response` keyed by status.
const ENTRY = "/virtual/app.ts";

function documentOf(source: string) {
  const options: ts.CompilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) =>
    name === ENTRY
      ? ts.createSourceFile(name, source, version)
      : getSourceFile(name, version, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === ENTRY || fileExists(name);
  const program = ts.createProgram({ rootNames: [ENTRY], options, host });
  return successDocumentOf(program, ENTRY);
}

// An App with one GET under /api/v1/things whose 200 is `body`, plus whatever `extra` declares.
function documentFor(body: string, extra = "") {
  return documentOf(`
    ${extra}
    export type App = {
      "~Routes": {
        api: { v1: { things: { get: { response: { 200: ${body}; 404: { error: string } } } } } };
      };
    };
  `);
}

const schemaOf = (body: string, extra = "") =>
  documentFor(body, extra).operations["GET /v1/things"]?.["200"];

describe("specPath", () => {
  test("drops the /api mount, turns :id into {id} and the index route into its group", () => {
    expect(specPath(["api", "v1", "agents", ":id"])).toBe("/v1/agents/{id}");
    expect(specPath(["api", "v1", "agents", ""])).toBe("/v1/agents");
    expect(specPath(["api", "health"])).toBe("/health");
    expect(specPath([".well-known", "x"])).toBeNull();
  });
});

describe("the success schema read from a handler's type", () => {
  test("an object lists its fields sorted, the required ones apart from the optional", () => {
    const schema = schemaOf("{ b: number; a: string; c?: boolean }");
    expect(Object.keys(schema?.properties as object)).toEqual(["a", "b", "c"]);
    expect(Object.keys(schema as object)).toEqual([
      "properties",
      "required",
      "type",
    ]);
    expect(schema).toEqual({
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "number" },
        c: { type: "boolean" },
      },
      required: ["a", "b"],
    });
  });

  test("a Date is the ISO string JSON writes, and null rides along in anyOf", () => {
    expect(schemaOf("{ at: Date; seen: Date | null }")).toEqual({
      type: "object",
      properties: {
        at: { type: "string", format: "date-time" },
        seen: {
          anyOf: [{ type: "string", format: "date-time" }, { type: "null" }],
        },
      },
      required: ["at", "seen"],
    });
  });

  test("literals become one sorted enum, and true | false a boolean", () => {
    expect(
      schemaOf(`{ role: "b" | "a" | "c"; n: 3 | 1; flag: boolean; on: true }`),
    ).toEqual({
      type: "object",
      properties: {
        flag: { type: "boolean" },
        n: { type: "number", enum: [1, 3] },
        on: { type: "boolean", enum: [true] },
        role: { type: "string", enum: ["a", "b", "c"] },
      },
      required: ["flag", "n", "on", "role"],
    });
  });

  test("a property JSON leaves out (undefined, a function) is not in the body", () => {
    expect(
      schemaOf(
        "{ a: string; gone: undefined; maybe: string | undefined; f: () => void }",
      ),
    ).toEqual({
      type: "object",
      properties: { a: { type: "string" }, maybe: { type: "string" } },
      required: ["a"],
    });
  });

  test("an array, a tuple and a map", () => {
    expect(
      schemaOf(
        "{ list: string[]; pair: [string, number]; byKey: Record<string, number> }",
      ),
    ).toEqual({
      type: "object",
      properties: {
        byKey: { type: "object", additionalProperties: { type: "number" } },
        list: { type: "array", items: { type: "string" } },
        pair: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "number" }],
          minItems: 2,
          maxItems: 2,
        },
      },
      required: ["byKey", "list", "pair"],
    });
  });

  test("a value with toJSON is what toJSON returns", () => {
    expect(
      schemaOf(
        "{ amount: Money }",
        "class Money { toJSON(): string { return ''; } }",
      ),
    ).toEqual({
      type: "object",
      properties: { amount: { type: "string" } },
      required: ["amount"],
    });
  });

  test("a named DTO of the project is a component, referenced wherever it appears", () => {
    const doc = documentFor(
      "{ items: ThingDto[]; first: ThingDto | null }",
      "interface ThingDto { id: string }",
    );
    expect(doc.components).toEqual({
      ThingDto: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    });
    expect(doc.operations["GET /v1/things"]?.["200"]).toEqual({
      type: "object",
      properties: {
        first: {
          anyOf: [{ $ref: "#/components/schemas/ThingDto" }, { type: "null" }],
        },
        items: {
          type: "array",
          items: { $ref: "#/components/schemas/ThingDto" },
        },
      },
      required: ["first", "items"],
    });
  });

  test("a recursive DTO references itself instead of unrolling", () => {
    const doc = documentFor("Node", "interface Node { children: Node[] }");
    expect(doc.components.Node).toEqual({
      type: "object",
      properties: {
        children: {
          type: "array",
          items: { $ref: "#/components/schemas/Node" },
        },
      },
      required: ["children"],
    });
  });

  test("two DTOs of the same name get two components, the nested one numbered", () => {
    const doc = documentFor(
      "A.Item",
      `namespace B { export interface Item { b: number } }
       namespace A { export interface Item { inner: B.Item } }`,
    );
    expect(doc.components).toEqual({
      Item: {
        type: "object",
        properties: { inner: { $ref: "#/components/schemas/Item2" } },
        required: ["inner"],
      },
      Item2: {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
      },
    });
  });

  test("a library type is written inline, never as a component", () => {
    const doc = documentFor("{ d: PropertyDescriptor }");
    expect(doc.components).toEqual({});
    expect(
      (
        doc.operations["GET /v1/things"]?.["200"]?.properties as Record<
          string,
          Record<string, unknown>
        >
      )?.d?.type,
    ).toBe("object");
  });

  test("a refusal the handler returns on the success path leaves the success schema", () => {
    expect(
      schemaOf(
        "{ error: string; user?: undefined } | { user: { id: string }; error?: undefined }",
      ),
    ).toEqual({
      type: "object",
      properties: {
        user: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      required: ["user"],
    });
  });

  test("a body with an error field next to others is still a success body", () => {
    expect(schemaOf("{ ok: false; error: string }")).toEqual({
      type: "object",
      properties: {
        error: { type: "string" },
        ok: { type: "boolean", enum: [false] },
      },
      required: ["error", "ok"],
    });
  });

  test("a raw Response leaves the union, and a route that returns only one gets no schema", () => {
    expect(schemaOf("Response | { ok: true }")).toEqual({
      type: "object",
      properties: { ok: { type: "boolean", enum: [true] } },
      required: ["ok"],
    });
    expect(
      documentFor("Response").operations["GET /v1/things"],
    ).toBeUndefined();
    expect(
      documentFor("Response | { error: string }").operations["GET /v1/things"],
    ).toBeUndefined();
  });

  test("only 2xx statuses are read, each under its own code", () => {
    const doc = documentOf(`
      export type App = {
        "~Routes": {
          api: { v1: { things: { post: { response: {
            200: { a: string }; 201: { b: string }; 422: { problems: string[] };
          } } } } };
        };
      };
    `);
    expect(Object.keys(doc.operations["POST /v1/things"] ?? {})).toEqual([
      "200",
      "201",
    ]);
  });

  test("the same source writes the same document, byte for byte", () => {
    const source = `
      interface B { z: string; a: number }
      interface A { list: B[]; kind: "y" | "x" | "z" }
      export type App = {
        "~Routes": {
          api: {
            b: { get: { response: { 200: B | A | null } } };
            a: { ":id": { delete: { response: { 200: { ok: boolean } } } } };
          };
        };
      };
    `;
    const first = JSON.stringify(documentOf(source));
    expect(JSON.stringify(documentOf(source))).toBe(first);
    expect(Object.keys(documentOf(source).operations)).toEqual([
      "DELETE /a/{id}",
      "GET /b",
    ]);
  });
});
