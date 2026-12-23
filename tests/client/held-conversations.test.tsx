/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import { AuthProvider } from "@/client/contexts/AuthContext";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { ChannelsTab } from "@/client/pages/agents/ChannelsTab";
import { withI18n } from "../utils/i18n";

// Connecting or removing an agent on an inbox says how many conversations in progress move, and where,
// before the change is sent.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type Held = { count: number; goesTo: "team" | "agent" | "none" };

function serve(bound: string | null, held: Held | null) {
  const patches: Array<Record<string, unknown>> = [];
  const asked: Array<string | null> = [];
  let agentId = bound;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/auth/me")
      return json({
        user: { id: "u1", email: "a@b.c", role: "SUPER_ADMIN", tenantId: null },
      });
    if (url.pathname === "/api/v1/chatwoot/deployment")
      return json({
        deployment: { baseUrl: "https://chat.example.com" },
        accounts: [
          {
            id: "a1",
            accountId: 1,
            accountName: "Conta",
            disconnectedAt: null,
          },
        ],
      });
    if (url.pathname === "/api/v1/chatwoot/inboxes/bot-status")
      return json({ statuses: {}, observerStatuses: {} });
    if (url.pathname === "/api/v1/chatwoot/inboxes/i1/held-conversations") {
      asked.push(url.searchParams.get("agentId"));
      return held === null
        ? json({ error: "down" }, 500)
        : json({ instance: "x", held });
    }
    if (url.pathname === "/api/v1/chatwoot/inboxes/i1" && method === "PATCH") {
      const body = JSON.parse(String(init?.body));
      patches.push(body);
      agentId = body.agentId;
      return json({ inbox: { id: "i1", agentId } });
    }
    if (url.pathname === "/api/v1/chatwoot/inboxes")
      return json({
        inboxes: [
          {
            id: "i1",
            name: "WhatsApp",
            agentId,
            observerAgentIds: [],
            voiceAgentId: null,
            chatwootInstanceId: "a1",
            chatwootInboxId: 100,
            channelType: "Channel::Api",
            provider: null,
          },
        ],
      });
    if (url.pathname === "/api/v1/agents")
      return json({
        agents: [
          { id: "p1", name: "Nova", enabled: true, mode: "production" },
          { id: "p2", name: "Antiga", enabled: true, mode: "production" },
        ],
      });
    return json({});
  }) as typeof fetch;
  return { patches, asked };
}

async function openTab() {
  render(
    withI18n(
      <MemoryRouter>
        <ThemeProvider>
          <AuthProvider>
            <ToastProvider>
              <TooltipPrimitive.Provider>
                <ChannelsTab agentId="p1" agentName="Nova" mode="production" />
              </TooltipPrimitive.Provider>
            </ToastProvider>
          </AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
    ),
  );
  return screen.findByRole("switch");
}

describe("the conversations a change of agent moves", () => {
  test("replacing another agent names both the owner and how many go to the new one", async () => {
    const { patches, asked } = serve("p2", { count: 3, goesTo: "agent" });
    fireEvent.click(await openTab());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Antiga");
    expect(dialog.textContent).toContain(
      "3 conversations in progress go to the agent that has the inbox.",
    );
    expect(asked).toEqual(["p1"]);
    expect(patches).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Reassign" }));
    await waitFor(() => expect(patches).toEqual([{ agentId: "p1" }]));
  });

  test("removing the agent says how many are opened, and giving up sends nothing", async () => {
    const { patches, asked } = serve("p1", { count: 2, goesTo: "team" });
    fireEvent.click(await openTab());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      "2 conversations in progress are opened for the team.",
    );
    expect(asked).toEqual([null]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(patches).toEqual([]);
  });

  test("with nothing in progress, the removal asks nothing", async () => {
    const { patches } = serve("p1", { count: 0, goesTo: "team" });
    fireEvent.click(await openTab());
    await waitFor(() => expect(patches).toEqual([{ agentId: null }]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a number that cannot be read is said, and the change still goes through", async () => {
    const { patches } = serve("p1", null);
    fireEvent.click(await openTab());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("could not be read");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(patches).toEqual([{ agentId: null }]));
  });
});
