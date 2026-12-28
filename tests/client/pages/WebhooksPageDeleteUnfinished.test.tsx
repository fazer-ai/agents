/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import { WebhooksPage } from "@/client/pages/WebhooksPage";

// A deletion too large for one request answers 409 with the webhook already disabled: the page shows
// the reason and reads the list again, so the card no longer says it is active.
// Its own file for the reason in WebhooksPageTestToast.test.tsx (one fetch stub per file).

const realFetch = globalThis.fetch;
const REASON = "It still has deliveries to delete. Delete it again.";
let enabled = true;
let lists = 0;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String((input as Request).url ?? input);
  if (init?.method === "DELETE") {
    enabled = false;
    return json({ error: REASON }, 409);
  }
  if (!url.includes("/webhooks/subscriptions"))
    return json({
      events: [],
      families: [],
      entries: [],
      channels: [],
      items: [],
    });
  lists++;
  return json({
    subscriptions: [
      {
        id: "5",
        url: "https://ops.example.com/large",
        secretRef: null,
        hasSecret: false,
        headers: [],
        events: ["conversation.created"],
        enabled,
        maxAttempts: 8,
        retryWindowMinutes: 60,
        pausedUntil: null,
        signingState: "none",
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      },
    ],
  });
}) as unknown as typeof globalThis.fetch;

afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("an unfinished deletion shows its reason and the webhook as disabled", async () => {
  const { container } = render(
    <MemoryRouter>
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <WebhooksPage />
        </ToastProvider>
      </TooltipPrimitive.Provider>
    </MemoryRouter>,
  );
  const page = within(container);
  const disabled = () => page.queryAllByText(/^(Disabled|Desativad[oa])$/);
  const trash = await page.findByRole("button", {
    name: /^(Delete subscription|Excluir assinatura)$/,
  });
  expect(disabled().length).toBe(0);
  const before = lists;
  fireEvent.click(trash);
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: /^(Delete|Excluir)$/ }),
  );
  await waitFor(() =>
    expect(screen.queryAllByText(REASON).length).toBeGreaterThan(0),
  );
  await waitFor(() => expect(lists).toBeGreaterThan(before));
  await waitFor(() => expect(disabled().length).toBe(1));
});
