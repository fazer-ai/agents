/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as ThemeModule from "@/client/contexts/ThemeContext";
import { BRANDING_CACHE_KEY } from "@/lib/branding";
import { stubExports } from "@/tests/utils/module-stub";
import { until } from "@/tests/utils/poll";

// The fazer.ai product links (the footer's GitHub and Documentation, and every docs.fazer.ai link on a
// screen) show only after THIS load got a branding answer that does not hide them. A cached answer is
// not current: an admin may have turned the white-label switch on since it was written, and a failed
// request says nothing about the switch.

stubExports(ThemeModule, {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
});

const { BrandingProvider, useBranding, useProductLinks } = await import(
  "@/client/contexts/BrandingContext"
);

const config = (hideGithubLink: boolean) => ({
  brandName: null,
  colorMode: "SIMPLE",
  brandColor: null,
  tokensLight: null,
  tokensDark: null,
  logo: { dark: false, light: false },
  favicon: { dark: false, light: false },
  siteUrl: null,
  supportEmail: null,
  hideGithubLink,
  version: 1,
});

const realFetch = globalThis.fetch;

function serve(answer: () => Response) {
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
}

// Holds every request open, so a test answers the requests the provider itself made, in any order.
let pending: ((r: Response) => void)[] = [];
let release: ((r: Response) => void) | null = null;
function serveLater() {
  pending = [];
  release = null;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      pending.push(resolve);
      release ??= resolve;
    })) as unknown as typeof fetch;
}

// Each poll flushes React inside act, so the answer's state updates land between reads.
async function shownBecomes(value: string) {
  await until(`links=${value}`, async () => {
    await act(async () => {});
    return shown() === value;
  });
}

// Lets the answers already released finish their reads and state updates.
async function settledFlush() {
  for (let i = 0; i < 5; i++) await act(async () => {});
}

async function answerMount(r: Response) {
  const respond = await until("the mount request", () => release);
  await act(async () => respond(r));
  await shownBecomes("true");
}

// The provider fetches on mount; the probe also hands the test its refresh, so the test can wait for
// one answer to be fully applied (awaiting it) instead of sleeping for a guess.
let refreshNow: () => Promise<void> = async () => {};
function Probe() {
  const branding = useBranding();
  refreshNow = branding.refresh;
  return (
    <>
      <div data-testid="links">{String(useProductLinks())}</div>
      <div data-testid="ready">{String(branding.ready)}</div>
    </>
  );
}

const shown = () => screen.getByTestId("links").textContent;

function mount() {
  render(
    <BrandingProvider>
      <Probe />
    </BrandingProvider>,
  );
}

async function settled() {
  await act(async () => {
    await refreshNow();
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

describe("product links follow the current branding", () => {
  test("a cache that shows them waits for this load's answer", async () => {
    localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(config(false)));
    serveLater();
    mount();
    expect(shown()).toBe("false");
    await answerMount(ok(config(false)));
    expect(shown()).toBe("true");
  });

  test("an answer that hides them wins over a cache that showed them", async () => {
    localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(config(false)));
    serve(() => ok(config(true)));
    mount();
    await settled();
    expect(shown()).toBe("false");
  });

  test("a failed request keeps them hidden, even with a cache that showed them", async () => {
    localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(config(false)));
    serve(() => new Response("boom", { status: 500 }));
    mount();
    await settled();
    expect(shown()).toBe("false");
  });

  test("a cold load shows them once the answer allows it", async () => {
    serveLater();
    mount();
    expect(shown()).toBe("false");
    await answerMount(ok(config(false)));
    expect(shown()).toBe("true");
  });

  test("an older answer arriving last does not undo a newer one", async () => {
    serveLater();
    mount();
    await until("the mount request", () => pending.length === 1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await until("the retry", () => pending.length === 2);
    const [older, newer] = pending;
    await act(async () => newer?.(ok(config(true))));
    await act(async () => older?.(ok(config(false))));
    await settledFlush();
    expect(shown()).toBe("false");
    expect(
      JSON.parse(localStorage.getItem(BRANDING_CACHE_KEY) ?? "{}")
        .hideGithubLink,
    ).toBe(true);
  });

  test("on a cold load, a superseded answer does not release the logo gate", async () => {
    serveLater();
    mount();
    await until("the mount request", () => pending.length === 1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await until("the retry", () => pending.length === 2);
    const [older, newer] = pending;
    await act(async () => older?.(ok(config(false))));
    await settledFlush();
    expect(screen.getByTestId("ready").textContent).toBe("false");
    await act(async () => newer?.(ok(config(false))));
    await settledFlush();
    expect(screen.getByTestId("ready").textContent).toBe("true");
  });

  test("after a failed request, the tab coming back asks again", async () => {
    serve(() => new Response("boom", { status: 503 }));
    mount();
    await settled();
    expect(shown()).toBe("false");
    serve(() => ok(config(false)));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await shownBecomes("true");
    expect(shown()).toBe("true");
  });
});

// The server writes the operator's name into the document (src/api/lib/branded-document.ts), so with
// nothing cached the title on screen is already the right one.
describe("the title of a document the server branded", () => {
  test("stands until a branding answer arrives, and follows it from then on", async () => {
    serveLater();
    document.title = "Aurora";
    mount();
    await settledFlush();
    expect(document.title).toBe("Aurora");
    await answerMount(Response.json({ ...config(false), brandName: "Boreal" }));
    expect(document.title).toBe("Boreal");
  });
});
