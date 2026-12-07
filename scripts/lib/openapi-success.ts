// The success responses of the published spec, read from the type each route handler returns, the
// type Eden reads (docs/eden-treaty.md). Nothing goes into a route's `response`, so no response is
// validated or rewritten at runtime.
//
// NOTE: `typescript5` is TypeScript 5.9 under an alias, because TypeScript 7 (native), which
// type-checks the repository, has no JavaScript API. It is a devDependency only for this generator.
import ts from "typescript5";
import {
  type JsonSchema,
  SUCCESS_DOCUMENT_FILE,
  type SuccessDocument,
} from "@/api/lib/openapi";

// Where `bun openapi:generate` writes the document, next to the module that reads it.
export const SUCCESS_FILE = `src/api/lib/${SUCCESS_DOCUMENT_FILE}`;

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

// A handler can return a refusal body on the success path (`set.status = 400; return { error }`), so
// the inferred 2xx type is a union that carries it. A member whose only properties are these is a
// refusal, which the route's error responses document, and leaves the success schema.
const REFUSAL_KEYS = new Set(["error", "field", "error_description", "turnId"]);

// Types a handler returns that are not a JSON body: a raw Response (a file, an HTML page, a stream)
// and Bun's file and HTML-bundle objects. A route that returns only these declares its 2xx by hand,
// in `detail` (successResponses in src/api/lib/openapi.ts).
const RAW_BODY_TYPES = new Set(["Response", "BunFile", "HTMLBundle", "Blob"]);

const MAX_DEPTH = 40;

// Every key of the output is sorted, the union members and enum values too, so the same tree always
// writes the same file whatever order the compiler happened to create its types in.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort())
    out[key] = canonical((value as Record<string, unknown>)[key]);
  return out;
}

function sortedSchemas(schemas: JsonSchema[]): JsonSchema[] {
  const unique = new Map<string, JsonSchema>();
  for (const schema of schemas)
    unique.set(JSON.stringify(canonical(schema)), schema);
  return [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, schema]) => schema);
}

function sortedLiterals<T extends string | number>(values: T[]): T[] {
  return [...new Set(values)].sort((a, b) =>
    typeof a === "number" && typeof b === "number"
      ? a - b
      : String(a) < String(b)
        ? -1
        : String(a) > String(b)
          ? 1
          : 0,
  );
}

// The marker for a value JSON leaves out (undefined, a function): a property of only this type is
// absent from the body.
const ABSENT: JsonSchema = Object.freeze({ "x-absent": true });

export class SchemaWriter {
  readonly components = new Map<string, JsonSchema>();
  // declaration identity → component name, and the reverse, to tell two types of the same name apart
  private readonly names = new Map<ts.Symbol, string>();

  constructor(private readonly checker: ts.TypeChecker) {}

  // The 2xx body schema of a handler's inferred return type, or undefined when nothing of it is a
  // JSON body (only a raw Response, or only refusals).
  successSchema(type: ts.Type): JsonSchema | undefined {
    const members = type.isUnion() ? type.types : [type];
    const body = members.filter(
      (member) => !this.isRawBody(member) && !this.isRefusal(member),
    );
    if (body.length === 0) return undefined;
    const schema = this.union(body, 0);
    return schema === ABSENT ? undefined : schema;
  }

  private isRawBody(type: ts.Type): boolean {
    if (type.isIntersection())
      return type.types.some((member) => this.isRawBody(member));
    const name = (type.aliasSymbol ?? type.getSymbol())?.getName();
    if (name && RAW_BODY_TYPES.has(name)) return true;
    // a handler that hands back a function (the static catch-all) answers with what it returns
    return (
      type.getCallSignatures().length > 0 && type.getProperties().length === 0
    );
  }

  private isRefusal(type: ts.Type): boolean {
    if (!(type.getFlags() & ts.TypeFlags.Object)) return false;
    const present = this.checker
      .getPropertiesOfType(type)
      .filter((prop) => !this.isAbsentType(this.propertyType(prop)));
    return (
      present.some((prop) => prop.getName() === "error") &&
      present.every((prop) => REFUSAL_KEYS.has(prop.getName()))
    );
  }

