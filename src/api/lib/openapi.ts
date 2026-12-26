import { readFileSync } from "node:fs";
import { type DocumentDecoration, type TSchema, t } from "elysia";

// Shared OpenAPI documentation helpers (DEV-only docs at /api/docs): a standard error-response
// schema, an `errors(...)` builder for the `response` status map, and a `doc(...)` builder for `detail`.
//
// SAFETY: declaring only ERROR statuses in `response` does NOT validate the 2xx path (Elysia validates
// per declared status), and onError's raw `Response.json({ error })` (src/app.ts) skips response
// validation too, so these annotations are documentation-only and carry no runtime-validation risk.

// The canonical error body every endpoint returns on failure: `{ error: "<message>" }`, plus the
// name of the value the refusal is about when it is about one (see src/api/lib/refusal.ts).
export const ErrorResponse = t.Object(
  {
    error: t.String({ description: "Human-readable error message." }),
    field: t.Optional(
      t.String({
        description:
          "The value the refusal is about, by the server's name for it (a column, a patch key, or a dotted path into a settings bag). Absent when the refusal is not about one input. Never localized.",
      }),
    ),
  },
  { description: "Error response." },
);

// OAuth 2.1 error body (RFC 6749 §5.2): `error` code + optional `error_description`.
export const OAuthErrorResponse = t.Object(
  {
    error: t.String({ description: "OAuth error code (e.g. invalid_grant)." }),
    error_description: t.Optional(t.String()),
  },
  { description: "OAuth 2.1 error response." },
);

const STATUS_DESCRIPTION: Record<number, string> = {
  400: "Bad request — validation failed or the input was malformed.",
  401: "Unauthorized — missing or invalid credentials.",
  403: "Forbidden — authenticated but not allowed (role or tenant gate).",
  404: "Not found.",
  409: "Conflict — a duplicate or a state conflict.",
  410: "Gone — the resource has expired.",
  413: "Payload too large.",
  415: "Unsupported media type.",
  422: "Unprocessable — the input is syntactically valid but semantically rejected.",
  // Two producers, and the routes that DECLARE it are the second kind: the rate limiter answers 429
  // from its own handler on any route, without appearing in a response map, while a spend ceiling
  // that has been reached is a documented outcome of the playground endpoints. A description naming
  // only the limiter would be false about every route that lists this status.
  429: "Too many requests — rate limited, or a spend ceiling has been reached.",
  // Declared only where the body says more than the bare 500 every route can answer: the playground's
  // turn entry points, whose failure names the turn it ended.
  500: "Internal error — the request failed on the server.",
  502: "Bad gateway — an upstream dependency failed.",
  503: "Service unavailable: a dependency is down, or the request ran out of time.",
  504: "Gateway timeout: an upstream dependency did not answer in time.",
};

// A route's own description of a status adds to the shared one and never replaces it: a status has
// causes every route shares (the role and tenant gates, the rate limiter, an upstream failure), so a
// route names the causes it adds, and a reader still sees that others exist.
export function errorDescription(status: number, routeCauses?: string): string {
  const shared = STATUS_DESCRIPTION[status] ?? "Error.";
  return routeCauses
    ? `${shared} Causes on this route include: ${routeCauses}`
    : shared;
}

// The per-status error body shared by `errors(...)` and `errorResponse(...)`, so the two
// builders can never drift apart in the published spec.
function errorSchema(
  status: number,
  description?: string,
  extra?: Record<string, TSchema>,
): typeof ErrorResponse {
  return t.Object(
    {
      error: t.String(),
      field: t.Optional(t.String()),
      turnId: t.Optional(
        t.String({
          description:
            "The playground turn this refusal ended, for its lines on the Logs page (source=playground).",
        }),
      ),
      ...extra,
    },
    { description: errorDescription(status, description) },
  );
}

