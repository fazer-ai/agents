/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import { AuthContext } from "@/client/contexts/AuthContext";
import { McpPage } from "@/client/pages/McpPage";
import { withI18n } from "@/tests/utils/i18n";

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

async function open(dcrEnabled: boolean) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const body = path.endsWith("/info")
      ? {
          url: "https://agents.example.test/api/v1/mcp",
          scopes: ["mcp:read"],
          dcrEnabled,
        }
      : { connections: [] };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  render(
    withI18n(
      <MemoryRouter>
        <AuthContext.Provider
          value={{ user: { id: "1", role: "AGENT" } } as never}
        >
          <ToastProvider>
            <TooltipProvider>
              <McpPage />
            </TooltipProvider>
          </ToastProvider>
        </AuthContext.Provider>
      </MemoryRouter>,
    ),
  );
  await screen.findByRole("button", { name: "Copy instructions" });
}

test("the page tells the installation's self-registration to the picker and to the OAuth details", async () => {
  await open(false);
  expect(screen.getByText(/Clients cannot register themselves/)).toBeTruthy();
  expect(screen.getByText(/with the client ID a super admin/)).toBeTruthy();
  expect(document.querySelector("pre")?.textContent).toContain(
    "YOUR_CLIENT_ID",
  );
  cleanup();
  await open(true);
  expect(screen.queryByText(/client ID/)).toBeNull();
  expect(document.querySelector("pre")?.textContent).not.toContain(
    "YOUR_CLIENT_ID",
  );
});

test("the endpoint and the other details wait in the closed section, and the scopes stay out", async () => {
  await open(true);
  const manual = screen.getByText("Set it up by hand").closest("details");
  for (const text of ["MCP endpoint", /OAuth 2\.1/, /^API key/]) {
    expect(manual?.contains(screen.getByText(text))).toBe(true);
  }
  expect(manual?.contains(screen.getByText("Available scopes"))).toBe(false);
});
