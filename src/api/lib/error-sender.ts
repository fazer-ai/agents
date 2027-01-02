import type { ErrorEvent } from "@/api/lib/error-event";
import logger from "@/api/lib/logger";
import type { ErrorDestination } from "@/lib/sentry-dsn";
import { envelopeOf, pauseAsked } from "@/lib/sentry-envelope";

// Takes an event to the error service, in the envelope of the Sentry protocol. Nobody waits for it:
// a service that is slow, down or refusing costs the events and never an answer. An event that does
// not get through is not tried again, since the log has the same failure.

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_IN_FLIGHT = 30;
const WARN_EVERY_MS = 60_000;

export interface ErrorSender {
  send(event: ErrorEvent): void;
  // Resolves when nothing is on its way, or after `ms`.
  flush(ms: number): Promise<void>;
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
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "User-Agent": client,
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=${client}, sentry_key=${publicKey}`,
        },
        body: envelopeOf(event),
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
