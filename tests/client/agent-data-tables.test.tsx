/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";

// The Tables section of an agent's Tools tab: granting a table, seeing why one would not reach the
// agent, and creating one in place. Assertions reduce to a value before `expect`, since a failure
// that holds a DOM node stalls the runner.

const { ToolGrantsEditor } = await import(
  "@/client/pages/agents/ToolGrantsEditor"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { AuthProvider } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { NATIVE_TOOL_NAMES, RAG_TOOL_NAMES } = await import(
  "@/graph/tools/catalog"
);

const realFetch = globalThis.fetch;
const table = (id: string, name: string, over: object = {}) => ({
  id,
  name,
  toolName: `query_${name.toLowerCase()}`,
  description: null,
  enabled: true,
  available: true,
  rowCount: 1200,
  ...over,
});
const CATALOG = {
  native: NATIVE_TOOL_NAMES.map((n) => ({ name: n })),
  rag: RAG_TOOL_NAMES.map((n) => ({ name: n })),
  toolDefinitions: [],
  mcpConnections: [],
  dataTables: [
    table("1", "Prices"),
    table("2", "Empty", { rowCount: 0 }),
    table("3", "Off", { enabled: false, available: false }),
    table("4", "Hidden", { available: false }),
    table("5", "Five"),
    table("6", "Six"),
  ],
  integrationInstances: [],
  knowledgeBases: [],
  codeTools: [],
  documentTemplates: [],
};
const grant = (id: string) => ({ source: "DATA_TABLE", dataTableId: id });

function renderEditor(
  opts: {
    grants?: unknown[];
    onChange?: (grants: unknown[]) => void;
    onCatalogChange?: () => void;
  } = {},
) {
  const noop = () => undefined;
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <AuthProvider>
          <ToastProvider>
            <ToolGrantsEditor
              agentId="1"
              refusals={{
                handoffInstructions: null,
                kanbanInstructions: null,
                attributeInstructions: null,
                labelInstructions: null,
                updateKanbanInstructions: null,
                priorityInstructions: null,
              }}
              catalog={CATALOG as never}
              grants={(opts.grants ?? []) as never}
              onChange={(opts.onChange ?? noop) as never}
              onCatalogChange={opts.onCatalogChange ?? noop}
              transferWithSummary={false}
              setTransferWithSummary={noop}
              handoff={{
                mode: "",
                target: "",
                targetInstanceId: null,
                instructions: "",
                destinations: [],
                destinationsInstanceId: null,
              }}
              setHandoff={noop}
              kanbanInstructions=""
              setKanbanInstructions={noop}
              kanbanRequireBasis={false}
              setKanbanRequireBasis={noop}
              customAttributeInstructions=""
              crossInboxCase={{
                targetInboxId: "",
                targetInstanceId: "",
                originLabel: "",
                caseLabels: [],
                caseAttributeKey: "",
                mergeContacts: false,
                resolveOrigin: false,
                subjectTemplate: "",
                openingTemplate: "",
                noteTemplate: "",
                carryMode: "off",
                carryFileTypes: ["image", "file"],
                carryMaxFiles: 10,
              }}
              setCrossInboxCase={noop}
              sendImage={{ allowedHosts: "" }}
              setSendImage={noop}
              resolveConversation={{ assignLabels: [] }}
              setResolveConversation={noop}
              conversationPriority={{ instructions: "", allowed: [] }}
              setConversationPriority={noop}
              setCustomAttributeInstructions={noop}
              labelInstructions=""
              protectedLabels=""
              setProtectedLabels={noop}
              allowedLabels=""
              setAllowedLabels={noop}
              outsideAllowedLabels="refuse"
              setOutsideAllowedLabels={noop}
              labelRemoval="any"
              setLabelRemoval={noop}
              writableAttributes={{ conversation: [], contact: [], task: [] }}
              setWritableAttributes={noop}
              setLabelInstructions={noop}
              updateKanbanTaskInstructions=""
              setUpdateKanbanTaskInstructions={noop}
              mcpTools={{}}
              setMcpTools={noop}
              mcpInstructions={{}}
              setMcpInstructions={noop}
              mcpCollapsed={{}}
              setMcpCollapsed={noop}
              integrationCollapsed={{}}
              setIntegrationCollapsed={noop}
            />
          </ToastProvider>
        </AuthProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

async function section(): Promise<HTMLElement> {
  await screen.findAllByText("HTTP tools");
  const el = document.getElementById("tools-tables");
  if (!el) throw new Error("no Tables section");
  return el;
}

test("a table is granted and revoked by its card, which says what would not work", async () => {
  const emitted: unknown[][] = [];
  renderEditor({ grants: [grant("2")], onChange: (g) => emitted.push(g) });
  const el = await section();
  const text = el.textContent ?? "";
  expect(text.includes("Rows: 1,200")).toBe(true);
  expect(text.includes("No rows")).toBe(true);
  expect(text.includes("Off: the agent will not see this table.")).toBe(true);
  expect(text.includes("Every column is hidden from agents")).toBe(true);
  expect(text.includes("tables are on")).toBe(false);
  fireEvent.click(within(el).getByText("Prices"));
  fireEvent.click(within(el).getByText("Empty"));
  expect(emitted).toEqual([[grant("2"), grant("1")], []]);
});

test("past five tables the section says what each one costs", async () => {
  renderEditor({ grants: ["1", "2", "3", "4", "5", "6"].map(grant) });
  const text = (await section()).textContent ?? "";
  expect(text.includes("6 tables are on.")).toBe(true);
});

test("a table created here is granted to the agent", async () => {
  const emitted: unknown[][] = [];
  let refetched = 0;
  globalThis.fetch = (async (_: unknown, init?: RequestInit) =>
    new Response(
      JSON.stringify(
        init?.method === "POST"
          ? { table: { ...table("9", "Fees"), columns: [] } }
          : {},
      ),
      { headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;
  renderEditor({
    onChange: (g) => emitted.push(g),
    onCatalogChange: () => {
      refetched++;
    },
  });
  fireEvent.click(
    within(await section()).getByRole("button", { name: /^new$/i }),
  );
  fireEvent.change(await screen.findByLabelText(/^Name/), {
    target: { value: "Fees" },
  });
  fireEvent.change(screen.getByLabelText("Column name"), {
    target: { value: "Area" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  await waitFor(() => expect(emitted).toEqual([[grant("9")]]));
  expect(refetched).toBe(1);
});

test("a table still opening does not take over the new one being written", async () => {
  let give = (_: Response) => {};
  const answer = new Promise<Response>((resolve) => {
    give = resolve;
  });
  globalThis.fetch = (async (input: unknown) =>
    String(input).endsWith("/data-tables/1")
      ? answer
      : Response.json({})) as unknown as typeof fetch;
  renderEditor();
  const el = await section();
  fireEvent.click(
    within(el).getAllByRole("button", { name: /^edit/i })[0] as HTMLElement,
  );
  fireEvent.click(within(el).getByRole("button", { name: /^new$/i }));
  fireEvent.change(await screen.findByLabelText(/^Name/), {
    target: { value: "Fees" },
  });
  await act(async () =>
    give(Response.json({ table: { ...table("1", "Prices"), columns: [] } })),
  );
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByText("Edit table")).toBeNull();
  expect(within(dialog).queryByText("New table") !== null).toBe(true);
  const name = screen.getByLabelText(/^Name/) as HTMLInputElement;
  expect(name.value).toBe("Fees");
});
