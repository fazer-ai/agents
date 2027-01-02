import type { ErrorEvent } from "@/api/lib/error-event";
import logger from "@/api/lib/logger";
import type { ErrorDestination } from "@/lib/sentry-dsn";

// Takes an event to the error service, in the envelope of the Sentry protocol. Nobody waits for it:
// a service that is slow, down or refusing costs the events and never an answer. An event that does
// not get through is not tried again, since the log has the same failure.

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_IN_FLIGHT = 30;
const DEFAULT_PAUSE_S = 60;
const WARN_EVERY_MS = 60_000;

export interface ErrorSender {
  send(event: ErrorEvent): void;
  // Resolves when nothing is on its way, or after `ms`.
  flush(ms: number): Promise<void>;
}

// How long the service asks to be left alone, in seconds. The header lists limits as
// `<seconds>:<categories>:<scope>`, and no category means all of them.
function pauseAsked(response: Response): number {
  const limits = response.headers.get("x-sentry-rate-limits");
  if (limits) {
    const asked = limits.split(",").map((limit) => {
      const [seconds, categories = ""] = limit.trim().split(":");
      const ours = !categories || categories.split(";").includes("error");
      return ours ? Number(seconds) || DEFAULT_PAUSE_S : 0;
    });
    return Math.max(0, ...asked);
  }
  if (response.status !== 429) return 0;
  return Number(response.headers.get("retry-after")) || DEFAULT_PAUSE_S;
}

export function createErrorSender(
  { url, publicKey }: ErrorDestination,
  client: string,
): ErrorSender {
  const inFlight = new Set<Promise<void>>();
  let pausedUntil = 0;
  let warnedAt = Number.NEGATIVE_INFINITY;

  const lost = (why: string) => {
    if (Date.now() - warnedAt < WARN_EVERY_MS) return;
    warnedAt = Date.now();
    logger.warn(
      "error reporting: an event did not reach the error service (%s)",
      why,
    );
  };

  const post = async (event: ErrorEvent) => {
    const payload = JSON.stringify(event);
    const envelope = [
      JSON.stringify({
        event_id: event.event_id,
        sent_at: new Date().toISOString(),
      }),
      JSON.stringify({
        type: "event",
        length: Buffer.byteLength(payload),
        content_type: "application/json",
      }),
      payload,
    ].join("\n");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "User-Agent": client,
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=${client}, sentry_key=${publicKey}`,
        },
        body: `${envelope}\n`,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      const pause = pauseAsked(response);
      if (pause) pausedUntil = Date.now() + pause * 1000;
      if (!response.ok) lost(`HTTP ${response.status}`);
    } catch {
      lost("no answer");
    }
  };

  return {
    send(event) {
      if (Date.now() < pausedUntil) return;
      if (inFlight.size >= MAX_IN_FLIGHT) {
        lost("too many on their way");
        return;
      }
      const sending = post(event).finally(() => inFlight.delete(sending));
      inFlight.add(sending);
    },
    async flush(ms) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
      await Promise.race([Promise.all(inFlight), bound]);
      clearTimeout(timer);
    },
  };
}