  private propertyType(prop: ts.Symbol): ts.Type {
    return this.checker.getTypeOfSymbol(prop);
  }

  private isAbsentType(type: ts.Type): boolean {
    const flags = type.getFlags();
    if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return true;
    if (type.isUnion()) return type.types.every((t) => this.isAbsentType(t));
    return false;
  }

  schema(type: ts.Type, depth: number): JsonSchema {
    if (depth > MAX_DEPTH) return {};
    const flags = type.getFlags();
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return {};
    if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return ABSENT;
    if (flags & ts.TypeFlags.Never) return ABSENT;
    if (flags & ts.TypeFlags.Null) return { type: "null" };
    if (flags & ts.TypeFlags.StringLiteral)
      return { type: "string", enum: [(type as ts.StringLiteralType).value] };
    if (flags & ts.TypeFlags.NumberLiteral)
      return { type: "number", enum: [(type as ts.NumberLiteralType).value] };
    if (flags & ts.TypeFlags.BooleanLiteral)
      return {
        type: "boolean",
        enum: [this.checker.typeToString(type) === "true"],
      };
    if (flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral))
      return { type: "string" };
    if (flags & ts.TypeFlags.Number) return { type: "number" };
    if (flags & ts.TypeFlags.Boolean) return { type: "boolean" };
    if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral))
      return { type: "integer" };
    if (flags & ts.TypeFlags.EnumLike && type.isUnion())
      return this.union(type.types, depth);
    if (type.isUnion())
      return this.named(type, depth) ?? this.union(type.types, depth);
    if (flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))
      return this.named(type, depth) ?? this.object(type, depth);
    return {};
  }

  // A union: undefined leaves (it makes a property optional, see object), `true | false` is a
  // boolean, literals of one primitive become one enum, and null rides along as its own member.
  union(types: readonly ts.Type[], depth: number): JsonSchema {
    const strings: string[] = [];
    const numbers: number[] = [];
    const booleans = new Set<boolean>();
    let nullable = false;
    const others: JsonSchema[] = [];
    for (const member of types) {
      const schema = this.schema(member, depth + 1);
      if (schema === ABSENT) continue;
      if (schema.type === "null" && Object.keys(schema).length === 1) {
        nullable = true;
        continue;
      }
      const values = schema.enum as unknown[] | undefined;
      if (values && Object.keys(schema).length === 2) {
        if (schema.type === "string") {
          strings.push(...(values as string[]));
          continue;
        }
        if (schema.type === "number") {
          numbers.push(...(values as number[]));
          continue;
        }
        if (schema.type === "boolean") {
          for (const value of values as boolean[]) booleans.add(value);
          continue;
        }
      }
      others.push(schema);
    }
    if (strings.length > 0)
      others.push({ type: "string", enum: sortedLiterals(strings) });
    if (numbers.length > 0)
      others.push({ type: "number", enum: sortedLiterals(numbers) });
    if (booleans.size === 2) others.push({ type: "boolean" });
    else if (booleans.size === 1)
      others.push({ type: "boolean", enum: [...booleans] });
    const members = sortedSchemas(others);
    if (nullable) members.push({ type: "null" });
    if (members.length === 0) return ABSENT;
    if (members.length === 1) return members[0] as JsonSchema;
    return { anyOf: members };
  }

  // A named DTO declared in the project becomes a component and is referenced by name. A generic
  // instantiation, a library type or an anonymous type is written inline.
  private named(type: ts.Type, depth: number): JsonSchema | undefined {
    const symbol = this.nameSymbol(type);
    if (!symbol) return undefined;
    const existing = this.names.get(symbol);
    if (existing) return { $ref: `#/components/schemas/${existing}` };
    // the name is taken before the body is read, so a DTO that contains itself references itself
    const name = this.componentName(symbol);
    this.names.set(symbol, name);
    this.components.set(name, {});
    const body = type.isUnion()
      ? this.union(type.types, depth)
      : this.object(type, depth);
    const selfReferencing = JSON.stringify(body).includes(
      `"#/components/schemas/${name}"`,
    );
    if (!this.isObjectLike(body) && !selfReferencing) {
      this.names.delete(symbol);
      this.components.delete(name);
      return body;
    }
    this.components.set(name, body);
    return { $ref: `#/components/schemas/${name}` };
  }

  private nameSymbol(type: ts.Type): ts.Symbol | undefined {
    if (type.aliasSymbol) {
      if (type.aliasTypeArguments?.length) return undefined;
      return this.projectSymbol(type.aliasSymbol);
    }
    const symbol = type.getSymbol();
    if (!symbol) return undefined;
    if (
      !(symbol.getFlags() & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))
    )
      return undefined;
    const reference = type as ts.TypeReference;
    if (
      type.getFlags() & ts.TypeFlags.Object &&
      (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference &&
      this.checker.getTypeArguments(reference).length > 0
    )
      return undefined;
    return this.projectSymbol(symbol);
  }

  private projectSymbol(symbol: ts.Symbol): ts.Symbol | undefined {
    const declaration = symbol.getDeclarations()?.[0];
    if (!declaration) return undefined;
    const file = declaration.getSourceFile().fileName;
    if (file.includes("/node_modules/")) return undefined;
    return symbol;
  }

  private componentName(symbol: ts.Symbol): string {
    const base = symbol.getName();
    const taken = new Set(this.components.keys());
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
  }

  private isObjectLike(schema: JsonSchema): boolean {
    if (schema.type === "object") return true;
    const members = schema.anyOf as JsonSchema[] | undefined;
    return !!members?.some(
      (member) => this.isObjectLike(member) || "$ref" in member,
    );
  }

  // An object as JSON.stringify writes it: a `toJSON` decides the value (a Date is its ISO string),
  // an array is an array, methods and undefined leave, and an index signature is the open part.
  private object(type: ts.Type, depth: number): JsonSchema {
    const toJson = type.getProperty("toJSON");
    if (toJson) {
      const signature = this.checker
        .getTypeOfSymbol(toJson)
        .getCallSignatures()[0];
      if (signature) {
        const result = this.schema(signature.getReturnType(), depth + 1);
        const name = type.getSymbol()?.getName();
        return name === "Date" && result.type === "string"
          ? { type: "string", format: "date-time" }
          : result;
      }
    }
    if (this.checker.isTupleType(type)) {
      const items = this.checker
        .getTypeArguments(type as ts.TypeReference)
        .map((item) => this.schema(item, depth + 1));
      return {
        type: "array",
        prefixItems: items,
        minItems: items.length,
        maxItems: items.length,
      };
    }
    if (this.checker.isArrayType(type)) {
      const [item] = this.checker.getTypeArguments(type as ts.TypeReference);
      const schema = item ? this.schema(item, depth + 1) : {};
      return { type: "array", items: schema === ABSENT ? {} : schema };
    }
    if (
      type.getCallSignatures().length > 0 &&
      type.getProperties().length === 0
    )
      return ABSENT;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const prop of this.checker.getPropertiesOfType(type)) {
      const name = prop.getName();
      if (name.startsWith("__@")) continue;
      if (prop.getFlags() & ts.SymbolFlags.Method) continue;
      const propType = this.propertyType(prop);
      if (
        propType.getCallSignatures().length > 0 &&
        propType.getProperties().every((p) => p.getName() === "prototype")
      )
        continue;
      const schema = this.schema(propType, depth + 1);
      if (schema === ABSENT) continue;
      properties[name] = schema;
      const optional =
        prop.getFlags() & ts.SymbolFlags.Optional ||
        (propType.isUnion() &&
          propType.types.some((member) => this.isAbsentType(member)));
      if (!optional) required.push(name);
    }
    const out: JsonSchema = { type: "object" };
    if (Object.keys(properties).length > 0) out.properties = properties;
    if (required.length > 0) out.required = required.sort();
    const index = this.checker.getIndexInfoOfType(type, ts.IndexKind.String);
    if (index) {
      const value = this.schema(index.type, depth + 1);
      out.additionalProperties = value === ABSENT ? {} : value;
    }
    return out;
  }
}

