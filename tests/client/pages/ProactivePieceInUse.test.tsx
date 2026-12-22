/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ComponentType, useEffect, useRef } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider, useModalController } from "@/client/components";
import { useProactiveInUse } from "@/client/hooks/useProactiveInUse";
import { CodeToolEditModal } from "@/client/pages/resources/CodeToolEditModal";
import { ToolEditModal } from "@/client/pages/resources/ToolEditModal";

// The proactive message's piece of the tool editors shows where the feature is in use
// (docs/ui.md): set up in the workspace, or read by the tool on the screen.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const SECTION = /^(Proactive message data|Dados da mensagem ativa)$/;

// `answer` stands for the workspace: in use, not in use, a failure, or no answer yet.
async function open(
  Modal: ComponentType<{ modal: never }>,
  answer: boolean | "error" | "pending",
) {
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String((input as Request).url ?? input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/proactive-messages/in-use")) {
      asked++;
      if (answer === "pending") return new Promise<Response>(() => {});
      if (answer === "error") return json({ error: "boom" }, 500);
      return json({ instance: {}, inUse: answer });
    }
    return json({ items: [], entries: [], instances: [] });
  }) as unknown as typeof fetch;
  function Harness() {
    const modal = useModalController<{ id?: string }>();
    const opened = useRef(false);
    useEffect(() => {
      if (opened.current) return;
      opened.current = true;
      modal.open({});
    }, [modal]);
    return <Modal modal={modal as never} />;
  }
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipProvider>
          <Harness />
        </TooltipProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(asked).toBe(1));
  // The answer's own state change, settled before anything is looked at.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function openMenu() {
  const [picker] = await screen.findAllByRole("button", {
    name: /^(Insert variable|Inserir variável)$/,
  });
  fireEvent.keyDown(picker as HTMLElement, { key: "Enter" });
  await screen.findByText("{{conversation_id}}");
}

function typeUrl(text: string) {
  fireEvent.change(screen.getByLabelText(/^(URL template|Template de URL)$/), {
    target: { value: text },
  });
}

test("the menu has the section where the workspace uses proactive messages", async () => {
  await open(ToolEditModal as never, true);
  await openMenu();
  expect(screen.queryByText(SECTION)).not.toBeNull();
});

test.each([[false], ["error"], ["pending"]] as const)(
  "the menu keeps the rest and has no such section when the answer is %p",
  async (answer) => {
    await open(ToolEditModal as never, answer);
    await openMenu();
    expect(screen.queryByText(SECTION)).toBeNull();
    expect(screen.queryByText("{{company_name}}")).not.toBeNull();
  },
);

test("a token typed by hand brings the section, whatever the workspace answers", async () => {
  await open(ToolEditModal as never, false);
  typeUrl("https://api.example.com/{{ proactive.order_id }}");
  await openMenu();
  expect(screen.queryByText(SECTION)).not.toBeNull();
});

async function offered(body: string, at: string): Promise<string[]> {
  const view = await waitFor(() => {
    const host = document.body.querySelector(".cm-editor") as HTMLElement;
    const found = host && EditorView.findFromDOM(host);
    if (!found) throw new Error("the code editor did not mount");
    return found;
  });
  await act(async () => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: body },
      selection: { anchor: body.indexOf(at) + at.length },
    });
  });
  startCompletion(view);
  await waitFor(() =>
    expect(currentCompletions(view.state).length).toBeGreaterThan(0),
  );
  return currentCompletions(view.state).map((c) => c.label);
}

test("the code editor suggests context.proactive only where it is in use", async () => {
  await open(CodeToolEditModal as never, false);
  const without = await offered("return context.;", "context.");
  expect(without).toContain("contact_id");
  expect(without).not.toContain("proactive");
  cleanup();
  await open(CodeToolEditModal as never, true);
  expect(await offered("return context.;", "context.")).toContain("proactive");
});

test("a body that reads the message's data is offered it, whatever the workspace answers", async () => {
  await open(CodeToolEditModal as never, false);
  const labels = await offered(
    "const id = context.proactive.order_id;\nreturn context.;",
    "return context.",
  );
  expect(labels).toContain("proactive");
});

test("the editor's popups are drawn on the dialog's layer, outside the field that would cut them", async () => {
  await open(CodeToolEditModal as never, true);
  await offered("return context.pro;", "context.pro");
  const popup = document.querySelector(".cm-tooltip-autocomplete");
  expect(popup?.closest("[role=dialog]")).not.toBeNull();
  expect(popup?.closest(".cm-editor")).toBeNull();
  expect(popup?.closest("[data-modal-box]")).toBeNull();
});

test("a dialog reopened starts hidden until the new answer arrives", async () => {
  const answers = [true, new Promise<never>(() => {})];
  globalThis.fetch = (async () => {
    const inUse = await answers.shift();
    return new Response(JSON.stringify({ instance: {}, inUse }), {
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const { result, rerender } = renderHook(
    ({ isOpen }) => useProactiveInUse({ isOpen }),
    { initialProps: { isOpen: true } },
  );
  await waitFor(() => expect(result.current).toBe(true));
  rerender({ isOpen: false });
  rerender({ isOpen: true });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(result.current).toBe(false);
});
