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
  globalThis.setInterval = realInterval;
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
let reads = 0;
// What a read answers after the release, and the page's own re-read, run by hand.
let left: Record<string, unknown> = {};
let recheck: (() => void) | null = null;
const realInterval = globalThis.setInterval;
function stubApi(
  agent: typeof AGENT,
  count: number,
  more: Record<string, unknown>,
): void {
  releases = 0;
  reads = 0;
  left = { count, goesTo: "team", underway: true };
  recheck = null;
  globalThis.setInterval = ((run: () => void, ms: number) => {
    if (ms === 10_000) recheck = run;
    return realInterval(run, ms);
  }) as typeof setInterval;
  let saved = false;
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
        held: { count: more.gone ? 0 : count, goesTo: "team" },
      },
      "GET /api/v1/business-hours": { businessHours: [] },
      "GET /api/v1/tenant-settings": {
        embedding: { credentialRef: null },
        langfuse: { sendContent: false },
      },
    };
    if (url.pathname.endsWith("/release")) releases += 1;
    if (url.pathname.endsWith("/held-conversations")) {
      reads += 1;
      if (more.fails) delete routes["GET /api/v1/agents/1/held-conversations"];
      else if (releases > 0)
        routes["GET /api/v1/agents/1/held-conversations"] = { held: left };
      else if (saved)
        routes["GET /api/v1/agents/1/held-conversations"] = {
          held: { count, goesTo: "team", ...more, underway: true },
        };
    }
    if (more.refuses)
      delete routes["POST /api/v1/agents/1/held-conversations/release"];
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

// What the notice under the switch says, or null when there is none. Nothing about the switch is said
// anywhere else on the page.
const notice = () => {
  const text = document.querySelector('[role="status"] .border')?.textContent;
  const said = page()
    .split(text ?? "\0")
    .join("");
  if (
    /While it is off|When you save|still waiting on this agent|being opened|are moving to/.test(
      said,
    )
  )
    throw new Error("said outside the notice");
  return text ?? null;
};
const says = (text: string | null) =>
  waitFor(() => expect(notice()).toBe(text));
const OPENING =
  "3 conversations are being opened for the team. They usually show as open in Chatwoot in less than a minute.";
const OFF =
  "While it is off, a customer's message opens the conversation for the team.";

test("turning it off says how many conversations are opened, before the save", async () => {
  renderEditor(AGENT, 4, { answers: true });
  const sw = await enabledSwitch();
  expect(notice()).toBeNull();
  fireEvent.click(sw);
  await says(
    `When you save, 4 conversations in progress are opened for the team. ${OFF}`,
  );
  expect(page().includes("Open for the team")).toBe(false);
  fireEvent.click(await enabledSwitch());
  await says(null);
});

test("turning off an agent with nothing in progress says only what comes next, and nothing when no inbox has it", async () => {
  renderEditor(AGENT, 0, { answers: true });
  fireEvent.click(await enabledSwitch());
  await says(OFF);
  cleanup();
  renderEditor(AGENT, 0);
  fireEvent.click(await enabledSwitch());
  await waitFor(() => expect(reads).toBe(1));
  await says(null);
});

test("when the number cannot be read, it says so", async () => {
  renderEditor(AGENT, 4, { fails: true });
  fireEvent.click(await enabledSwitch());
  await says(
    "When you save, the conversations in progress move too. Their number could not be read now.",
  );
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
  await says(
    "When you save, 4 conversations in progress are opened for the team. 2 more go to the agent that has their inbox.",
  );
  cleanup();
  renderEditor({ ...AGENT, enabled: false }, 4, { toAgent: 2 });
  await screen.findByRole("button", { name: "Release them" });
  expect(notice()).toContain("6 conversations are still waiting");
});

for (const mode of ["production", "monitoring"]) {
  test(`mode ${mode}: already off, the notice has what it holds and the button, and then says they are leaving`, async () => {
    renderEditor({ ...AGENT, mode, enabled: false }, 3, { answers: true });
    const open = await screen.findByRole("button", {
      name: "Open for the team",
    });
    expect(open.closest('[role="status"]') !== null).toBe(true);
    expect(notice()).toBe(
      "3 conversations are still waiting on this agent, and the team is not told.Open for the team",
    );
    fireEvent.click(open);
    await says(OPENING);
    expect(releases).toBe(1);
    // Said once, in the notice.
    expect(page().split("being opened").length).toBe(2);
  });

  test(`mode ${mode}: already off with nothing held, or saved off, it says nothing`, async () => {
    renderEditor({ ...AGENT, mode, enabled: false }, 0, { answers: true });
    await enabledSwitch();
    await waitFor(() => expect(reads).toBe(1));
    await says(null);
    cleanup();
    renderEditor({ ...AGENT, mode }, 3, { answers: true });
    fireEvent.click(await enabledSwitch());
    await waitFor(() => expect(notice()).toContain("When you save"));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    // The pass the save arms is moving them.
    await waitFor(() => expect(reads).toBe(2));
    await says(null);
  });
}

test("a refused release keeps the notice and its button", async () => {
  renderEditor({ ...AGENT, enabled: false }, 3, { refuses: true });
  fireEvent.click(
    await screen.findByRole("button", { name: "Open for the team" }),
  );
  await waitFor(() => expect(releases).toBe(1));
  await screen.findByRole("button", { name: "Open for the team" });
  expect(notice()).toContain("3 conversations are still waiting");
});

const release = async (name = "Open for the team") =>
  fireEvent.click(await screen.findByRole("button", { name }));

test("released to two places, or to another agent only, it says where each group goes", async () => {
  const off = { ...AGENT, enabled: false };
  renderEditor(off, 3, { toAgent: 2 });
  await release("Release them");
  await says(
    `${OPENING} 2 more are moving to the agent that answers their inbox.`,
  );
  cleanup();
  renderEditor(off, 3, { goesTo: "agent" });
  await release("Release them");
  await says(
    "3 conversations are moving to the agent that answers their inbox.",
  );
});

test("the confirmation stays while they move and after the last one, and gives way to what could not be moved", async () => {
  renderEditor({ ...AGENT, enabled: false }, 3);
  await release();
  await says(OPENING);
  recheck?.();
  await waitFor(() => expect(reads).toBe(2));
  await says(OPENING);
  left = { count: 2, goesTo: "team", underway: true, failing: true };
  recheck?.();
  await says(
    "2 conversations are still waiting on this agent because they could not be moved. It is tried again every few minutes.",
  );
  cleanup();

  // Left behind by a pass that ended: the button is back.
  renderEditor({ ...AGENT, enabled: false }, 3);
  await release();
  await says(OPENING);
  left = { count: 1, goesTo: "team" };
  recheck?.();
  await screen.findByRole("button", { name: "Open for the team" });
  expect(notice()).toContain("still waiting on this agent, and the team");
  cleanup();

  renderEditor({ ...AGENT, enabled: false }, 3);
  await release();
  await says(OPENING);
  left = { count: 0, goesTo: "team" };
  recheck?.();
  await waitFor(() => expect(reads).toBe(2));
  await says(OPENING);
});

test("opened by somebody else before the click, the notice goes", async () => {
  renderEditor({ ...AGENT, enabled: false }, 3, { gone: true });
  await release();
  await says(null);
  expect(releases).toBe(1);
});

test("coming back to an agent whose conversations could not be moved says so", async () => {
  renderEditor({ ...AGENT, enabled: false }, 3, {
    underway: true,
    failing: true,
  });
  await waitFor(() => expect(notice()).toContain("could not be moved"));
  expect(page().includes("Open for the team")).toBe(false);
});
