/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";

const { AgentEditorPage } = await import(
  "@/client/pages/agents/AgentEditorPage"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { AuthProvider } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { NavGuardProvider } = await import("@/client/contexts/NavGuardContext");
const { NATIVE_TOOL_NAMES, RAG_TOOL_NAMES } = await import(
  "@/graph/tools/catalog"
);

// The set_conversation_priority card: what the agent loaded is shown, and a save writes the note
// into toolGuidance and the picked priorities into setConversationPriority, in catalog order. The
// priorities are pills (buttons with aria-pressed); clearing is its own switch, stored as "none".
//
// Assertions reduce to strings or booleans before `expect`: a failing expectation that holds a DOM
// node serializes a cyclic happy-dom tree and stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const GRANTS = [
  {
    source: "NATIVE",
    toolDefinitionId: null,
    mcpServerConnectionId: null,
    integrationInstanceId: null,
    documentTemplateId: null,
    codeToolDefinitionId: null,
    knowledgeBaseIds: [],
    enabledTools: ["set_conversation_priority"],
  },
];

const CATALOG = {
  native: NATIVE_TOOL_NAMES.map((n) => ({ name: n })),
  rag: RAG_TOOL_NAMES.map((n) => ({ name: n })),
  toolDefinitions: [],
  mcpConnections: [],
  dataTables: [],
  integrationInstances: [],
  knowledgeBases: [],
  codeTools: [],
  documentTemplates: [],
};

