/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { TFunction } from "i18next";
import { MemoryRouter, Route, Routes } from "react-router";

const { AgentEditorPage } = await import(
  "@/client/pages/agents/AgentEditorPage"
);
const { stillHeldText } = await import("@/client/lib/heldConversations");
const { ToastProvider } = await import("@/client/components/Toast");
const { AuthProvider } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { NavGuardProvider } = await import("@/client/contexts/NavGuardContext");
const { BreadcrumbProvider } = await import(
  "@/client/contexts/BreadcrumbContext"
);

// The Enabled switch says what turning the agent off does to the conversations in progress before the
// save, and an agent that is already off offers to open the ones it still holds.
// Assertions reduce to strings or booleans: a failing one that holds a DOM node stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const AGENT = {
  id: "1",
  name: "Alex",
  systemPrompt: "Você atende.",
  modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
  businessHoursId: null,
  followUpHoursId: null,
  transferWithSummary: true,
  enabled: true,
  mode: "reply",
  settings: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

let releases = 0;
// What a read of the held conversations waits for after the agent was saved.
let saved = false;
let readAfterSave: Promise<void> = Promise.resolve();
function stubApi(
  agent: typeof AGENT,
  count: number,
  more: Record<string, unknown>,
): void {
  releases = 0;
  saved = false;
  readAfterSave = Promise.resolve();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const routes: Record<string, unknown> = {
      "GET /api/auth/me": {
        user: { id: "1", email: "a@b.c", role: "ADMIN" },
      },
      "GET /api/v1/agents/1": { agent },
      "GET /api/v1/agents/1/tool-selections": {
        grants: [],
        catalog: {
          native: [],
          rag: [],
          toolDefinitions: [],
          mcpConnections: [],
          integrationInstances: [],
          knowledgeBases: [],
          codeTools: [],
          documentTemplates: [],
        },
      },
      "GET /api/v1/agents/1/held-conversations": {
        held: { count, goesTo: "team", ...more },
      },
      "POST /api/v1/agents/1/held-conversations/release": {
        held: { count, goesTo: "team" },
      },
      "GET /api/v1/business-hours": { businessHours: [] },
      "GET /api/v1/tenant-settings": {
        embedding: { credentialRef: null },
        langfuse: { sendContent: false },
      },
    };
    if (url.pathname.endsWith("/release")) releases += 1;
    if (saved && url.pathname.endsWith("/held-conversations"))
      await readAfterSave;
    if (init?.method === "PATCH") {
      saved = true;
      routes["PATCH /api/v1/agents/1"] = {
        agent: { ...agent, ...JSON.parse(String(init.body)) },
      };
    }
    const body = routes[`${init?.method ?? "GET"} ${url.pathname}`];
    return new Response(JSON.stringify(body ?? { error: "not found" }), {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function renderEditor(
  agent: typeof AGENT,
  count: number,
  more: Record<string, unknown> = {},
) {
  stubApi(agent, count, more);
  render(
    <MemoryRouter initialEntries={["/agents/1/general"]}>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <NavGuardProvider>
              <BreadcrumbProvider>
                <Routes>
                  <Route
                    path="/agents/:id/:tab"
                    element={<AgentEditorPage />}
                  />
                </Routes>
              </BreadcrumbProvider>
            </NavGuardProvider>
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

const page = () => document.body.textContent ?? "";
const enabledSwitch = () => screen.findByRole("switch", { name: "Enabled" });

test("turning it off says how many conversations are opened, before the save", async () => {
  renderEditor(AGENT, 4, { answers: true });
  const sw = await enabledSwitch();
  expect(page().includes("While it is off")).toBe(false);
  fireEvent.click(sw);
  await waitFor(() =>
    expect(
      page().includes(
        "When you save: 4 conversations in progress are opened for the team.",
      ),
    ).toBe(true),
  );
  expect(page().includes("While it is off")).toBe(true);
  expect(page().includes("Open for the team")).toBe(false);
  fireEvent.click(await enabledSwitch());
  await waitFor(() => expect(page().includes("When you save:")).toBe(false));
});

test("an agent already off shows what it still holds, and opens it on request", async () => {
  renderEditor({ ...AGENT, enabled: false }, 3);
  const open = await screen.findByRole("button", { name: "Open for the team" });
  expect(page().includes("3 conversations are still waiting")).toBe(true);
  expect(page().includes("When you save:")).toBe(false);
  fireEvent.click(open);
  await waitFor(() => expect(releases).toBe(1));
  await waitFor(() =>
    expect(page().includes("still waiting on this agent")).toBe(false),
  );
});

test("an agent already off with nothing held offers nothing", async () => {
  renderEditor({ ...AGENT, enabled: false }, 0, { answers: true });
  await waitFor(() => expect(page().includes("While it is off")).toBe(true));
  expect(page().includes("Open for the team")).toBe(false);
});

test("an agent just switched off, with the pass running, says nothing is waiting", () => {
  const t = ((_key: string, text: string) => text) as unknown as TFunction;
  const held = { count: 3, goesTo: "team" } as const;
  expect(stillHeldText(t, held)).not.toBeNull();
  expect(stillHeldText(t, { ...held, underway: true })).toBeNull();
});

test("where they go to two places, both are said, and the button only says they leave", async () => {
  renderEditor(AGENT, 4, { toAgent: 2 });
  fireEvent.click(await enabledSwitch());
  await waitFor(() =>
    expect(
      page().includes(
        "4 conversations in progress are opened for the team. 2 more go to the agent that has their inbox.",
      ),
    ).toBe(true),
  );
  cleanup();
  renderEditor({ ...AGENT, enabled: false }, 4, { toAgent: 2 });
  await screen.findByRole("button", { name: "Release them" });
  expect(page().includes("6 conversations are still waiting")).toBe(true);
});

for (const mode of ["reply", "monitoring"])
  test(`mode ${mode}: what its switch does is said only when an inbox has it as its agent`, async () => {
    const off = { ...AGENT, mode, enabled: false };
    renderEditor(off, 1, { answers: true });
    await waitFor(() => expect(page().includes("While it is off")).toBe(true));
    cleanup();
    // No inbox, or only watching one another agent answers: the server says the same of both.
    renderEditor(off, 1);
    await screen.findByRole("button", { name: "Open for the team" });
    expect(page().includes("While it is off")).toBe(false);
  });

for (const mode of ["production", "monitoring"]) {
  test(`mode ${mode}: opening what it holds leaves what its switch does on screen`, async () => {
    renderEditor({ ...AGENT, mode, enabled: false }, 3, { answers: true });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open for the team" }),
    );
    await waitFor(() =>
      expect(page().includes("still waiting on this agent")).toBe(false),
    );
    expect(releases).toBe(1);
    expect(page().includes("While it is off")).toBe(true);
  });

  test(`mode ${mode}: saving it off leaves what its switch does on screen while the number is read again`, async () => {
    renderEditor({ ...AGENT, mode }, 3, { answers: true });
    let read = () => {};
    readAfterSave = new Promise((resolve) => {
      read = resolve;
    });
    fireEvent.click(await enabledSwitch());
    await waitFor(() => expect(page().includes("When you save:")).toBe(true));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved).toBe(true));
    await waitFor(() => expect(page().includes("When you save:")).toBe(false));
    expect(page().includes("While it is off")).toBe(true);
    // The number from before the save is not shown as what is still held.
    expect(page().includes("still waiting on this agent")).toBe(false);
    read();
    await waitFor(() =>
      expect(page().includes("still waiting on this agent")).toBe(true),
    );
    expect(page().includes("While it is off")).toBe(true);
  });
}
