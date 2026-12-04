import { AsyncLocalStorage } from "node:async_hooks";

// Whether the work running now has read a sensitive tool's call or result (TurnValueLog,
// src/graph/tools/sensitive.ts). The process log asks it when it writes an `err`: a provider can
// reject a prompt by quoting it, so inside such work the error keeps no text. Asked when the line is
// written, since a turn decides as it goes. Design: docs/logs.md, "Sensitive tools win over the
// switch".
const scope = new AsyncLocalStorage<() => boolean>();

// A scope opened inside another keeps the outer answer too: a screening inside a sensitive turn is
// sensitive whatever its own context says.
export function withSensitiveScope<T>(
  sensitive: () => boolean,
  fn: () => T,
): T {
  const outer = scope.getStore();
  return scope.run(outer ? () => outer() || sensitive() : sensitive, fn);
}

// A scope for work whose answer exists only partway through it (a turn builds its TurnValueLog after
// loading its config): `fn` hands the reader over once it has one, and until then the scope answers no.
export function withLateSensitiveScope<T>(
  fn: (bind: (sensitive: () => boolean) => void) => T,
): T {
  let read: () => boolean = () => false;
  return withSensitiveScope(
    () => read(),
    () =>
      fn((sensitive) => {
        read = sensitive;
      }),
  );
}

// A read that throws is answered as sensitive: the line is the one place the text would leak.
export function inSensitiveScope(): boolean {
  const read = scope.getStore();
  if (!read) return false;
  try {
    return read();
  } catch {
    return true;
  }
}

// The errors already written without text, and every error in their `cause` chains: the same object
// logged again after the scope ended (a job runner catching what the turn threw) is still what the
// provider wrote.
const withheld = new WeakSet<object>();

const MAX_CAUSE_DEPTH = 5;

function causeChain(err: unknown): object[] {
  const chain: object[] = [];
  let e: unknown = err;
  for (
    let depth = 0;
    typeof e === "object" && e !== null && depth < MAX_CAUSE_DEPTH;
    depth++
  ) {
    chain.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return chain;
}

// Whether this error has to be written without its text, remembering the answer for its chain.
export function withholdErrorText(err: unknown): boolean {
  const chain = causeChain(err);
  if (!inSensitiveScope() && !chain.some((e) => withheld.has(e))) return false;
  for (const e of chain) withheld.add(e);
  return true;
}
