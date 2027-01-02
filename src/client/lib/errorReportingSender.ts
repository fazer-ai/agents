import type {
  ErrorReportingConfig,
  PageFailure,
} from "@/client/lib/errorReporting";
import { parseSentryDsn } from "@/lib/sentry-dsn";
import { envelopeOf, pauseAsked } from "@/lib/sentry-envelope";

// Takes the page's errors to the error service (docs/error-reporting.md). build.ts makes this a file of
// its own, which the page asks for only when reporting is on.

const CLIENT = "agents-page";
// The browser refuses a `keepalive` request when the bodies of those on their way pass 64 KiB.
const KEEPALIVE_MAX_BYTES = 64 * 1024;

// `crypto.randomUUID` is missing on a page served over plain HTTP.
const eventId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function pageEvent(
  { exceptions, calls, timestamp, account }: PageFailure,
  { release, environment }: Omit<ErrorReportingConfig, "dsn">,
) {
  return {
    event_id: eventId(),
    timestamp,
    platform: "javascript",
    level: "error",
    release,
    environment,
    tags: { runtime: "page" },
    // NOTE: without the two, a service fills in the address the connection came from, which here is the
    // person's.
    user: { ...(account ? { id: account } : {}), ip_address: null },
    sdk: { name: CLIENT, version: release, settings: { infer_ip: "never" } },
    // NOTE: the calls carry no function name, and by file alone every error of the page would be one.
    fingerprint: calls,
    exception: { values: exceptions },
  };
}

export type PageSender = (failure: PageFailure) => void;

// With a DSN this page cannot read, one that sends nothing.
export function createPageSender(config: ErrorReportingConfig): PageSender {
  const destination = parseSentryDsn(config.dsn);
  let pausedUntil = 0;
  let bytesOnTheWay = 0;
  return (failure) => {
    if (!destination || Date.now() < pausedUntil) return;
    const url = new URL(destination.url);
    // NOTE: in the address and not in a header, which would make the browser ask the service first.
    url.searchParams.set("sentry_version", "7");
    url.searchParams.set("sentry_key", destination.publicKey);
    url.searchParams.set("sentry_client", CLIENT);
    const body = new TextEncoder().encode(
      envelopeOf(pageEvent(failure, config)),
    );
    bytesOnTheWay += body.length;
    void fetch(url, {
      method: "POST",
      body,
      // NOTE: a service behind this app's own origin would get the session cookie, and the address of
      // the page, which can hold an invite, would go in the referrer.
      credentials: "omit",
      referrerPolicy: "no-referrer",
      // NOTE: an error that takes the person to another page still gets there.
      keepalive: bytesOnTheWay <= KEEPALIVE_MAX_BYTES,
    })
      .then((response) => {
        const pause = pauseAsked(response);
        if (pause) pausedUntil = Date.now() + pause * 1000;
        // NOTE: the browser counts the request until its answer ends.
        return response.arrayBuffer();
      })
      .catch(() => {})
      .finally(() => {
        bytesOnTheWay -= body.length;
      });
  };
}
