// Who asked for the work that failed, kept beside an error whose own calls do not say it. A Prisma
// query runs off a lazy promise, so under Bun its stack ends inside the client and never reaches the
// code that queried. The error itself is not touched: its stack is what the log prints.
const callers = new WeakMap<Error, Error>();

// Called where an awaited piece of work is caught to be thrown again. The first one wins, being the
// closest to the failure. The chain follows `await`, so a function that returns the promise of
// another without awaiting it ends it.
export function keepCallers(error: unknown): void {
  if (!(error instanceof Error) || callers.has(error)) return;
  const here = new Error();
  Error.captureStackTrace?.(here, keepCallers);
  callers.set(error, here);
}

export function callersOf(error: Error): Error | undefined {
  return callers.get(error);
}
