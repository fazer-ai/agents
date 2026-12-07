// Every operation in the published spec says what it answers on success: a 2xx with the body schema,
// or a 204 with none, or the redirect of an operation whose success is one (the OAuth authorization
// endpoint answers a 302 with the destination in `Location`). `bun openapi:check` and `bun openapi:generate` fail on an operation that
// declares no 2xx (scripts/build-openapi.ts), since a reference without the success body leaves a
// client guessing the shape it is about to parse.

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

// A status key counts as a success when it is a 2xx or 3xx code, or one of those ranges. The
// `default` response does not, since it stands for the errors.
function isSuccess(status: string): boolean {
  return /^[23](?:\d\d|XX)$/.test(status);
}

export function operationsWithoutSuccess(spec: Spec): OperationRef[] {
  const out: OperationRef[] = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method] as
        | { responses?: Record<string, unknown> }
        | undefined;
      if (!op) continue;
      if (Object.keys(op.responses ?? {}).some(isSuccess)) continue;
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
    `Error: ${missing.length} operation(s) published without a 2xx response (the success status with its body schema, 204 without a body, or the redirect of an operation that only redirects):`,
    ...missing.map(({ method, path }) => `  ${method} ${path}`),
  ].join("\n");
}