// The `response` status map for the error codes a route can return, each with the standard error
// body. The `const` type parameter keeps LITERAL numeric keys: a `Record<number, …>` would tell the
// Eden treaty client that every status, 200 included, is the error body. A status can come as
// `[status, description]` when the route's reason for it is worth saying, because what a route
// refuses and why belongs to the response, not to the route's description. The third item is what that
// answer carries beside the sentence, published and left out of the type.
type ErrorStatus =
  | number
  | readonly [number, string]
  | readonly [number, string, Record<string, TSchema>];
type StatusOf<E> = E extends readonly [infer N extends number, ...unknown[]]
  ? N
  : E;

// The keys of an open record (`t.Record(t.String(), t.Unknown())`), each with its description, for the
// published document only. Never a `properties` on the schema itself: Elysia's `normalize` strips
// what a schema with `properties` does not declare, and these records are open so the service can
// refuse an unsupported shape with a message of its own. normalizeOpenApiDocument publishes them.
export const DESCRIBED_KEYS = "x-described-keys";

export function describedKeys(
  keys: Record<string, string>,
): Record<typeof DESCRIBED_KEYS, Record<string, string>> {
  return { [DESCRIBED_KEYS]: keys };
}

export function errors<const S extends readonly ErrorStatus[]>(
  ...statuses: S
): { [K in StatusOf<S[number]> & number]: typeof ErrorResponse } {
  const out = {} as {
    [K in StatusOf<S[number]> & number]: typeof ErrorResponse;
  };
  for (const entry of statuses) {
    const [code, description, extra] =
      typeof entry === "number" ? [entry] : entry;
    (out as Record<number, typeof ErrorResponse>)[code] = errorSchema(
      code,
      description,
      extra,
    );
  }
  return out;
}

// Build a `detail` fragment (summary + optional description) for a route. Tags stay at the instance
// level; the rare per-route tag is set inline (the mixed v1 controller).
export function doc(
  summary: string,
  description?: string,
): { summary: string; description?: string } {
  return description ? { summary, description } : { summary };
}

// Doc-only `detail.responses` entries for routes that declare no `response` schema
// (single-status routes: always-200 acks, the HTML OAuth popups, the /v1/mcp 405 stubs). OpenAPI
// requires at least one response per operation, so without these the published spec fails
// validation. Living under `detail` keeps them pure documentation — declaring a `response` schema
// instead would turn on runtime response validation for that status and rewrite the Eden treaty
// success type. The Extract narrows to the inline response-object member (drops the $ref member)
// so callers can extend an entry (e.g. add documented headers) with a spread.
export type ResponseDoc = Extract<
  NonNullable<DocumentDecoration["responses"]>[string],
  { description: string }
>;

export function jsonResponse(
  description: string,
  schema?: TSchema,
): ResponseDoc {
  return {
    description,
    ...(schema ? { content: { "application/json": { schema } } } : {}),
  };
}

// The OAuth popup callbacks: every status carries HTML (the page postMessages the result to
// its opener and self-closes), so the standard JSON error map does not apply.
export function htmlResponse(description: string): ResponseDoc {
  return {
    description,
    content: { "text/html": { schema: t.String() } },
  };
}

// Doc-only twin of one `errors(...)` entry, for routes that must document BOTH a success and
// error statuses inside `detail.responses` (the openapi plugin replaces `responses` wholesale when
// a `response` schema is present, so mixing `response: errors(...)` with a `detail` 200 drops the
// 200). Reuses `errorSchema` so the published spec stays byte-uniform with `errors(...)`.
export function errorResponse(
  status: number,
  description?: string,
): ResponseDoc {
  const schema = errorSchema(status, description);
  return {
    description: schema.description ?? "Error.",
    content: { "application/json": { schema } },
  };
}

// A raw body (a file, an image, a PDF), for a route that answers with a Response: the generator
// reads the 2xx of every other route from the type its handler returns (scripts/lib/openapi-success.ts),
// and a Response says nothing about its bytes, so these routes declare their success by hand.
export function binaryResponse(
  description: string,
  mediaTypes: readonly string[],
): ResponseDoc {
  return {
    description,
    content: Object.fromEntries(
      mediaTypes.map((type) => [
        type,
        { schema: { type: "string", format: "binary" } },
      ]),
    ),
  };
}