// The route tree Eden reads: `App["~Routes"]`, nested by path segment, an operation under its
// lowercase method, and its `response` keyed by status.
function collectOperations(
  checker: ts.TypeChecker,
  routes: ts.Type,
): { key: string; status: string; type: ts.Type }[] {
  const out: { key: string; status: string; type: ts.Type }[] = [];
  const walk = (node: ts.Type, segments: string[]) => {
    for (const prop of checker.getPropertiesOfType(node)) {
      const name = prop.getName();
      const value = checker.getTypeOfSymbol(prop);
      const response = METHODS.has(name)
        ? checker.getPropertyOfType(value, "response")
        : undefined;
      if (response) {
        const statuses = checker.getTypeOfSymbol(response);
        const path = specPath(segments);
        if (path === null) continue;
        for (const status of checker.getPropertiesOfType(statuses)) {
          if (!/^2\d\d$/.test(status.getName())) continue;
          out.push({
            key: `${name.toUpperCase()} ${path}`,
            status: status.getName(),
            type: checker.getTypeOfSymbol(status),
          });
        }
        continue;
      }
      walk(value, [...segments, name]);
    }
  };
  walk(routes, []);
  return out;
}

// `/api/v1/agents/:id` as the spec writes it, `/v1/agents/{id}`, without the trailing slash of a
// group's index route. Null for a route outside the API (the SPA, `/.well-known`).
export function specPath(segments: string[]): string | null {
  if (segments[0] !== "api") return null;
  const rest = segments
    .slice(1)
    .map((segment) => segment.replace(/^:(.+)$/, "{$1}"));
  const path = `/${rest.join("/")}`.replace(/\/+$/, "");
  return path === "" ? "/" : path;
}

