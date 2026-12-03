// The rows whose handler is still executing in this process, whatever their status says. A run
// ended by its deadline goes back to PENDING while its handler may still be awaiting something, so
// every claim in this process leaves these rows out (claimWhere), and a row leaves this set only when
// its handler returns. Process-local, under the same single-replica discipline as the lanes.

const running = new Set<bigint>();
const settleWaiters = new Map<bigint, Array<() => void>>();

export function markRunning(id: bigint): void {
  running.add(id);
}

export function markSettled(id: bigint): void {
  running.delete(id);
  const waiters = settleWaiters.get(id) ?? [];
  settleWaiters.delete(id);
  for (const w of waiters) w();
}

// Resolves once the row's handler in this process has returned, at once when none is running: what a
// run past its deadline records on its way out is then on the row.
export function whenSettled(id: bigint): Promise<void> {
  if (!running.has(id)) return Promise.resolve();
  return new Promise((resolve) => {
    settleWaiters.set(id, [...(settleWaiters.get(id) ?? []), resolve]);
  });
}

export function runningJobIds(): bigint[] {
  return [...running];
}
