import config from "@/config";
import { Semaphore } from "@/lib/semaphore";
import { isDraining } from "@/lib/shutdown";
import { runWithWorkLabel } from "@/lib/work-label";

// How many calls of a fixed action's tool run at once in this process (docs/proactive-messages.md,
// "When the tool fails"): as many as there are delivery slots in a lane, the limit these calls had
// while each held one. On globalThis so `bun --hot` keeps one count.
const KEY = Symbol.for("fazerai.proactive.action-calls");

function calls(): Semaphore {
  const g = globalThis as unknown as Record<symbol, Semaphore | undefined>;
  g[KEY] ??= new Semaphore(config.chatwoot.deliveryConcurrency);
  return g[KEY];
}

// Tests only: every permit free, optionally with another limit.
export function resetActionCallsForTest(limit?: number): void {
  const g = globalThis as unknown as Record<symbol, Semaphore | undefined>;
  g[KEY] = new Semaphore(limit ?? config.chatwoot.deliveryConcurrency);
}

// A tap whose first call was still waiting its turn when the process began to stop. Nothing ran and
// nothing was recorded for it, so whoever handed it here owes it to a later process.
export class TapNotStarted extends Error {
  constructor() {
    super("proactive message: the process stopped before a tap's tool ran");
    this.name = "TapNotStarted";
  }
}

const DRAIN_POLL_MS = 250;

// A permit for one call, or null when the process begins to stop while this one waits.
export async function takeActionCall(
  stopping: () => boolean = isDraining,
): Promise<(() => void) | null> {
  const free = calls().tryAcquire();
  if (free) return free;
  const stop = new AbortController();
  const poll = runWithWorkLabel("proactive action turn", () =>
    setInterval(() => {
      if (stopping()) stop.abort();
    }, DRAIN_POLL_MS),
  );
  try {
    return await calls().take(stop.signal);
  } catch (err) {
    if (stop.signal.aborted) return null;
    throw err;
  } finally {
    clearInterval(poll);
  }
}

// A permit only if one is free right now.
export function tryActionCall(): (() => void) | null {
  return calls().tryAcquire();
}
