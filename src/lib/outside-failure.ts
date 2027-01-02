// Which errors are the failure of something outside the app: a model provider, Chatwoot, a service an
// operator configured. An error says so by a mark put where the call was made, the only place that
// knows who was being talked to: a refused connection looks the same whether it was Chatwoot or our own
// database. The mark changes nothing in the error. Read by the error reports
// (src/api/lib/failed-request.ts).

const outside = new WeakSet<object>();

const MAX_DEPTH = 6;

function* chainOf(error: unknown): Generator<Error> {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < MAX_DEPTH; depth++) {
    yield current;
    current = current.cause;
  }
}

const DATABASE_CLASS =
  /^(?:PrismaClient\w*Error|DriverAdapterError|DatabaseError)$/;

export function isDatabaseError(error: unknown): boolean {
  for (const one of chainOf(error))
    if (DATABASE_CLASS.test(one.constructor.name)) return true;
  return false;
}

// A query that failed, or a mistake in the code. Work of ours can run inside an outbound call (renewing
// a token, a fence read from the database). `fetch` raises its network failures as a TypeError too,
// always with a `code`, which a mistake in the code does not have.
function isOurs(error: Error): boolean {
  if (DATABASE_CLASS.test(error.constructor.name)) return true;
  return (
    (error instanceof TypeError ||
      error instanceof ReferenceError ||
      error instanceof RangeError) &&
    !("code" in error)
  );
}

export function markOutsideFailure<T>(error: T): T {
  if (error instanceof Error) outside.add(error);
  return error;
}

// Marks what an outbound call threw, unless it is a fault of ours that happened inside it. `as` is the
// error that goes on in its place, when the caller throws another one.
export function markOutboundError<T>(caught: unknown, as: T): T {
  for (const error of chainOf(caught)) if (isOurs(error)) return as;
  return markOutsideFailure(as);
}

export async function fromOutside<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw markOutboundError(error, error);
  }
}

// Whether this error, or one it carries as its cause, is marked.
export function isOutsideFailure(error: unknown): boolean {
  for (const one of chainOf(error)) if (outside.has(one)) return true;
  return false;
}