// The success responses of the published spec. Every operation's 2xx body is read from the type its
// handler returns, and `bun openapi:generate` writes it to SUCCESS_DOCUMENT_FILE, which the spec route
// merges into each operation (withSuccessResponses). A route declares its success here, in `detail`,
// only when the type cannot say it: a raw Response (successResponses), or a status other than 200
// (successStatus). Both are vendor keys that withSuccessResponses reads and removes, because the
// openapi plugin replaces `detail.responses` wholesale when a route has a `response` map, and a 2xx in
// that map would turn on runtime validation of the body.
export const SUCCESS_RESPONSES_KEY = "x-success-responses";
export const SUCCESS_STATUS_KEY = "x-success-status";

export function successResponses(
  responses: Readonly<Record<number, ResponseDoc>>,
): DocumentDecoration {
  return {
    [SUCCESS_RESPONSES_KEY]: responses,
  } as unknown as DocumentDecoration;
}

// For a handler that sets `set.status = 201` (or 202): the body is still read from its type, under
// this status instead of 200.
export function successStatus(status: 201 | 202): DocumentDecoration {
  return { [SUCCESS_STATUS_KEY]: status } as unknown as DocumentDecoration;
}

export type JsonSchema = Record<string, unknown>;

// What `bun openapi:generate` writes: the 2xx body schema of each operation keyed `METHOD /path` in the
// spec's spelling, and the named DTOs those schemas reference by `#/components/schemas/<name>`.
export interface SuccessDocument {
  components: Record<string, JsonSchema>;
  operations: Record<string, Record<string, JsonSchema>>;
}

export const SUCCESS_DOCUMENT_FILE = "openapi-success.generated.json";

// Read on each request for the spec, which only the development server and `bun openapi:generate`
// make, so the document always reflects the file the generator just wrote. Missing, it is empty, and
// every operation then fails the check for a 2xx.
export function readSuccessDocument(): SuccessDocument {
  try {
    return JSON.parse(
      readFileSync(`${import.meta.dir}/${SUCCESS_DOCUMENT_FILE}`, "utf8"),
    ) as SuccessDocument;
  } catch {
    return { components: {}, operations: {} };
  }
}

const SUCCESS_DESCRIPTION: Record<string, string> = {
  "200": "OK.",
  "201": "Created.",
  "202": "Accepted.",
};

type SuccessOperation = {
  responses?: Record<string, unknown>;
  [SUCCESS_RESPONSES_KEY]?: Record<string, unknown>;
  [SUCCESS_STATUS_KEY]?: number;
};

function declaresSuccess(responses: Record<string, unknown>): boolean {
  return Object.keys(responses).some((status) => /^[23]/.test(status));
}

