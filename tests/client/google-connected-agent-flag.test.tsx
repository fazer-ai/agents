/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

// A credential connected before the OAuth client was marked for an AI agent is where the calendar
// tools stop, so the mark's step shows there too, and only when the credential reaches the calendar.
// `globalThis.fetch` is swapped rather than `mock.module`, whose restore is global to the process.

const { GoogleOAuthSection } = await import(
  "@/client/components/GoogleOAuthSection"
);
const { ToastProvider } = await import("@/client/components/Toast");

const realFetch = globalThis.fetch;
afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

function connected(
  scopes: string[],
  tools: object[] = [],
  usedByCalendarMcp = true,
) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.endsWith("/status")
      ? { connected: true, email: "a@example.com", scopes, usedByCalendarMcp }
      : url.includes("/approval?")
        ? { tools }
        : { days: [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  render(
    <ToastProvider>
      <GoogleOAuthSection
        entryId="5"
        canConnect
        onEnsureSaved={async () => "5"}
      />
    </ToastProvider>,
  );
}
const text = () => document.body.textContent ?? "";

// The second is the write scope Google's own guide for the Calendar MCP server asks for.
test.each([
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/calendar.events",
])(
  "a connected credential that writes to the calendar shows the mark's step and the approval: %s",
  async (scope) => {
    connected([scope]);
    const link = await screen.findByRole("link", {
      name: "Open the clients in Google Cloud",
    });
    expect(link.getAttribute("href")).toBe(
      "https://console.cloud.google.com/auth/clients",
    );
    expect(text()).toContain("Use this client for an AI-powered agent");
    await waitFor(() => expect(text()).toContain("Calendar permissions"));
  },
);

test.each([
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/calendar.events.readonly",
])("one that cannot write to the calendar shows neither: %s", async (scope) => {
  connected([scope]);
  await waitFor(() => expect(text()).toContain("Connected as a@example.com"));
  expect(text()).not.toContain("Open the clients in Google Cloud");
  expect(text()).not.toContain("Calendar permissions");
});

test("one no MCP calendar integration uses shows none of it", async () => {
  connected(["https://www.googleapis.com/auth/calendar"], [], false);
  await waitFor(() => expect(text()).toContain("Connected as a@example.com"));
  expect(text()).not.toContain("Open the clients in Google Cloud");
  expect(text()).not.toContain("Calendar permissions");
  expect(text()).not.toContain("Connection test");
});

test("an address outside Google's own domains keeps the administrator's policy in the refusal", async () => {
  connected(
    ["https://www.googleapis.com/auth/calendar"],
    [
      {
        tool: "create_event",
        state: "held",
        approvedAt: null,
        expiresAt: null,
        refusedAt: "2027-01-10T12:00:00Z",
      },
    ],
  );
  await waitFor(() =>
    expect(text()).toContain("the administrator's policy also decides"),
  );
});

test("a credential Google refuses in the middle of an approval turns into a reconnect with the same scopes", async () => {
  const CALENDAR = "https://www.googleapis.com/auth/calendar";
  const scopes = [
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    CALENDAR,
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/documents",
  ];
  let refused = false;
  let asked: unknown = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: object, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/google/calendars")) {
      refused = true;
      return json({ error: "Reconnect the Google account." }, 400);
    }
    if (url.endsWith("/authorize")) {
      asked = JSON.parse(String(init?.body)).scopes;
      return json({ error: "stop here" }, 400);
    }
    if (url.endsWith("/status"))
      return json({
        connected: !refused,
        ...(refused ? { needsReconnect: true } : {}),
        email: "a@example.com",
        scopes,
        usedByCalendarMcp: true,
      });
    if (url.includes("/approval?"))
      return json({
        tools: ["create_event", "update_event"].map((tool) => ({
          tool,
          state: "none",
          approvedAt: null,
          expiresAt: null,
          refusedAt: null,
        })),
      });
    return json({ days: [] });
  }) as unknown as typeof fetch;
  render(
    <TooltipProvider>
      <ToastProvider>
        <GoogleOAuthSection
          entryId="5"
          canConnect
          onEnsureSaved={async () => "5"}
        />
      </ToastProvider>
    </TooltipProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Approve bookings" }),
  );
  const again = await screen.findByRole("button", {
    name: "Reconnect with Google",
  });
  expect(text()).toContain("no longer accepts the access of a@example.com");
  expect(text()).not.toContain("Connected as");
  fireEvent.click(again);
  await waitFor(() =>
    expect(asked).toEqual([
      CALENDAR,
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/documents",
    ]),
  );
});
