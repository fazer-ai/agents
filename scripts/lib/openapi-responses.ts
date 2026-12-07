// Every operation in the published spec says what it answers on success: a 2xx with the body schema,
// or a 204 with none. `bun openapi:check` and `bun openapi:generate` fail on an operation that
// declares no 2xx (scripts/build-openapi.ts), since a reference without the success body leaves a
// client guessing the shape it is about to parse. The one exception is named below.

const METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;

type Spec = {
  paths?: Record<string, Record<string, unknown>>;
};

export type OperationRef = { method: string; path: string };

// The operations whose success is a redirect, each with the status it declares. The OAuth
// authorization endpoint answers only a 302, with the destination in `Location`, so a 200 there
// would be a lie. Any other operation needs a 2xx, and a 3xx elsewhere does not count.
export const REDIRECT_ONLY: Readonly<Record<string, string>> = {
  "GET /v1/mcp/oauth/authorize": "302",
};

// A 2xx code or the 2XX range. The `default` response does not count, since it stands for the errors.
function isSuccess(status: string): boolean {
  return /^2(?:\d\d|XX)$/.test(status);
}

export function operationsWithoutSuccess(spec: Spec): OperationRef[] {
  const out: OperationRef[] = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method] as
        | { responses?: Record<string, unknown> }
        | undefined;
      if (!op) continue;
      const statuses = Object.keys(op.responses ?? {});
      const redirect = REDIRECT_ONLY[`${method.toUpperCase()} ${path}`];
      if (redirect ? statuses.includes(redirect) : statuses.some(isSuccess))
        continue;
      out.push({ method: method.toUpperCase(), path });
    }
  }
  return out;
}

// The report `bun openapi:check` prints for the operations without a success, one per line, or null
// when every operation has one.
export function missingSuccessReport(spec: Spec): string | null {
  const missing = operationsWithoutSuccess(spec);
  if (missing.length === 0) return null;
  return [
    `Error: ${missing.length} operation(s) published without a 2xx response (the success status with its body schema, or 204 without a body. The OAuth authorization endpoint, which only redirects, declares its 302 instead):`,
    ...missing.map(({ method, path }) => `  ${method} ${path}`),
  ].join("\n");
}
