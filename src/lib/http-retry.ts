// Which failed HTTP calls are worth making again, for everything that retries one: the fixed actions
// of proactive messages and the outbound webhook deliveries.

// The statuses a later call may answer otherwise: a timeout the other side reports, too many calls,
// and its own trouble.
export function transientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

// `Retry-After` as a wait from `nowMs`: whole seconds, or an HTTP date. Null when absent or unreadable.
export function readRetryAfter(
  value: string | null,
  nowMs: number,
): number | null {
  const v = value?.trim() ?? "";
  if (v === "") return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}