// Returns a copy of the generated document with each operation's success responses: the ones it
// declares by hand (detail.responses on a route without a `response` map, or successResponses), else
// the 2xx read from its handler's type, under successStatus when the route set one. A hand-declared
// success with a description and no body takes the body from the type. The named DTOs join
// components.schemas.
export function withSuccessResponses<T>(spec: T, success: SuccessDocument): T {
  const doc = structuredClone(spec) as SpecDocument & {
    components?: { schemas?: Record<string, unknown> };
  };
  for (const [rawPath, item] of Object.entries(doc.paths ?? {})) {
    const path = rawPath === "/" ? rawPath : rawPath.replace(/\/$/, "");
    for (const [method, raw] of Object.entries(item)) {
      if (raw === null || typeof raw !== "object") continue;
      const op = raw as SuccessOperation;
      const byHand = op[SUCCESS_RESPONSES_KEY];
      const status = op[SUCCESS_STATUS_KEY];
      delete op[SUCCESS_RESPONSES_KEY];
      delete op[SUCCESS_STATUS_KEY];
      if (!OPENAPI_OPERATION_METHODS.has(method)) continue;
      const responses = op.responses ?? {};
      if (byHand) {
        op.responses = { ...byHand, ...responses };
        continue;
      }
      const inferred = success.operations[`${method.toUpperCase()} ${path}`];
      if (declaresSuccess(responses)) {
        // a success declared by hand with only its description takes the body from the type
        for (const [code, response] of Object.entries(responses)) {
          const schema = inferred?.[code];
          const declared = response as { content?: unknown };
          if (
            schema &&
            declared &&
            typeof declared === "object" &&
            !declared.content
          )
            responses[code] = {
              ...declared,
              content: { "application/json": { schema } },
            };
        }
        continue;
      }
      if (!inferred) continue;
      const out: Record<string, unknown> = {};
      for (const [code, schema] of Object.entries(inferred)) {
        const published = code === "200" && status ? String(status) : code;
        out[published] = {
          description: SUCCESS_DESCRIPTION[published] ?? "Success.",
          content: { "application/json": { schema } },
        };
      }
      op.responses = { ...out, ...responses };
    }
  }
  const names = Object.keys(success.components);
  if (names.length > 0) {
    doc.components ??= {};
    doc.components.schemas ??= {};
    const schemas = doc.components.schemas;
    for (const name of names) {
      if (name in schemas)
        throw new Error(
          `openapi: the DTO ${name} collides with a component the route schemas already declare`,
        );
      schemas[name] = success.components[name];
    }
  }
  return doc as T;
}

// The `x-tenant-id` header picks the tenant a request runs in, and for a person in several tenants the
// membership whose role it carries. It lives in no route schema (a header schema would make Elysia
// drop every other header from the context), so the spec declares it from here: on every
// authenticated operation, unless the operation opts out with `NO_TENANT_SELECTOR` because the header
// picks no tenant there (a route about the caller's own account, the creation of a tenant, a
// SUPER_ADMIN route on the instance itself, a transport with its own token). The opt-out is a vendor
// key on `detail`, which `declareTenantHeader` reads and removes, so it never reaches a document.
export const TENANT_SELECTOR_KEY = "x-tenant-selector";
export const NO_TENANT_SELECTOR = {
  [TENANT_SELECTOR_KEY]: false,
} as unknown as DocumentDecoration;

// An operation whose path names the tenant itself (`/v1/tenants/{id}`) keeps the header optional,
// with no value, in the development spec too: a prefilled "1" would contradict its description.
export const TENANT_IN_PATH = {
  [TENANT_SELECTOR_KEY]: "path",
} as unknown as DocumentDecoration;

// The routes that refuse an API key (`requireSession`, src/api/lib/step-up.ts) say so in the spec,
// instead of inheriting the global bearer-or-cookie default.
export const SESSION_ONLY: DocumentDecoration = {
  security: [{ sessionCookie: [] }],
};

// The security scheme of the MCP transport: its own Bearer, apart from the REST API's `bearerToken`,
// because REST reads only an API key while the transport also takes an MCP OAuth access token.
export const MCP_SECURITY_SCHEME = "mcpBearer";

// Header parameters a route declares for the spec alone. Elysia replaces `detail.parameters` with
// the ones its schemas generate, and a `headers` schema would drop every other header from the
// context, so the route names them under this vendor key and `declareHeaderParameters` moves them
// into the operation's parameters.
export const HEADER_PARAMETERS_KEY = "x-header-parameters";

export type HeaderParameter = {
  name: string;
  required: boolean;
  description: string;
};

export function headerParameters(
  list: readonly HeaderParameter[],
): DocumentDecoration {
  return { [HEADER_PARAMETERS_KEY]: list } as unknown as DocumentDecoration;
}

