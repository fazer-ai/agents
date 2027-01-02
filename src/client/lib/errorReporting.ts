import {
  type ErrorPlace,
  framesOf,
  framesOfPlace,
} from "@/client/lib/errorFrames";
import type { PageSender } from "@/client/lib/errorReportingSender";
import { type EventException, exceptionsOf } from "@/lib/error-shape";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";

// The errors of the page that nothing caught (docs/error-reporting.md, "The console's pages"). The server
// says in GET /api/auth/me where they go. Until that answer, and until the file that sends them arrives,
// they wait here, already reduced to what may leave.

export interface ErrorReportingConfig {
  dsn: string;
  release: string;
  environment: string;
}

export interface PageFailure {
  exceptions: EventException[];
  // The class and the calls of each error, which is what makes two errors the same.
  calls: string[];
  // In seconds, when it happened.
  timestamp: number;
  // Who was signed in when it happened. Undefined while nobody knows, null for nobody.
  account: string | null | undefined;
}

type SenderFile = {
  createPageSender: (config: ErrorReportingConfig) => PageSender;
};

// Defined by build.ts as the address of the separate file. A bare name and not `process.env.*`, which
// throws under `bun dev`. There and in the tests it is undeclared and the module comes from source. In
// the build the condition is a constant, so that branch leaves the bundle.
declare const ERROR_REPORTING_URL: string | undefined;

// Not through `importWithReload`, as every other dynamic import of the console: without this file the page
// works the same, so a missing one is no reason to reload it. Some browsers keep the failure of a module's
// address for as long as the page is open, so each new try asks for another address.
const loadSender = (attempt: number): Promise<SenderFile> =>
  typeof ERROR_REPORTING_URL === "string"
    ? // biome-ignore lint/plugin: see above.
      import(addressOf(ERROR_REPORTING_URL, attempt))
    : // biome-ignore lint/plugin: see above.
      import("@/client/lib/errorReportingSender");

const addressOf = (path: string, attempt: number) =>
  new URL(attempt ? `${path}?retry=${attempt}` : path, location.href).href;

interface SessionAnswer {
  user: { id: string } | null;
  errorReporting: ErrorReportingConfig | null;
}

// Not through the API client, whose reaction to a refused or newer answer is for a page that works.
async function readSession(): Promise<SessionAnswer> {
  const response = await fetch("/api/auth/me", {
    headers: document.hidden ? { [PAGE_HIDDEN_HEADER]: "1" } : {},
  });
  if (!response.ok) throw new Error("the session was not read");
  return response.json();
}

// A page that fails in a loop: the same error goes once a minute, and the page at most 20 in all. No more
// than that wait, each once.
const MINUTE_MS = 60_000;
const PAGE_MAX = 20;
const RETRY_MS = [5_000, 30_000, 120_000];

export function createPageErrors({
  load = loadSender,
  ask = readSession,
  now = () => performance.now(),
  retryMs = RETRY_MS,
}: {
  load?: (attempt: number) => Promise<SenderFile>;
  ask?: () => Promise<SessionAnswer>;
  now?: () => number;
  retryMs?: number[];
} = {}) {
  let config: ErrorReportingConfig | null = null;
  let send: PageSender | null = null;
  let loading = false;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let account: string | null | undefined;
  let waiting: PageFailure[] = [];
  let lately: { at: number; key: string }[] = [];
  // How many reads of the session are on their way, and whether the screen is gone, and with it whoever
  // reads the session.
  let reads = 0;
  let screenGone = false;

  const keyOf = ({ calls }: PageFailure) => calls.join("\n");

  function sendWithinLimit(failure: PageFailure) {
    const at = now();
    lately = lately.filter((one) => at - one.at < MINUTE_MS);
    const key = keyOf(failure);
    if (lately.length >= PAGE_MAX || lately.some((one) => one.key === key))
      return;
    lately.push({ at, key });
    send?.(failure);
  }

  function capture(error: unknown, place?: ErrorPlace) {
    try {
      const exceptions = exceptionsOf(error, { handled: false, framesOf });
      const [thrown] = exceptions;
      const where = framesOfPlace(place);
      if (thrown && !(error instanceof Error) && where.length)
        thrown.stacktrace = { frames: where };
      const failure: PageFailure = {
        exceptions,
        calls: exceptions.map(({ type, stacktrace }) =>
          [
            type,
            ...(stacktrace?.frames ?? []).map(({ filename, lineno, colno }) =>
              [filename, lineno, colno].filter(Boolean).join(":"),
            ),
          ].join(" "),
        ),
        timestamp: Date.now() / 1000,
        account,
      };
      if (send) sendWithinLimit(failure);
      else if (
        waiting.length < PAGE_MAX &&
        !waiting.some((one) => keyOf(one) === keyOf(failure))
      )
        waiting.push(failure);
      askWhenAlone();
    } catch {
      // NOTE: an error can be built so that reading it throws. The browser has already shown it.
    }
  }

  // With no error it is a notice of the browser or a script of another origin, which says nothing.
  const onError = ({ error, filename, lineno, colno }: ErrorEvent) => {
    if (error != null) capture(error, { filename, lineno, colno });
  };
  const onRejection = ({ reason }: PromiseRejectionEvent) => capture(reason);

  // A screen that breaks before the session is read takes with it the only one who would read it. Once,
  // and a failure ends it: the person reloads a blank page, and that one asks again.
  function askWhenAlone() {
    if (!screenGone || config || reads > 0 || waiting.length === 0) return;
    screenGone = false;
    ask().then(
      ({ user, errorReporting }) => {
        setAccount(user?.id ?? null, true);
        start(errorReporting);
      },
      () => {},
    );
  }

  function watch() {
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
  }

  function stop() {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    clearTimeout(retry);
    config = null;
    screenGone = false;
    account = undefined;
    send = null;
    waiting = [];
    lately = [];
  }

  async function loadAndSend() {
    clearTimeout(retry);
    loading = true;
    try {
      const { createPageSender } = await load(attempts++);
      if (config) send = createPageSender(config);
    } catch {
      // NOTE: offline, or a tab older than the files the server has. The page works as without reporting.
      if (config)
        retry = setTimeout(
          () => void loadAndSend(),
          retryMs[Math.min(attempts, retryMs.length) - 1],
        );
    } finally {
      loading = false;
    }
    if (!send) return;
    const left = waiting;
    waiting = [];
    left.forEach(sendWithinLimit);
  }

  // What the server said of reporting. It says it again each time the session is read, and the first
  // answer holds, since the release of a later one may not be of the code this page runs.
  function start(answer: ErrorReportingConfig | null) {
    if (!answer) {
      const who = account;
      stop();
      account = who;
      return;
    }
    if (!config) {
      config = answer;
      watch();
    }
    if (!send && !loading) void loadAndSend();
  }

  // `answered` is the server saying whose session this page opened with, which is also whose the errors
  // from before are. After a sign-in nobody can tell, and those go with no account.
  function setAccount(id: string | null, answered = false) {
    if (account === undefined && answered)
      for (const failure of waiting) failure.account = id;
    account = id;
  }

  return {
    watch,
    stop,
    start,
    setAccount,
    // Around each read of the session: the answer on its way is waited for, and none is asked beside it.
    async reading<T>(read: () => Promise<T>): Promise<T> {
      reads += 1;
      try {
        return await read();
      } finally {
        reads -= 1;
        askWhenAlone();
      }
    },
    // React took the whole screen down for an error nothing caught.
    lostScreen() {
      screenGone = true;
      askWhenAlone();
    },
  };
}

export const pageErrors = createPageErrors();
