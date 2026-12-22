import { intRange } from "@/lib/number-range";

// The retry limits of a subscription (docs/api-and-fleet.md, "Retries"), read by the schema, the REST
// and MCP descriptions and the console's fields.
export const WEBHOOK_ATTEMPTS_DEFAULT = 8;
export const WEBHOOK_ATTEMPTS_RANGE = intRange(1, 20);
export const WEBHOOK_RETRY_WINDOW_MINUTES_DEFAULT = 60;
export const WEBHOOK_RETRY_WINDOW_MINUTES_RANGE = intRange(1, 1440);

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 3_600_000;

// The longest wait before the attempt after `attempt` (1-based): it doubles, up to an hour.
export function backoffCeilingMs(
  attempt: number,
  baseMs = BACKOFF_BASE_MS,
  capMs = BACKOFF_CAP_MS,
): number {
  return Math.min(capMs, baseMs * 2 ** Math.min(attempt, 20));
}

// The longest `attempts` can take to be used up on waits alone, for a receiver that asks for none.
export function retryReachMs(attempts: number): number {
  let total = 0;
  for (let i = 1; i < attempts; i++) total += backoffCeilingMs(i);
  return total;
}