// Returns a copy of the document with each operation's `headerParameters` written into its
// parameters, after the ones its schemas generate, and the vendor key removed everywhere.
export function declareHeaderParameters<T>(spec: T): T {
  const doc = structuredClone(spec) as SpecDocument;
  for (const item of Object.values(doc.paths ?? {})) {
    for (const raw of Object.values(item)) {
      if (raw === null || typeof raw !== "object") continue;
      const op = raw as SpecOperation & {
        [HEADER_PARAMETERS_KEY]?: HeaderParameter[];
      };
      const declared = op[HEADER_PARAMETERS_KEY];
      delete op[HEADER_PARAMETERS_KEY];
      if (!Array.isArray(declared)) continue;
      op.parameters = [
        ...(op.parameters ?? []),
        ...declared.map(({ name, required, description }) => ({
          name,
          in: "header",
          required,
          description,
          schema: { type: "string" },
        })),
      ];
    }
  }
  return doc as T;
}

// Sent by `bun openapi:generate` (scripts/build-openapi.ts) to read the document as it is
// published, without the development prefill of the tenant header.
export const OPENAPI_PUBLISH_HEADER = "x-openapi-publish";

const TENANT_HEADER_DESCRIPTION =
  "Tenant id this request runs in. A fleet API key or SUPER_ADMIN session sends it on every tenant-scoped operation, including one with a resource id in the path, unless the path, query or body names the tenant. Fleet-wide operations ignore it, as does a tenant API key. A person in several tenants picks the membership used, the oldest when absent.";

const OPENAPI_OPERATION_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

type SpecParameter = {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
  example?: unknown;
};
type SpecOperation = {
  security?: unknown[];
  parameters?: SpecParameter[];
  [TENANT_SELECTOR_KEY]?: unknown;
};
type SpecDocument = {
  security?: unknown[];
  paths?: Record<string, Record<string, unknown>>;
};

// Returns a copy of the generated document with `x-tenant-id` declared where it applies: optional,
// with no value, for the published spec. With `prefill` (the spec the development server shows in
// Scalar) it is marked required with the value "1", only so Scalar sends it by default; auth still
// decides whether it is honored. A copy, because the openapi plugin caches the document it returns.
export function declareTenantHeader<T>(
  spec: T,
  { prefill }: { prefill: boolean },
): T {
  const doc = structuredClone(spec) as SpecDocument;
  for (const item of Object.values(doc.paths ?? {})) {
    for (const [method, raw] of Object.entries(item)) {
      if (raw === null || typeof raw !== "object") continue;
      const op = raw as SpecOperation;
      const optedOut = op[TENANT_SELECTOR_KEY] === false;
      const tenantInPath = op[TENANT_SELECTOR_KEY] === "path";
      // removed from every entry, the WebSocket routes' `ws` included, before the method check
      delete op[TENANT_SELECTOR_KEY];
      if (!OPENAPI_OPERATION_METHODS.has(method)) continue;
      const security = op.security ?? doc.security ?? [];
      if (optedOut || security.length === 0) continue;
      op.parameters ??= [];
      if (
        op.parameters.some(
          (p) => p?.name === "x-tenant-id" && p?.in === "header",
        )
      ) {
        continue;
      }
      // An operation that also takes an anonymous caller (`{}`, GET /auth/me) is never prefilled:
      // a member outside tenant 1 would get a 403 from Scalar's default request.
      const anonymousAllowed = security.some(
        (s) =>
          s !== null && typeof s === "object" && Object.keys(s).length === 0,
      );
      op.parameters.push(
        prefill && !anonymousAllowed && !tenantInPath
          ? {
              name: "x-tenant-id",
              in: "header",
              required: true,
              description: `${TENANT_HEADER_DESCRIPTION} Prefilled in this development spec so Scalar sends it.`,
              schema: { type: "string", default: "1" },
              example: "1",
            }
          : {
              name: "x-tenant-id",
              in: "header",
              required: false,
              description: TENANT_HEADER_DESCRIPTION,
              schema: { type: "string" },
            },
      );
    }
  }
  return doc as T;
}

// The plugin gives a `t.File` the default "File", a string a client would prefill as the field's
// text instead of offering a file picker. A binary node has no default.
function withoutFileDefaults(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutFileDefaults);
  if (node === null || typeof node !== "object") return node;
  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "default" && record.format === "binary") continue;
    out[key] = withoutFileDefaults(value);
  }
  return out;
}

