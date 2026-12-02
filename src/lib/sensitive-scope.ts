import { AsyncLocalStorage } from "node:async_hooks";

// Whether the work running now has handled a sensitive tool's call or result (sensitive.ts,
// TurnValueLog). The process log reads it: an error a provider wrote can quote the prompt it was
// sent, so inside such a scope a logged `err` keeps its class and status and loses its text. Asked
// when the line is written, since the turn decides as it goes. Design: docs/logs.md, "Sensitive tools
// win over the switch".
const scope = new AsyncLocalStorage<() => boolean>();

// A scope opened inside another keeps the outer one's answer too: a guardrail inside a turn is
// sensitive when either of them says so.
export function withSensitiveScope<T>(
  sensitive: () => boolean,
  fn: () => T,
): T {
  const outer = scope.getStore();
  return scope.run(outer ? () => sensitive() || outer() : sensitive, fn);
}

// A read that throws is answered as sensitive: the line is the one place it would leak.
export function inSensitiveScope(): boolean {
  const read = scope.getStore();
  if (!read) return false;
  try {
    return read();
  } catch {
    return true;
  }
}

// What the process log keeps of an error logged inside a sensitive scope: its class and the
// provider's status, never its message, its cause or its body.
export function errorWithoutText(err: unknown): Record<string, unknown> {
  const status =
    err && typeof err === "object"
      ? (err as { status?: unknown }).status
      : undefined;
  return {
    type: err instanceof Error ? err.name : typeof err,
    ...(typeof status === "number" ? { status } : {}),
    message: "(sensitive tool in this turn, text not logged)",
  };
}
