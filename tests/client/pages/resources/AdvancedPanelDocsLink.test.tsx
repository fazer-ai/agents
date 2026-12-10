/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { ProactiveBreakerProvider } from "@/client/contexts/ProactiveBreakerContext";
import { AdvancedPanel } from "@/client/pages/resources/AdvancedPanel";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";

// fazer-ai/docs#49: the Langfuse card links the Langfuse page on docs.fazer.ai, in the console's
// language. (The white-label switch is covered in tests/client/docs-task-links.test.tsx.)

const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname === "/api/v1/tenant-settings") {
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
  }
  return json({}, 404);
}) as typeof fetch;

afterEach(() => cleanup());
afterAll(() => {
  globalThis.fetch = realFetch;
});

const LANGFUSE = /langfuse setup guide|guia de configuração do langfuse/i;
const hrefOf = () =>
  screen.queryByRole("link", { name: LANGFUSE })?.getAttribute("href") ?? null;

function renderAdvanced(lng: string) {
  render(
    withI18n(
      <MemoryRouter>
        <ToastProvider>
          <ProactiveBreakerProvider>
            <AdvancedPanel />
          </ProactiveBreakerProvider>
        </ToastProvider>
      </MemoryRouter>,
      createTestI18n(lng),
    ),
  );
}

describe("the Langfuse card links the Langfuse page", () => {
  test("in English", async () => {
    renderAdvanced("en");
    await waitFor(() => expect(hrefOf()).not.toBeNull());
    expect(hrefOf()).toBe("https://docs.fazer.ai/en/docs/agents/langfuse");
  });

  test("in Portuguese", async () => {
    renderAdvanced("pt-BR");
    await waitFor(() => expect(hrefOf()).not.toBeNull());
    expect(hrefOf()).toBe("https://docs.fazer.ai/docs/agents/langfuse");
  });
});