// Builds the program over the app's entry with the repository's own compiler options and returns
// the success document. Slow (the whole app is type-checked, about ten seconds), so it runs only in
// `bun openapi:generate` and `bun openapi:check`.
export function inferSuccessDocument(root: string): SuccessDocument {
  const configPath = ts.findConfigFile(
    root,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  if (!configPath) throw new Error(`openapi: no tsconfig.json under ${root}`);
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config,
    ts.sys,
    root,
  );
  const entry = `${root}/src/app.ts`;
  const program = ts.createProgram({
    rootNames: [entry],
    options: config.options,
  });
  return successDocumentOf(program, entry);
}

// The success document of the `App` type an entry file declares: its `~Routes` tree, each 2xx of
// each operation as a schema, sorted so the same tree always writes the same file.
export function successDocumentOf(
  program: ts.Program,
  entry: string,
): SuccessDocument {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  if (!source) throw new Error(`openapi: ${entry} is not in the program`);
  let app: ts.Type | undefined;
  ts.forEachChild(source, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "App")
      app = checker.getTypeAtLocation(node.name);
  });
  const routesSymbol = app && checker.getPropertyOfType(app, "~Routes");
  if (!routesSymbol)
    throw new Error(`openapi: ${entry} declares no App type with routes`);
  const writer = new SchemaWriter(checker);
  const operations: Record<string, Record<string, JsonSchema>> = {};
  const found = collectOperations(
    checker,
    checker.getTypeOfSymbol(routesSymbol),
  ).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const { key, status, type } of found) {
    const schema = writer.successSchema(type);
    if (!schema) continue;
    operations[key] ??= {};
    (operations[key] as Record<string, JsonSchema>)[status] = schema;
  }
  return canonical({
    components: Object.fromEntries(writer.components),
    operations,
  }) as SuccessDocument;
}
