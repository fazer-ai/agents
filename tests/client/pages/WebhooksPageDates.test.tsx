/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import i18n from "@/client/lib/i18n";
import { WebhooksPage } from "@/client/pages/WebhooksPage";

// The date on a card follows the console's language, and changes with it on the open screen.
// Its own file for the reason in WebhooksPageTestToast.test.tsx (one fetch stub per file).

const realFetch = globalThis.fetch;
const language = i18n.language;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String((input as Request).url ?? input);
  const body = url.includes("/webhooks/subscriptions")
    ? {
        subscriptions: [
          {
            id: "5",
            url: "https://ops.example.com/dates",
            secretRef: null,
            hasSecret: false,
            headers: [],
            events: ["conversation.created"],
            enabled: true,
            maxAttempts: 8,
            retryWindowMinutes: 60,
            pausedUntil: null,
            signingState: "none",
            createdAt: "2026-12-22T15:00:00.000Z",
            updatedAt: "2026-12-22T15:00:00.000Z",
          },
        ],
      }
    : { events: [], families: [], entries: [], channels: [], items: [] };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof globalThis.fetch;

afterEach(cleanup);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await i18n.changeLanguage(language);
});

test("the creation date follows the console's language on the open screen", async () => {
  await i18n.changeLanguage("pt-BR");
  const { container } = render(
    <MemoryRouter>
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <WebhooksPage />
        </ToastProvider>
      </TooltipPrimitive.Provider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(container.textContent).toContain("22/12/2026"));
  await act(async () => {
    await i18n.changeLanguage("en");
  });
  expect(container.textContent).toContain("12/22/2026");
  expect(container.textContent).not.toContain("22/12/2026");
});
