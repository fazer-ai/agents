/// <reference lib="dom" />

import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { pageErrors } from "@/client/lib/errorReporting";
import { BRANDING_CACHE_KEY } from "@/lib/branding";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";
import { errorCollector } from "@/tests/utils/error-collector";

// How the session tells the page's error reporting where errors go and whose they are
// (docs/error-reporting.md), through the real provider, API client and sending file.

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { BrandingProvider } = await import("@/client/contexts/BrandingContext");
const { mountScreen } = await import("@/client/lib/mountScreen");

let collector: ReturnType<typeof errorCollector>;
// What a browser does with it. Bun's own ends the process.
const reportError = globalThis.reportError;
beforeEach(() => {
  // What the files before this one left in the page's own reporting, the account of their session included.
  pageErrors.stop();
  globalThis.reportError = (error) =>
    void window.dispatchEvent(new ErrorEvent("error", { error }));
  collector = errorCollector();
});
afterEach(async () => {
  globalThis.reportError = reportError;
  cleanup();
  pageErrors.stop();
  await collector.stop();
});

const ana = { id: "7", email: "ana@example.com", role: "AGENT", tenantId: "1" };

// The answers of GET /auth/me, in turn and the last one from then on. Anything else, which is what the
// page sends to the service, goes through.
function answerMe(...answers: (() => unknown)[]) {
  const through = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/api/auth/")) return through(input, init);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    const body = url.endsWith("/me") ? await answer?.() : {};
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}
const reporting = () => ({
  dsn: collector.dsn,
  release: "agents@1.2.3",
  environment: "test",
});

let auth: ReturnType<typeof useAuth>;
let whenShown = () => {};
function Who() {
  auth = useAuth();
  whenShown();
  return <div>who:{auth.user?.id ?? "nobody"}</div>;
}
const show = () =>
  render(
    <ThemeProvider>
      <AuthProvider>
        <Who />
      </AuthProvider>
    </ThemeProvider>,
  );
const uncaught = (name: string) =>
  window.dispatchEvent(
    new ErrorEvent("error", {
      error: Object.assign(new Error("x"), { name, stack: "" }),
    }),
  );
const sent = () =>
  collector.received
    .map(({ event }) => [event.exception.values[0]?.type, event.user?.id])
    .sort();

test("an error from before the answer, one of the session and one after the sign-out go each with its account", async () => {
  answerMe(
    () => ({ user: ana, errorReporting: reporting() }),
    () => ({ user: null, errorReporting: reporting() }),
  );
  pageErrors.watch();
  uncaught("BeforeError");
  show();
  await waitFor(() => expect(screen.getByText("who:7")).toBeTruthy());
  uncaught("DuringError");
  await act(async () => {
    await auth.logout();
  });
  uncaught("AfterError");
  await waitFor(() => expect(collector.received).toHaveLength(3));
  expect(sent()).toEqual([
    ["AfterError", undefined],
    ["BeforeError", "7"],
    ["DuringError", "7"],
  ]);
});

test("a first screen that breaks already has the account", async () => {
  answerMe(() => ({ user: ana, errorReporting: reporting() }));
  pageErrors.watch();
  // NOTE: dispatched from inside the render, where React tells the window of an error, since a throw
  // here would reach the test through `act` instead.
  whenShown = () => uncaught("FirstScreenError");
  try {
    show();
    await waitFor(() => expect(collector.received).toHaveLength(1));
  } finally {
    whenShown = () => {};
  }
  expect(sent()).toEqual([["FirstScreenError", "7"]]);
});

test("an answer that arrives after the session changed still says where errors go", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  answerMe(async () => {
    await held;
    return { user: ana, errorReporting: reporting() };
  });
  pageErrors.watch();
  show();
  await act(async () => {
    window.dispatchEvent(new Event("auth:unauthorized"));
  });
  uncaught("AnonymousError");
  release();
  await waitFor(() => expect(collector.received).toHaveLength(1));
  expect(sent()).toEqual([["AnonymousError", undefined]]);
});

// The cache of the branding as an older or a broken write may have left it, which the provider cannot read.
const BROKEN_BRANDING = JSON.stringify({ colorMode: "SIMPLE", version: 1 });

async function openBroken(screen: ReactNode) {
  localStorage.setItem(BRANDING_CACHE_KEY, BROKEN_BRANDING);
  const container = document.createElement("div");
  pageErrors.watch();
  const root = mountScreen(container, screen);
  return { container, root };
}

test("a provider that breaks the first render is one event, with the account", async () => {
  let asked = 0;
  answerMe(() => {
    asked += 1;
    return { user: ana, errorReporting: reporting() };
  });
  const { container, root } = await openBroken(
    <ThemeProvider>
      <BrandingProvider>
        <AuthProvider>
          <Who />
        </AuthProvider>
      </BrandingProvider>
    </ThemeProvider>,
  );
  try {
    await waitFor(() => expect(collector.received).toHaveLength(1));
    expect(sent()).toEqual([["TypeError", "7"]]);
    expect(container.innerHTML).toBe("");
    expect(asked).toBe(1);
  } finally {
    root.unmount();
    localStorage.removeItem(BRANDING_CACHE_KEY);
  }
});

test("the page's own read says when nobody is looking, and a refusal of it is nothing", async () => {
  const reads: [string, string | null][] = [];
  const through = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/me")) return through(input, init);
    reads.push([
      String(input),
      new Headers(init?.headers).get(PAGE_HIDDEN_HEADER),
    ]);
    return new Response(
      JSON.stringify({ user: null, errorReporting: reporting() }),
      { status: 503 },
    );
  }) as typeof fetch;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: true,
  });
  function Breaks(): ReactNode {
    throw new RangeError("broke");
  }
  pageErrors.watch();
  const root = mountScreen(document.createElement("div"), <Breaks />);
  try {
    await waitFor(() => expect(reads).toEqual([["/api/auth/me", "1"]]));
    // NOTE: a moment for the event that must not come.
    await Bun.sleep(20);
    expect(collector.received).toEqual([]);
    expect(reads).toHaveLength(1);
  } finally {
    Reflect.deleteProperty(document, "hidden");
    root.unmount();
  }
});

test("a screen lost while the provider reads the session asks nothing more", async () => {
  let asked = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  answerMe(async () => {
    asked += 1;
    await held;
    return { user: ana, errorReporting: reporting() };
  });
  let breakNow = () => {};
  function Breaks() {
    const [broken, setBroken] = useState(false);
    breakNow = () => setBroken(true);
    if (broken) throw new RangeError("broke later");
    return null;
  }
  pageErrors.watch();
  const container = document.createElement("div");
  const root = mountScreen(
    container,
    <ThemeProvider>
      <AuthProvider>
        <Who />
      </AuthProvider>
      <Breaks />
    </ThemeProvider>,
  );
  try {
    await waitFor(() => expect(asked).toBe(1));
    breakNow();
    await waitFor(() => expect(container.innerHTML).toBe(""));
    release();
    await waitFor(() => expect(collector.received).toHaveLength(1));
    expect(sent()).toEqual([["RangeError", "7"]]);
    expect(asked).toBe(1);
  } finally {
    root.unmount();
  }
});
