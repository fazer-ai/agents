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
// into toolGuidance and the ticked priorities into setConversationPriority, in catalog order.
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

function stubApi(): Array<{ method: string; path: string; body: unknown }> {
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
      "GET /api/v1/agents/1": { agent: AGENT },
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
        agent: { ...AGENT, updatedAt: "2026-01-02T00:00:00.000Z" },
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

function box(label: string): HTMLInputElement | null {
  const row = [...document.querySelectorAll("label")].find(
    (l) => l.textContent?.trim() === label,
  );
  return row?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
}

async function openCard() {
  const asked = stubApi();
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
    if (!box("Urgent")) throw new Error("the priority boxes are not there yet");
  });
  return asked;
}

describe("the set_conversation_priority card", () => {
  test("shows the stored note and the stored priorities", async () => {
    await openCard();
    const note = [...document.querySelectorAll("textarea")].map((t) => t.value);
    expect(note.includes("Só casos clínicos.")).toBe(true);
    const ticked = ["Urgent", "High", "Medium", "Low", "None (clear)"].filter(
      (l) => box(l)?.checked,
    );
    expect(ticked).toEqual(["Urgent"]);
  });

  test("a save writes the note and the ticked priorities in catalog order", async () => {
    const asked = await openCard();
    // NOTE: unticked and ticked again, so the form holds none before urgent
    fireEvent.click(box("Urgent") as HTMLElement);
    fireEvent.click(box("None (clear)") as HTMLElement);
    fireEvent.click(box("Urgent") as HTMLElement);
    const area = [...document.querySelectorAll("textarea")].find(
      (t) => t.value === "Só casos clínicos.",
    );
    fireEvent.change(area as HTMLElement, {
      target: { value: "Urgente antes de transferir caso clínico." },
    });
    const save = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Save",
    );
    fireEvent.click(save as HTMLElement);
    const patch = await waitFor(() => {
      const p = asked.find((a) => a.method === "PATCH");
      if (!p) throw new Error("no PATCH yet");
      return p.body as { settings: Record<string, Record<string, unknown>> };
    });
    expect(
      JSON.stringify({
        allowed: patch.settings.setConversationPriority?.allowed,
        note: patch.settings.toolGuidance?.set_conversation_priority,
      }),
    ).toBe(
      JSON.stringify({
        allowed: ["urgent", "none"],
        note: "Urgente antes de transferir caso clínico.",
      }),
    );
  });
});
