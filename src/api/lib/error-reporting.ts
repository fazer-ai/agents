import { type ErrorContext, errorEvent } from "@/api/lib/error-event";
import { createErrorSender, type ErrorSender } from "@/api/lib/error-sender";
import logger from "@/api/lib/logger";
import config from "@/config";

// Optional reporting of unexpected errors to a service that speaks the Sentry protocol
// (docs/error-reporting.md). Off without SENTRY_DSN: no listener is added and nothing is sent. A log
// line reports nothing by itself: each place that reports calls `reportError`.

const FLUSH_MS = 2_000;
// Shorter at a shutdown, which comes after the drain and has to fit with it in the 10 seconds Docker
// gives before it kills the process (docs/deploy.md, "Shutdown drains").
export const SHUTDOWN_FLUSH_MS = 1_000;

// Reached through the EventEmitter surface, like the signals in src/lib/shutdown.ts.
const lifecycle = process as NodeJS.EventEmitter;

let sender: ErrorSender | null = null;

export function startErrorReporting(): void {
  const { destination, release, environment } = config.errorReporting;
  if (!destination || sender) return;
  sender = createErrorSender(destination, release.replace("@", "/"));
  // NOTE: under `bun --hot` the process outlives an error nothing caught, and a listener would end it.
  if (!process.execArgv.includes("--hot")) {
    lifecycle.on("uncaughtException", reportCrash);
    lifecycle.on("unhandledRejection", reportCrash);
  }
  logger.info("Error reporting on (%s, %s)", release, environment);
}

export function reportError(error: unknown, context: ErrorContext = {}): void {
  if (!sender) return;
  try {
    sender.send(errorEvent(error, context, config.errorReporting));
  } catch {
    // NOTE: an error can be built so that reading it throws. What it broke is already being answered.
    logger.warn("error reporting: an error could not be read");
  }
}

// A listener takes the end of the process over from the runtime, so this prints the error and exits
// with 1, as the runtime does. A second error while the first is on its way changes nothing.
let crashing = false;
async function reportCrash(error: unknown): Promise<void> {
  if (crashing) return;
  crashing = true;
  try {
    console.error(error);
    reportError(error, { crash: true });
    await sender?.flush(FLUSH_MS);
  } finally {
    process.exit(1);
  }
}

// Waits for the events on their way, at most SHUTDOWN_FLUSH_MS, and turns reporting off.
export async function closeErrorReporting(): Promise<void> {
  const closing = sender;
  sender = null;
  lifecycle.off("uncaughtException", reportCrash);
  lifecycle.off("unhandledRejection", reportCrash);
  await closing?.flush(SHUTDOWN_FLUSH_MS);
}
