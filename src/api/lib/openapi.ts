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
    },
    { description: errorDescription(status, description) },
  );
}

// The `response` status map for the error codes a route can return, each with the standard error
// body. The `const` type parameter keeps LITERAL numeric keys: a `Record<number, …>` would tell the
// Eden treaty client that every status, 200 included, is the error body. A status can come as
// `[status, description]` when the route's reason for it is worth saying, because what a route
// refuses and why belongs to the response, not to the route's description.
type ErrorStatus = number | readonly [number, string];
type StatusOf<E> = E extends readonly [infer N extends number, string] ? N : E;

export function errors<const S extends readonly ErrorStatus[]>(
  ...statuses: S
): { [K in StatusOf<S[number]> & number]: typeof ErrorResponse } {
  const out = {} as {
    [K in StatusOf<S[number]> & number]: typeof ErrorResponse;
  };
  for (const entry of statuses) {
    const [code, description] =
      typeof entry === "number" ? [entry, undefined] : entry;
    (out as Record<number, typeof ErrorResponse>)[code] = errorSchema(
      code,
      description,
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
