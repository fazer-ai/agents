/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import * as AuthModule from "@/client/contexts/AuthContext";
import * as BrandingModule from "@/client/contexts/BrandingContext";
import * as ThemeModule from "@/client/contexts/ThemeContext";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";
import { stubExports } from "@/tests/utils/module-stub";

// fazer-ai/docs#49: each screen that has its own page on docs.fazer.ai links it, in the console's
// language (Portuguese at the docs root, anything else under /en), in a new tab, and only while the
// current branding lets the product links show.
//
// NOTE: assertions reduce to strings or booleans before expect; a failing expectation holding a DOM
// node serializes a cyclic happy-dom tree and stalls the runner.

mock.module("@/client/lib/env", () => ({
  IS_FREE: true,
  EDITION: "free",
  CDN_URL: "",
  APP_VERSION: "",
  APP_BUILD_ID: "",
}));
afterAll(() => {
  mock.module("@/client/lib/env", () => ({
    IS_FREE: false,
    EDITION: "full",
    CDN_URL: "",
    APP_VERSION: "",
    APP_BUILD_ID: "",
  }));
});

let productLinks = true;
stubExports(BrandingModule, {
  useBranding: () => ({
    config: null,
    logoUrl: null,
    markUrl: null,
    brandName: "fazer.ai agents",
    ready: true,
    current: productLinks,
    refresh: async () => {},
  }),
  useProductLinks: () => productLinks,
});
stubExports(AuthModule, {
  useAuth: () => ({
    user: null,
    setupTokenRequired: true,
    login: () => {},
    refresh: async () => {},
  }),
});
stubExports(ThemeModule, {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
});

const { ProGate } = await import("@/client/components/ProGate");
const { SetupPage } = await import("@/client/pages/SetupPage");
const { ToastProvider } = await import("@/client/components/Toast");

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  productLinks = true;
  globalThis.fetch = realFetch;
});

function hrefOf(name: RegExp): string | null {
  return screen.queryByRole("link", { name })?.getAttribute("href") ?? null;
}
function targetOf(name: RegExp): string | null {
  return screen.queryByRole("link", { name })?.getAttribute("target") ?? null;
}

const PRO = /how pro access works|como funciona o acesso ao pro/i;
const FIRST = /first access guide|guia de primeiro acesso/i;

function openProGate(lng: string) {
  render(
    withI18n(
      <ProGate feature="multiTenant" triggerLabel="Create tenant" />,
      createTestI18n(lng),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: /create tenant/i }));
}

function renderSetup(lng: string) {
  render(
    withI18n(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/setup"]}>
            <SetupPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
      createTestI18n(lng),
    ),
  );
}

describe("the Pro window links the Pro access page", () => {
  test("in English, under /en, in a new tab", () => {
    openProGate("en");
    expect(hrefOf(PRO)).toBe("https://docs.fazer.ai/en/docs/agents/pro-access");
    expect(targetOf(PRO)).toBe("_blank");
  });

  test("in Portuguese, at the docs root", () => {
    openProGate("pt-BR");
    expect(hrefOf(PRO)).toBe("https://docs.fazer.ai/docs/agents/pro-access");
  });

  test("not while the branding hides the product links", () => {
    productLinks = false;
    openProGate("en");
    expect(hrefOf(PRO)).toBeNull();
    // the window's own action stays
    expect(hrefOf(/upgrade/i)).toBe("https://app.fazer.ai/#/agents");
  });
});

describe("the setup screen links the first access page", () => {
  test("in English", () => {
    renderSetup("en");
    expect(hrefOf(FIRST)).toBe(
      "https://docs.fazer.ai/en/docs/agents/first-access",
    );
    expect(targetOf(FIRST)).toBe("_blank");
  });

  test("in Portuguese", () => {
    renderSetup("pt-BR");
    expect(hrefOf(FIRST)).toBe(
      "https://docs.fazer.ai/docs/agents/first-access",
    );
  });

  test("not while the branding hides the product links", () => {
    productLinks = false;
    renderSetup("en");
    expect(hrefOf(FIRST)).toBeNull();
  });
});