const AGENT = {
  id: "1",
  name: "Ana",
  systemPrompt: "Você atende.",
  modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
  businessHoursId: null,
  followUpHoursId: null,
  transferWithSummary: false,
  enabled: true,
  mode: "production",
  settings: {
    toolGuidance: { set_conversation_priority: "Só casos clínicos." },
    setConversationPriority: { allowed: ["urgent"] },
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function stubApi(
  allowed: string[],
): Array<{ method: string; path: string; body: unknown }> {
  const agent = {
    ...AGENT,
    settings: { ...AGENT.settings, setConversationPriority: { allowed } },
  };
  const asked: Array<{ method: string; path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    asked.push({
      method,
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const routes: Record<string, unknown> = {
      "GET /api/auth/me": {
        user: { id: "1", email: "a@b.c", role: "ADMIN" },
      },
      "GET /api/v1/agents/1": { agent },
      "GET /api/v1/agents/1/tool-selections": {
        grants: GRANTS,
        catalog: CATALOG,
      },
      "PUT /api/v1/agents/1/tool-selections": {
        grants: GRANTS,
        catalog: CATALOG,
        agentUpdatedAt: "2026-01-02T00:00:00.000Z",
      },
      "PATCH /api/v1/agents/1": {
        agent: { ...agent, updatedAt: "2026-01-02T00:00:00.000Z" },
      },
      "GET /api/v1/business-hours": { businessHours: [] },
      "GET /api/v1/tenant-settings": {
        embedding: { credentialRef: null },
        langfuse: { sendContent: false },
      },
    };
    const body = routes[`${method} ${url.pathname}`];
    return new Response(JSON.stringify(body ?? { error: "not found" }), {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return asked;
}

const text = () => document.body.textContent ?? "";

const PILLS = ["Urgent", "High", "Medium", "Low"];

function pill(label: string): HTMLButtonElement | null {
  return (
    [
      ...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
    ].find((b) => b.textContent?.trim() === label) ?? null
  );
}

const pressed = () =>
  PILLS.filter((l) => pill(l)?.getAttribute("aria-pressed") === "true");

function clearSwitch(): HTMLButtonElement | null {
  const label = [...document.querySelectorAll("label")].find(
    (l) => l.textContent?.trim() === "May clear the priority",
  );
  const id = label?.getAttribute("for");
  return id
    ? document.querySelector<HTMLButtonElement>(`[role="switch"][id="${id}"]`)
    : null;
}

const switchState = () => {
  const sw = clearSwitch();
  return `${sw?.getAttribute("aria-checked")}${sw?.disabled ? " disabled" : ""}`;
};

// The switch's help sits in a popover, opened from its "?" next to the label.
async function clearHelp() {
  const trigger = [
    ...document.querySelectorAll<HTMLElement>('[role="button"][aria-label]'),
  ].find((b) =>
    b.getAttribute("aria-label")?.includes("May clear the priority"),
  );
  fireEvent.click(trigger as HTMLElement);
  return await waitFor(() => {
    const t = text();
    if (!t.includes("Lets the agent") && !t.includes("Only clearing:"))
      throw new Error("the switch help is not open yet");
    return t;
  });
}

const REFUSED_HINT = "Another value is refused";
const ANY_HINT = "With no priority picked, the agent may set any of them.";

const scope = () =>
  document.querySelector('[data-testid="priority-scope"]')?.textContent ?? "";

async function save(asked: Array<{ method: string; body: unknown }>) {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Save",
  );
  fireEvent.click(button as HTMLElement);
  return await waitFor(() => {
    const p = asked.find((a) => a.method === "PATCH");
    if (!p) throw new Error("no PATCH yet");
    return p.body as { settings: Record<string, Record<string, unknown>> };
  });
}

async function openCard(allowed: string[] = ["urgent"]) {
  const asked = stubApi(allowed);
  render(
    <MemoryRouter initialEntries={["/agents/1/tools"]}>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <NavGuardProvider>
              <Routes>
                <Route path="/agents/:id/:tab" element={<AgentEditorPage />} />
              </Routes>
            </NavGuardProvider>
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(text().includes("Set conversation priority")).toBe(true),
  );
  const settings = [...document.querySelectorAll("button")].filter(
    (b) => b.getAttribute("aria-label") === "Settings",
  );
  fireEvent.click(settings[0] as HTMLElement);
  await waitFor(() => {
    if (!pill("Urgent"))
      throw new Error("the priority pills are not there yet");
  });
  return asked;
}

describe("the set_conversation_priority card", () => {
  test("shows the stored note, the stored priorities as pressed pills and clearing off", async () => {
    await openCard();
    const note = [...document.querySelectorAll("textarea")].map((t) => t.value);
    expect(note.includes("Só casos clínicos.")).toBe(true);
    expect(pressed()).toEqual(["Urgent"]);
    expect(switchState()).toBe("false");
    expect(scope()).toBe("");
    expect(text().includes(REFUSED_HINT)).toBe(true);
    expect(text().includes(ANY_HINT)).toBe(false);
  });

  test("a save writes the note, the picked pills in catalog order and the clearing switch", async () => {
    const asked = await openCard();
    // NOTE: unpicked and picked again after high, so the form holds high before urgent
    fireEvent.click(pill("Urgent") as HTMLElement);
    fireEvent.click(pill("High") as HTMLElement);
    fireEvent.click(pill("Urgent") as HTMLElement);
    fireEvent.click(clearSwitch() as HTMLElement);
    expect(pressed()).toEqual(["Urgent", "High"]);
    expect(switchState()).toBe("true");
    const area = [...document.querySelectorAll("textarea")].find(
      (t) => t.value === "Só casos clínicos.",
    );
    fireEvent.change(area as HTMLElement, {
      target: { value: "Urgente antes de transferir caso clínico." },
    });
    const patch = await save(asked);
    expect(
      JSON.stringify({
        allowed: patch.settings.setConversationPriority?.allowed,
        note: patch.settings.toolGuidance?.set_conversation_priority,
      }),
    ).toBe(
      JSON.stringify({
        allowed: ["urgent", "high", "none"],
        note: "Urgente antes de transferir caso clínico.",
      }),
    );
  });

  test("with no pill picked the card says any priority, and the switch reads on and is locked", async () => {
    const asked = await openCard([]);
    expect(pressed()).toEqual([]);
    expect(scope()).toBe("Any priority");
    expect(switchState()).toBe("true disabled");
    // Nothing is refused here, so the card does not say a value would be.
    expect(text().includes(REFUSED_HINT)).toBe(false);
    expect(text().includes(ANY_HINT)).toBe(true);
    // Picking a priority unlocks the switch, off: clearing is now a choice.
    fireEvent.click(pill("Low") as HTMLElement);
    expect(scope()).toBe("");
    expect(switchState()).toBe("false");
    // With clearing on, unpicking the last priority goes back to any, not to "only clearing".
    fireEvent.click(clearSwitch() as HTMLElement);
    fireEvent.click(pill("Low") as HTMLElement);
    expect(scope()).toBe("Any priority");
    expect(switchState()).toBe("true disabled");
    fireEvent.click(pill("Medium") as HTMLElement);
    const patch = await save(asked);
    expect(
      JSON.stringify(patch.settings.setConversationPriority?.allowed),
    ).toBe(JSON.stringify(["medium"]));
  });

  test("a stored list with only clearing is shown as such, and turning the switch off means any", async () => {
    const asked = await openCard(["none"]);
    expect(pressed()).toEqual([]);
    expect(scope()).toBe("Only clearing");
    expect(switchState()).toBe("true");
    expect(text().includes(REFUSED_HINT)).toBe(true);
    const help = await clearHelp();
    expect(help.includes("setting a priority is refused")).toBe(true);
    expect(help.includes("it may set any, clearing included")).toBe(false);
    fireEvent.click(clearSwitch() as HTMLElement);
    expect(scope()).toBe("Any priority");
    expect(switchState()).toBe("true disabled");
    const patch = await save(asked);
    expect(
      JSON.stringify(patch.settings.setConversationPriority?.allowed),
    ).toBe(JSON.stringify([]));
  });
});
