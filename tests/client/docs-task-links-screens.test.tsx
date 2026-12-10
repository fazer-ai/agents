/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import { AuthProvider } from "@/client/contexts/AuthContext";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { ChannelsPage } from "@/client/pages/ChannelsPage";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";

// fazer-ai/docs#49: the Chatwoot connect window links its own page on
// docs.fazer.ai, in the console's language. (The white-label switch is covered with the other
// screens in docs-task-links.test.tsx; here the branding is the provider-less default.)

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

function serve() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(
      String(input instanceof Request ? input.url : input),
      "http://localhost",
    ).pathname;
    if (path === "/api/auth/me")
      return json({
        user: { id: "u1", email: "a@b.c", role: "SUPER_ADMIN", tenantId: null },
      });
    if (path === "/api/v1/chatwoot/deployment")
      return json({ deployment: null, accounts: [] });
    if (path === "/api/v1/chatwoot/inboxes") return json({ inboxes: [] });
    if (path === "/api/v1/chatwoot/inboxes/bot-status")
      return json({ statuses: {}, observerStatuses: {} });
    if (path === "/api/v1/agents") return json({ agents: [], total: 0 });
    if (path === "/api/v1/tenant-settings")
      return json({
        instance: {},
        embedding: { credentialRef: null },
        langfuse: {
          enabled: false,
          credentialRef: null,
          sendContent: false,
          debug: false,
          sampleRate: null,
          defaultSampleRate: 1,
        },
        spendCeiling: {
          enabled: false,
          monthlyInboxUsd: null,
          monthlyPlaygroundUsd: null,
          overCeilingMessage: null,
          handoffEnabled: false,
          noticeCooldownSeconds: 3600,
          warnAtPercent: 80,
          legacyTokens: null,
        },
        priceOverrides: { overrides: [], savedAt: null },
      });
    return json({});
  }) as unknown as typeof fetch;
}

const CHATWOOT = /how to connect chatwoot|como conectar o chatwoot/i;

async function openConnect(lng: string) {
  serve();
  render(
    withI18n(
      <MemoryRouter>
        <ThemeProvider>
          <AuthProvider>
            <ToastProvider>
              <TooltipPrimitive.Provider>
                <ChannelsPage />
              </TooltipPrimitive.Provider>
            </ToastProvider>
          </AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
      createTestI18n(lng),
    ),
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: /^(connect instance|conectar instância)$/i,
    }),
  );
  await screen.findByRole("dialog");
}

const hrefOf = (name: RegExp) =>
  screen.queryByRole("link", { name })?.getAttribute("href") ?? null;

describe("the Chatwoot connect window links the connect page", () => {
  test("in English", async () => {
    await openConnect("en");
    expect(hrefOf(CHATWOOT)).toBe(
      "https://docs.fazer.ai/en/docs/agents/chatwoot",
    );
    expect(
      screen.queryByRole("link", { name: CHATWOOT })?.getAttribute("target") ??
        null,
    ).toBe("_blank");
  });

  test("in Portuguese", async () => {
    await openConnect("pt-BR");
    expect(hrefOf(CHATWOOT)).toBe("https://docs.fazer.ai/docs/agents/chatwoot");
  });
});
