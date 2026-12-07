import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";

// The contract between the published spec and what a route really answers, which
// tests/openapi-contract.ts applies to every request a test drives through `app.handle()`: a 2xx
// whose status, media type or body the spec does not declare fails that test. The bodies come from
// the handlers' types, so this catches what the type does not describe (a cast, a runtime field, a
// status set by hand). Objects are checked closed: an unlisted field fails like a missing one, while
// the published spec stays open, as a reference that may grow.

type Schema = Record<string, unknown>;
type Spec = {
  paths?: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, unknown> };
};
type Operation = {
  method: string;
  key: string;
  pattern: RegExp;
  literals: number;
  responses: Record<string, { content?: Record<string, { schema?: Schema }> }>;
};

export interface ContractRequest {
  method: string;
  pathname: string;
}

export interface ContractResponse {
  status: number;
  contentType: string | null;
  // The parsed body when the response is JSON, undefined when it carried none.
  body?: unknown;
}

const METHODS = new Set(["get", "put", "post", "delete", "patch"]);
const COMPONENTS_ID = "openapi-components";
const ISO_DATE_TIME =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;

function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed);
  if (node === null || typeof node !== "object") return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] =
      key === "properties" && value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([name, prop]) => [name, closed(prop)]),
          )
        : closed(value);
  }
  if (
    out.type === "object" &&
    out.properties &&
    !("additionalProperties" in out)
  )
    out.additionalProperties = false;
  return out;
}

// `#/components/schemas/X` points into the spec, which the validator holds under its own id.
function relinked<T>(schema: T): T {
  return JSON.parse(
    JSON.stringify(schema).replaceAll(
      '"#/components/schemas/',
      `"${COMPONENTS_ID}#/components/schemas/`,
    ),
  ) as T;
}

function isJson(contentType: string | null): boolean {
  return (
    !!contentType && /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)
  );
}

// A media type the spec declares covers the response's own when they are equal or the declared one
// is a range (`image/*`, `*/*`).
function covers(declared: string, actual: string): boolean {
  if (declared === "*/*") return true;
  const [type, subtype] = declared.split("/");
  const [actualType, actualSubtype] = actual.split("/");
  return type === actualType && (subtype === "*" || subtype === actualSubtype);
}

export function contractChecker(spec: Spec) {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  // A Date leaves the server as the ISO string JSON writes; the other formats the spec uses (integer
  // and numeric strings, email, binary) only document the value.
  ajv.addFormat("date-time", ISO_DATE_TIME);
  for (const format of ["integer", "numeric", "email", "binary"])
    ajv.addFormat(format, true);
  ajv.addSchema(
    closed(
      relinked({
        $id: COMPONENTS_ID,
        components: { schemas: spec.components?.schemas ?? {} },
      }),
    ) as Schema,
  );
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, raw] of Object.entries(item)) {
      if (!METHODS.has(method) || !raw || typeof raw !== "object") continue;
      const segments = path.split("/").filter(Boolean);
      const source = segments
        .map((segment) =>
          /^\{[^}]+\}$/.test(segment)
            ? "[^/]+"
            : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        )
        .join("/");
      operations.push({
        method: method.toUpperCase(),
        key: `${method.toUpperCase()} ${path}`,
        // the API is mounted under /api, and a test may mount a controller without it
        pattern: new RegExp(`^(?:/api)?/${source}/?$`),
        literals: segments.filter((segment) => !segment.startsWith("{")).length,
        responses: ((raw as { responses?: unknown }).responses ??
          {}) as Operation["responses"],
      });
    }
  }
  // `/v1/agents/models` before `/v1/agents/{id}`: the most literal path wins
  operations.sort((a, b) => b.literals - a.literals);
  const validators = new Map<string, ValidateFunction>();

  const operationFor = (request: ContractRequest): Operation | undefined =>
    operations.find(
      (op) => op.method === request.method && op.pattern.test(request.pathname),
    );

  // A message saying how the response breaks the spec, or null when it keeps it. Only a 2xx of an
  // operation the spec publishes is checked: errors have their own declarations, and a route the
  // spec leaves out (a test's own route, a hidden one) has nothing to keep.
  return (
    request: ContractRequest,
    response: ContractResponse,
  ): string | null => {
    if (response.status < 200 || response.status > 299) return null;
    const op = operationFor(request);
    if (!op) return null;
    const where = `${op.key} answered ${response.status}`;
    const declared = op.responses[String(response.status)];
    if (!declared) {
      const statuses = Object.keys(op.responses).filter((s) => /^2/.test(s));
      return `${where}, a status the spec does not declare (it declares ${statuses.join(", ") || "no 2xx"})`;
    }
    const content = declared.content ?? {};
    const types = Object.keys(content);
    const actual =
      response.contentType?.split(";")[0]?.trim().toLowerCase() ?? null;
    if (types.length === 0) {
      return response.body === undefined && !actual
        ? null
        : `${where} with a body, where the spec declares none`;
    }
    if (!actual)
      return `${where} with no body, where the spec declares ${types.join(", ")}`;
    const type = types.find((t) => covers(t, actual));
    if (!type)
      return `${where} with ${actual}, where the spec declares ${types.join(", ")}`;
    if (!isJson(actual)) return null;
    const schema = content[type]?.schema;
    if (!schema) return null;
    const id = `${op.key} ${response.status} ${type}`;
    let validate = validators.get(id);
    if (!validate) {
      validate = ajv.compile(closed(relinked(schema)) as Schema);
      validators.set(id, validate);
    }
    if (validate(response.body)) return null;
    const problems = (validate.errors ?? [])
      .slice(0, 5)
      .map((error) => {
        const at = error.instancePath || "(body)";
        const extra =
          error.keyword === "additionalProperties"
            ? ` (${(error.params as { additionalProperty?: string }).additionalProperty})`
            : "";
        return `${at} ${error.message}${extra}`;
      })
      .join("; ");
    return `${where} with a body the spec does not describe: ${problems}`;
  };
}
