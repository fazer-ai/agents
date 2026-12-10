/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import * as AuthModule from "@/client/contexts/AuthContext";
import * as BrandingModule from "@/client/contexts/BrandingContext";
import * as ThemeModule from "@/client/contexts/ThemeContext";
import * as UpdatesModule from "@/client/contexts/UpdatesContext";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";
import { stubExports } from "@/tests/utils/module-stub";

// When a newer release is out, the version line also offers the update page on
// docs.fazer.ai (how to update and back up), next to the release link it already had.

const ENV_DEFAULTS = {
  IS_FREE: false,
  EDITION: "full",
  CDN_URL: "",
  APP_VERSION: "",
  APP_BUILD_ID: "",
};
mock.module("@/client/lib/env", () => ({
  ...ENV_DEFAULTS,
  APP_VERSION: "9.9.1",
  APP_BUILD_ID: "9.9.1+a",
}));
afterAll(() => {
  mock.module("@/client/lib/env", () => ENV_DEFAULTS);
});

let update = {
  available: true,
  currentVersion: "9.9.1",
  latestVersion: "9.9.3" as string | null,
  releaseUrl: null as string | null,
};
stubExports(UpdatesModule, {
  useUpdates: () => ({ announcements: [], update, refresh: () => {} }),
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
  useAuth: () => ({ user: { role: "AGENT" } }),
});
stubExports(ThemeModule, {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
});

const { Sidebar } = await import("@/client/components/Sidebar");
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");
const { NavGuardProvider } = await import("@/client/contexts/NavGuardContext");
const { onApiResponse } = await import("@/client/lib/api");
const { resetBuildWatch } = await import("@/client/lib/staleBuild");
afterAll(() => resetBuildWatch());

function renderSidebar(lng: string) {
  return render(
    withI18n(
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={["/"]}>
          <NavGuardProvider>
            <SidebarProvider>
              <Sidebar />
            </SidebarProvider>
          </NavGuardProvider>
        </MemoryRouter>
      </TooltipPrimitive.Provider>,
      createTestI18n(lng),
    ),
  );
}

const HOW = /how to update|como atualizar/i;
const hrefOf = () =>
  screen.queryByRole("link", { name: HOW })?.getAttribute("href") ?? null;

beforeEach(() => {
  localStorage.clear();
  resetBuildWatch("9.9.1+a");
  productLinks = true;
  update = {
    available: true,
    currentVersion: "9.9.1",
    latestVersion: "9.9.3",
    releaseUrl: null,
  };
});
afterEach(() => cleanup());

describe("the version line's update page link", () => {
  test("offers the update page when a newer release is out", () => {
    renderSidebar("en");
    expect(hrefOf()).toBe("https://docs.fazer.ai/en/docs/agents/updates");
  });

  test("in Portuguese, at the docs root", () => {
    renderSidebar("pt-BR");
    expect(hrefOf()).toBe("https://docs.fazer.ai/docs/agents/updates");
  });

  test("the collapsed rail keeps the update page, as an icon", () => {
    renderSidebar("en");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /collapse/i }));
    });
    expect(hrefOf()).toBe("https://docs.fazer.ai/en/docs/agents/updates");
  });

  test("not while the version is current", () => {
    update = { ...update, available: false, latestVersion: null };
    renderSidebar("en");
    expect(hrefOf()).toBeNull();
  });

  test("not while the tab is stale: the reload is the one thing to do", () => {
    renderSidebar("en");
    act(() =>
      onApiResponse(
        new Response(null, {
          headers: { "x-app-build": "9.9.2+b", "x-app-version": "9.9.2" },
        }),
      ),
    );
    expect(
      screen.queryByRole("button", { name: /console updated/i }) !== null,
    ).toBe(true);
    expect(hrefOf()).toBeNull();
  });

  test("not while the branding hides the product links", () => {
    productLinks = false;
    renderSidebar("en");
    expect(hrefOf()).toBeNull();
  });
});