// Whether a schema has a node with `format: "binary"` anywhere below it: a property or an enum
// value spelled "binary" is not a file.
function carriesFile(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(carriesFile);
  if (node === null || typeof node !== "object") return false;
  const record = node as Record<string, unknown>;
  if (record.format === "binary") return true;
  return Object.values(record).some(carriesFile);
}

// The plugin lists JSON, urlencoded and multipart for every object body, but a file
// (`format: "binary"`, a `t.File`) travels only as multipart/form-data. A client that picks the first
// listed type (JSON) would send an upload that cannot work, so a body that carries a file publishes
// multipart alone. Documentation only: the route still parses what it parsed before, and answers a
// body without the file with the same schema refusal.
export function fileBodiesAsMultipart(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(fileBodiesAsMultipart);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = fileBodiesAsMultipart(value);
  }
  const content = (
    out.requestBody as { content?: Record<string, unknown> } | undefined
  )?.content;
  const multipart = content?.["multipart/form-data"];
  if (multipart && carriesFile(multipart)) {
    out.requestBody = {
      ...(out.requestBody as Record<string, unknown>),
      content: { "multipart/form-data": withoutFileDefaults(multipart) },
    };
  }
  return out;
}

const ERROR_RESPONSE_NAMES: Record<string, string> = {
  "400": "BadRequest",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "NotFound",
  "409": "Conflict",
  "410": "Gone",
  "413": "PayloadTooLarge",
  "415": "UnsupportedMediaType",
  "422": "Unprocessable",
  "429": "TooManyRequests",
  "500": "InternalError",
  "502": "BadGateway",
  "503": "ServiceUnavailable",
  "504": "GatewayTimeout",
};
const TENANT_PARAMETER = "TenantId";

// JSON with the keys of every object sorted: two nodes with the same content compare equal.
function canonical(node: unknown): string {
  if (Array.isArray(node)) return `[${node.map(canonical).join(",")}]`;
  if (node === null || typeof node !== "object") return JSON.stringify(node);
  return `{${Object.keys(node)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonical((node as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}

type SharedDocument = SpecDocument & {
  components?: Record<string, Record<string, unknown> | undefined>;
};

// Every error response that two or more operations publish identically goes once into
// components.responses, and the `x-tenant-id` header into components.parameters, each operation
// pointing at it by $ref. Only the document is shaped: what each route declares is unchanged. The
// names are deterministic for a tree: per status, the variant most operations share takes the plain
// name (Unauthorized), the others a number after it, ties broken by their canonical JSON.
export function sharedComponents<T>(spec: T): T {
  const doc = structuredClone(spec) as SharedDocument;
  const variants = new Map<
    string,
    { status: string; body: unknown; count: number }
  >();
  const operations: SpecOperation[] = [];
  for (const item of Object.values(doc.paths ?? {})) {
    for (const [method, raw] of Object.entries(item)) {
      if (
        !OPENAPI_OPERATION_METHODS.has(method) ||
        !raw ||
        typeof raw !== "object"
      )
        continue;
      const op = raw as SpecOperation & { responses?: Record<string, unknown> };
      operations.push(op);
      for (const [status, body] of Object.entries(op.responses ?? {})) {
        if (!/^[45]\d\d$/.test(status) || !body || typeof body !== "object")
          continue;
        const key = `${status} ${canonical(body)}`;
        const seen = variants.get(key);
        if (seen) seen.count++;
        else variants.set(key, { status, body, count: 1 });
      }
    }
  }
  const refs = new Map<string, string>();
  const responses: Record<string, unknown> = {};
  const byStatus = new Map<
    string,
    [string, { body: unknown; count: number }][]
  >();
  for (const [key, variant] of variants) {
    if (variant.count < 2) continue;
    const list = byStatus.get(variant.status) ?? [];
    list.push([key, variant]);
    byStatus.set(variant.status, list);
  }
  for (const [status, list] of byStatus) {
    list.sort(
      ([a, x], [b, y]) => y.count - x.count || (a < b ? -1 : a > b ? 1 : 0),
    );
    const base = ERROR_RESPONSE_NAMES[status] ?? `Status${status}`;
    list.forEach(([key, variant], index) => {
      const name = index === 0 ? base : `${base}${index + 1}`;
      responses[name] = variant.body;
      refs.set(key, `#/components/responses/${name}`);
    });
  }
  let tenant: SpecParameter | undefined;
  for (const op of operations) {
    const own = (op as { responses?: Record<string, unknown> }).responses ?? {};
    for (const [status, body] of Object.entries(own)) {
      const ref = refs.get(`${status} ${canonical(body)}`);
      if (ref) own[status] = { $ref: ref };
    }
    op.parameters = op.parameters?.map((parameter) => {
      if (parameter?.name !== "x-tenant-id" || parameter?.in !== "header")
        return parameter;
      if (tenant && canonical(tenant) !== canonical(parameter))
        return parameter;
      tenant = parameter;
      return {
        $ref: `#/components/parameters/${TENANT_PARAMETER}`,
      } as SpecParameter;
    });
  }
  if (refs.size > 0 || tenant) doc.components ??= {};
  if (refs.size > 0 && doc.components)
    doc.components.responses = Object.fromEntries(
      Object.keys(responses)
        .sort()
        .map((name) => [name, responses[name]]),
    );
  if (tenant && doc.components)
    doc.components.parameters = { [TENANT_PARAMETER]: tenant };
  return doc as T;
}

