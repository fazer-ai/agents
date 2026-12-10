/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { i18n as I18n } from "i18next";
import { MemoryRouter } from "react-router";
import { Sidebar } from "@/client/components/Sidebar";
import * as AuthModule from "@/client/contexts/AuthContext";
import * as BrandingModule from "@/client/contexts/BrandingContext";
import { SidebarProvider } from "@/client/contexts/SidebarContext";
import * as ThemeModule from "@/client/contexts/ThemeContext";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";
import { stubExports } from "@/tests/utils/module-stub";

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

let branding: Record<string, unknown> | null = null;
let brandingCurrent = true;
stubExports(BrandingModule, {
  useBranding: () => ({
    config: branding,
    logoUrl: null,
    markUrl: null,
    brandName: "fazer.ai agents",
    ready: true,
    current: brandingCurrent,
    refresh: async () => {},
  }),
});

function renderSidebar(instance: I18n) {
  return render(
    withI18n(
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={["/"]}>
          <SidebarProvider>
            <Sidebar />
          </SidebarProvider>
        </MemoryRouter>
      </TooltipPrimitive.Provider>,
      instance,
    ),
  );
}

function docsLink() {
  return screen.queryByRole("link", {
    name: /^(documentation|documentação)$/i,
  });
}

beforeEach(() => {
  localStorage.clear();
  branding = null;
  brandingCurrent = true;
});
afterEach(() => cleanup());

// NOTE: the product documentation is a footer link, next to fazer.ai and
// GitHub, in the interface's language and in a new tab.
describe("sidebar documentation link", () => {
  test("opens the English agents docs in a new tab", () => {
    renderSidebar(createTestI18n("en"));
    const link = docsLink();
    expect(link?.getAttribute("href")).toBe(
      "https://docs.fazer.ai/en/docs/agents",
    );
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("follows the interface language, with no prefix for Portuguese", async () => {
    const instance = createTestI18n("en");
    renderSidebar(instance);
    await act(async () => {
      await instance.changeLanguage("pt-BR");
    });
    expect(docsLink()?.getAttribute("href")).toBe(
      "https://docs.fazer.ai/docs/agents",
    );
  });

  test("hides with the GitHub link under the white-label switch", () => {
    branding = { hideGithubLink: true, siteUrl: null };
    renderSidebar(createTestI18n("en"));
    expect(docsLink()).toBeNull();
    expect(screen.queryByRole("link", { name: /github/i })).toBeNull();
  });

  test("waits for this load's branding answer before showing the product links", () => {
    brandingCurrent = false;
    renderSidebar(createTestI18n("en"));
    expect(docsLink()).toBeNull();
    expect(screen.queryByRole("link", { name: /github/i })).toBeNull();
  });

  test("stays with a custom website when the switch is off", () => {
    branding = { hideGithubLink: false, siteUrl: "https://example.com" };
    renderSidebar(createTestI18n("en"));
    expect(docsLink()?.getAttribute("href")).toBe(
      "https://docs.fazer.ai/en/docs/agents",
    );
  });
});
