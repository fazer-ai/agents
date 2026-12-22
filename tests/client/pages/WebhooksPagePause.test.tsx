/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import { WebhooksPage } from "@/client/pages/WebhooksPage";

// A paused subscription says so on its own card and nowhere else, and Resume calls that one's route.
// Its own file for the reason in WebhooksPageTestToast.test.tsx (one fetch stub per file).

const realFetch = globalThis.fetch;
const posts: string[] = [];
const sub = (id: string, pausedUntil: string | null) => ({
  id,
  url: `https://ops.example.com/pause-${id}`,
  secretRef: null,
  hasSecret: false,
  headers: [],
  events: ["conversation.created"],
  enabled: true,
  maxAttempts: 8,
  retryWindowMinutes: 60,
  pausedUntil,
  signingState: "none",
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
});

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String((input as Request).url ?? input);
  if (init?.method === "POST") posts.push(new URL(url, "http://x").pathname);
  const body = url.includes("/webhooks/subscriptions")
    ? { subscriptions: [sub("5", "2099-01-01T00:00:00.000Z"), sub("6", null)] }
    : { events: [], families: [], entries: [], channels: [], items: [] };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof globalThis.fetch;

afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("a paused subscription is marked and resumed from its card", async () => {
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
  const buttons = () =>
    page.queryAllByRole("button", { name: /^(Resume|Retomar)$/ });
  await waitFor(() => expect(buttons().length).toBe(1));
  expect(page.queryAllByText(/^(Paused|Pausado)$/).length).toBe(1);
  fireEvent.click(buttons()[0] as HTMLElement);
  await waitFor(() => expect(buttons().length).toBe(0));
  expect(posts).toEqual(["/api/v1/webhooks/subscriptions/5/resume"]);
});