// A copy of the document with every $ref into components.responses and components.parameters
// replaced by what it points at: for a reader of one operation (the description check) that wants
// its responses and parameters in place.
export function inlinedComponents<T>(spec: T): T {
  const doc = structuredClone(spec) as SharedDocument;
  const resolve = (node: unknown): unknown => {
    const ref = (node as { $ref?: unknown } | null)?.$ref;
    if (typeof ref !== "string") return node;
    const match = /^#\/components\/(responses|parameters)\/(.+)$/.exec(ref);
    if (!match) return node;
    return structuredClone(
      doc.components?.[match[1] as string]?.[match[2] as string] ?? node,
    );
  };
  for (const item of Object.values(doc.paths ?? {})) {
    for (const raw of Object.values(item)) {
      if (!raw || typeof raw !== "object") continue;
      const op = raw as {
        responses?: Record<string, unknown>;
        parameters?: unknown[];
      };
      if (op.responses)
        for (const [status, body] of Object.entries(op.responses))
          op.responses[status] = resolve(body);
      if (Array.isArray(op.parameters))
        op.parameters = op.parameters.map(resolve);
    }
  }
  return doc as T;
}

// The document the spec route serves: the success responses merged, the routes' own headers and the
// tenant header declared, a
// file body as multipart only, and the shared errors and tenant header as components.
// The development server (Scalar) and `bun openapi:generate` read the same thing, the prefill apart.
export function servedDocument<T>(
  spec: T,
  { prefill, success }: { prefill: boolean; success: SuccessDocument },
): T {
  return sharedComponents(
    fileBodiesAsMultipart(
      declareTenantHeader(
        declareHeaderParameters(withSuccessResponses(spec, success)),
        { prefill },
      ),
    ),
  ) as T;
}

// What the dev-only spec hook returns for a response on the spec path: the transformed document when
// the response is the generated OpenAPI document, and undefined (the response passes through
// untouched) for anything else that ends there, such as the rate limiter's 429 Response, which
// carries Retry-After and cannot be cloned.
export function servedSpecResponse(
  response: unknown,
  request: Request,
): unknown {
  if (
    response === null ||
    typeof response !== "object" ||
    response instanceof Response ||
    !("openapi" in response)
  )
    return undefined;
  return servedDocument(response, {
    prefill: !request.headers.has(OPENAPI_PUBLISH_HEADER),
    success: readSuccessDocument(),
  });
}
