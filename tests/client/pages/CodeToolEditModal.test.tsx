/// <reference lib="dom" />

import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { completionStatus, startCompletion } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import * as acorn from "acorn";
import { ToastProvider } from "@/client/components";
import { isMacLike, scopeKeyLabel } from "@/client/components/CodeEditor";
import { useModalController } from "@/client/components/Modal";
import i18n from "@/client/lib/i18n";
import enLocale from "@/client/locales/en.json";
import ptLocale from "@/client/locales/pt-BR.json";
import {
  type CodeTool,
  CodeToolEditModal,
  formFromCodeTool,
  payloadOfCodeTool,
  starterCode,
} from "@/client/pages/resources/CodeToolEditModal";
import { until } from "@/tests/utils/poll";

// The dominant pattern in this suite: pure-function tests over the exported form helpers, plus one
// happy-dom render that proves the load-bearing UI rule — an invalid body warns but never disables
// Save (invalid code is SAVED and fails at call time, as the operator's failure).

afterEach(cleanup);

// The body is CodeMirror, not a `<textarea>`, so `fireEvent.change` has nothing to change.
// `EditorView.findFromDOM` is CodeMirror's own way to reach the view that owns a node, so the test
// drives the REAL editor and its onChange, which keeps these tests about the modal.
function setCode(text: string) {
  const host = document.body.querySelector(".cm-editor") as HTMLElement;
  const view = EditorView.findFromDOM(host);
  if (!view) throw new Error("the code editor did not mount");
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
  });
}

// The one textarea left in the form.
function descriptionField(): HTMLTextAreaElement {
  return document.body.querySelector("textarea") as HTMLTextAreaElement;
}

function codeTool(over: Partial<CodeTool> = {}): CodeTool {
  return {
    id: "1",
    name: "lookup_cpf",
    label: "Look up CPF",
    description: "Check whether a CPF is valid.",
    inputSchema: { cpf: { type: "string", required: true } },
    code: "return { ok: true };",
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  } as unknown as CodeTool;
}

describe("formFromCodeTool", () => {
  test("maps the stored tool into the form, schema into AI-field rows", () => {
    const form = formFromCodeTool(codeTool());
    expect(form.label).toBe("Look up CPF");
    expect(form.description).toBe("Check whether a CPF is valid.");
    expect(form.code).toBe("return { ok: true };");
    expect(form.aiFields.map((f) => f.name)).toEqual(["cpf"]);
    expect(form.aiFields[0]?.type).toBe("string");
    expect(form.aiFields[0]?.required).toBe(true);
  });

  test("a tool with no schema has no argument rows", () => {
    const form = formFromCodeTool(codeTool({ inputSchema: {} }));
    expect(form.aiFields).toEqual([]);
  });
});

describe("payloadOfCodeTool", () => {
  test("derives the identifier from the label and trims the copy fields", () => {
    const form = {
      ...formFromCodeTool(codeTool()),
      label: "  Buscar CPF/CNPJ  ",
      description: "  a description  ",
    };
    const payload = payloadOfCodeTool(form);
    // The model-facing identifier is always derived from the display name (single source of truth).
    expect(payload.name).toBe("buscar_cpf_cnpj");
    expect(payload.label).toBe("Buscar CPF/CNPJ");
    expect(payload.description).toBe("a description");
  });

  test("the input schema is the AI-fields panel's object, not the raw rows", () => {
    const payload = payloadOfCodeTool(formFromCodeTool(codeTool()));
    expect(payload.inputSchema).toEqual({
      cpf: { type: "string", required: true },
    });
  });

  test("two rows that trim to one name collapse to the last, like an HTTP tool", () => {
    const form = {
      ...formFromCodeTool(codeTool({ inputSchema: {} })),
      aiFields: [
        {
          _id: "a",
          name: "qty",
          type: "integer" as const,
          required: true,
          description: "first",
          enumValues: [] as string[],
          itemType: "string" as const,
        },
        {
          _id: "b",
          name: "  qty  ",
          type: "string" as const,
          required: false,
          description: "second",
          enumValues: [] as string[],
          itemType: "string" as const,
        },
      ],
    };
    const schema = payloadOfCodeTool(form).inputSchema as Record<
      string,
      unknown
    >;
    expect(Object.keys(schema)).toEqual(["qty"]);
    expect(schema.qty).toEqual({ type: "string", description: "second" });
  });

  test("a field the operator named `__proto__` reaches the server, which is what refuses it", () => {
    // On an ordinary object the assignment hits the prototype setter and the field vanishes from
    // the payload: the tool would then SAVE, with the editor still showing an argument the model is
    // never offered. Kept as an own key, the server answers 422 on `inputSchema` and the operator
    // reads why.
    const form = {
      ...formFromCodeTool(codeTool()),
      aiFields: [
        {
          _id: "a",
          name: "__proto__",
          type: "string" as const,
          required: false,
          description: "",
          enumValues: [] as string[],
          itemType: "string" as const,
        },
      ],
    };
    const schema = payloadOfCodeTool(form).inputSchema as Record<
      string,
      unknown
    >;
    expect(Object.getOwnPropertyNames(schema)).toEqual(["__proto__"]);
    // ...and it survives the trip to the wire, which is where the refusal happens.
    expect(
      Object.getOwnPropertyNames(JSON.parse(JSON.stringify(schema))),
    ).toEqual(["__proto__"]);
  });

  test("round-trips a stored tool back to a payload the create accepts", () => {
    const payload = payloadOfCodeTool(formFromCodeTool(codeTool()));
    expect(payload.name).toBe("look_up_cpf");
    expect(payload.code).toBe("return { ok: true };");
  });

  // `enabled` is absent from BOTH, and that is asserted rather than left implicit: this form has no
  // switch for it (the grant is the control, as on the HTTP tool), so carrying the value it read
  // would let a save that never touched the field revert an `enabled: false` written over MCP while
  // the modal sat open. A future hand adding the field back to either one is the bug this catches.
  test("neither the form nor the payload carries `enabled`", () => {
    const form = formFromCodeTool(codeTool({ enabled: false }));
    expect(Object.hasOwn(form, "enabled")).toBe(false);
    expect(Object.hasOwn(payloadOfCodeTool(form), "enabled")).toBe(false);
  });
});

// The one DOM rule the pure tests cannot hold: the syntax warning is advisory, so Save stays enabled
// even while the body does not parse. Every assertion is reduced to a primitive before `expect`;
// never `expect` a DOM node (the runner hangs).
function Harness() {
  const modal = useModalController<{ id?: string }>();
  return (
    <ToastProvider>
      <button type="button" onClick={() => modal.open({})}>
        open
      </button>
      <CodeToolEditModal modal={modal} />
    </ToastProvider>
  );
}

test("an invalid body warns but leaves Save enabled", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByText("open"));

  // Radix portals the dialog to document.body, so query there, not the render container.
  const input = document.body.querySelector("input") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Look up CPF" } });

  fireEvent.change(descriptionField(), { target: { value: "a description" } });
  // Does not parse: an unfinished expression.
  setCode("return input.cpf.");

  // The warning is debounced (300 ms) then computed by the same acorn check the server runs.
  await screen.findByText(/Line \d+, column \d+:/, {}, { timeout: 2000 });

  // Save is still enabled: an invalid body is saved and fails at call time, never refused here.
  const save = screen.getByText("Save").closest("button");
  expect(save?.hasAttribute("disabled")).toBe(false);
});

test("a body with two problems shows both", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByText("open"));
  setCode("console.log(context.proactive[input.key]);");
  await screen.findByText(/never returns/, {}, { timeout: 2000 });
  expect(screen.queryAllByText(/Line 1: name the field/).length).toBe(1);
});

// Escape is how a suggestion is dismissed, and it is also how this dialog closes. Radix hears the
// press first (capture phase on `document`), so without the claim in escapeClaim.ts the key that
// puts the popup away would also ask whether to throw the body out.
test("Escape dismisses the suggestion without offering to discard the body", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByText("open"));

  const input = document.body.querySelector("input") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Look up CPF" } });
  fireEvent.change(descriptionField(), { target: { value: "a description" } });
  // Dirty, so the dialog would ask before closing: that prompt is exactly what must not appear.
  setCode("return context.");

  const host = document.body.querySelector(".cm-editor") as HTMLElement;
  const view = EditorView.findFromDOM(host) as EditorView;
  const content = host.querySelector(".cm-content") as HTMLElement;
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  startCompletion(view);
  await waitFor(() => expect(completionStatus(view.state)).toBe("active"));

  content.dispatchEvent(
    // NOTE: `cancelable`, as a real keydown is: the claim works by `preventDefault`, which Radix
    // reads back (react-dismissable-layer), and on a non-cancelable event it does nothing.
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await waitFor(() => expect(completionStatus(view.state)).not.toBe("active"));
  expect(document.body.textContent).not.toContain("Discard changes?");
  // And the body the operator was writing is still there.
  expect(view.state.doc.toString()).toBe("return context.");

  // With nothing open, Escape belongs to the dialog again, which is the half a blanket fix breaks.
  content.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await waitFor(() =>
    expect(document.body.textContent).toContain("Discard changes?"),
  );
});

// Open a tool, touch nothing, press Escape: no "discard changes?" prompt. A body stored with CRLF
// (saved over MCP from a Windows client, or imported) cannot survive CodeMirror, which normalizes
// line endings on the way in, and that normalization must not come back through `onChange` as if
// the operator had typed it.
test("a tool stored with CRLF opens clean, and closes without asking", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      !/\/code-tools\/1(\?|$)/.test(href) ||
      (init?.method ?? "GET").toUpperCase() !== "GET"
    ) {
      return realFetch(input as RequestInfo, init);
    }
    return new Response(
      JSON.stringify({
        tool: codeTool({ code: "const a = 1;\r\nreturn a;" }),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-1"));
    await waitFor(() =>
      expect(!!document.body.querySelector(".cm-editor")).toBe(true),
    );
    const view = EditorView.findFromDOM(
      document.body.querySelector(".cm-editor") as HTMLElement,
    ) as EditorView;
    // The document is LF, which is CodeMirror's doing and not something to fight.
    await waitFor(() =>
      expect(view.state.doc.toString()).toBe("const a = 1;\nreturn a;"),
    );
    // Nothing was typed, so nothing is dirty: Escape closes instead of asking.
    (document.body.querySelector(".cm-content") as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await waitFor(() =>
      expect(!!document.body.querySelector(".cm-editor")).toBe(false),
    );
    expect(document.body.textContent).not.toContain("Discard changes?");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a body with no return warns without disabling Save", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByText("open"));

  const input = document.body.querySelector("input") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "No return" } });
  fireEvent.change(descriptionField(), { target: { value: "a description" } });
  setCode("const x = 1;");

  await waitFor(
    () =>
      expect(screen.queryByText(/never returns a value/) !== null).toBe(true),
    { timeout: 2000 },
  );
  const save = screen.getByText("Save").closest("button");
  expect(save?.hasAttribute("disabled")).toBe(false);
});

// The other DOM rule: an answer belongs to the opening that asked for it. The GET outlives the
// dialog, so closing while it is out and reopening on another tool would otherwise let the first
// answer fill the second form, and Save would then patch the new id with the old tool's contents.
// `fetch` is intercepted rather than the api module: `mock.module` is process-global and tears down
// mocks other files installed (the note in document-starters-race.test.tsx).
function TwoToolsHarness() {
  const modal = useModalController<{ id?: string }>();
  return (
    <ToastProvider>
      <button type="button" onClick={() => modal.open({ id: "1" })}>
        open-1
      </button>
      <button type="button" onClick={() => modal.open({})}>
        open-new
      </button>
      <button type="button" onClick={() => modal.close()}>
        close-it
      </button>
      <CodeToolEditModal modal={modal} />
    </ToastProvider>
  );
}

test("an answer for the previous opening never fills the current form", async () => {
  const realFetch = globalThis.fetch;
  const gates: Record<string, () => void> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const m = /\/code-tools\/(\d+)/.exec(href);
    if (!m || (init?.method ?? "GET").toUpperCase() !== "GET") {
      return realFetch(input as RequestInfo, init);
    }
    const id = m[1] as string;
    await new Promise<void>((r) => {
      gates[id] = r;
    });
    return new Response(
      JSON.stringify({
        tool: codeTool({ id, label: `Tool ${id}`, name: `tool_${id}` }),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-1"));
    await waitFor(() => expect(typeof gates["1"]).toBe("function"));
    fireEvent.click(screen.getByText("close-it"));
    // Reopened for CREATE, which is the reopening where the stale answer is visible: an edit shows
    // its own skeleton until it loads, while this form is on screen and empty.
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() =>
      expect(document.body.querySelectorAll("input").length > 0).toBe(true),
    );
    const label = () =>
      ([...document.body.querySelectorAll("input")][0] as HTMLInputElement)
        ?.value ?? "";
    fireEvent.change(
      [...document.body.querySelectorAll("input")][0] as HTMLInputElement,
      { target: { value: "Novo" } },
    );
    // The first tool answers now, for a dialog that is gone.
    gates["1"]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(label()).toBe("Novo");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a save the server warned about says so in the toast, not only under the field", async () => {
  // The dialog closes on save and the next opening clears the warning state, so an operator who
  // saved before the 300 ms debounce drew anything would otherwise read a plain "saved" about a
  // body that will fail when the agent calls it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      href.includes("/code-tools") &&
      (init?.method ?? "GET").toUpperCase() === "POST"
    ) {
      return new Response(
        JSON.stringify({
          tool: codeTool(),
          warnings: [
            { kind: "syntax", line: 1, column: 17, message: "expecting name" },
            { kind: "proactiveRead", line: 2 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    render(<Harness />);
    fireEvent.click(screen.getByText("open"));
    const label = document.body.querySelector("input") as HTMLInputElement;
    fireEvent.change(label, { target: { value: "Look up CPF" } });
    const description = descriptionField();
    fireEvent.change(description, { target: { value: "a description" } });
    // Saved immediately, before the debounced check has drawn anything.
    setCode("return input.cpf.");
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);
    await waitFor(() =>
      expect(
        screen.queryAllByText(/Line 1, column 17.*Line 2: name the field/)
          .length > 0 && screen.queryAllByText(/saved/i).length > 0,
      ).toBe(true),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("reopening a tool whose body does not parse warns again, without an edit", async () => {
  // The opening clears the warnings, and reopening the same tool leaves the body identical,
  // so an effect keyed only on the text does not rerun and a broken body looks clean until typed
  // in.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (/\/code-tools\/\d+/.test(href)) {
      return new Response(
        JSON.stringify({ tool: codeTool({ code: "return input.cpf." }) }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-1"));
    await screen.findByText(/Line \d+, column \d+:/, {}, { timeout: 2000 });
    fireEvent.click(screen.getByText("close-it"));
    fireEvent.click(screen.getByText("open-1"));
    await screen.findByText(/Line \d+, column \d+:/, {}, { timeout: 2000 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a save that lands after the dialog was dismissed does not close the next one", async () => {
  // Only Cancel is disabled while saving, so Esc/outside/X still dismiss: the continuation would
  // otherwise close the dialog the operator had just reopened (docs/modals.md).
  const realFetch = globalThis.fetch;
  let release = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      href.includes("/code-tools") &&
      (init?.method ?? "GET").toUpperCase() === "POST"
    ) {
      await new Promise<void>((r) => {
        release = r;
      });
      return new Response(JSON.stringify({ tool: codeTool(), warnings: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() =>
      expect(document.body.querySelectorAll("input").length > 0).toBe(true),
    );
    const fill = () => {
      const label = document.body.querySelector("input") as HTMLInputElement;
      fireEvent.change(label, { target: { value: "Look up CPF" } });
      fireEvent.change(descriptionField(), {
        target: { value: "a description" },
      });
      setCode("return 1");
    };
    fill();
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);
    await waitFor(() => expect(typeof release).toBe("function"));
    // Dismissed while the save is out, then reopened for another new tool.
    fireEvent.click(screen.getByText("close-it"));
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() =>
      expect(document.body.querySelectorAll("input").length > 0).toBe(true),
    );
    fill();
    release();
    await new Promise((r) => setTimeout(r, 30));
    // The second dialog is still on screen, with what the operator typed into it.
    const label = document.body.querySelector("input") as HTMLInputElement;
    expect(label?.value).toBe("Look up CPF");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a save that FAILS after the dialog was dismissed does not mark the next one", async () => {
  // A refusal that arrives for a dialog that is gone has nowhere to land, and would put the
  // previous tool's error on the form now open. This drives the RESPONSE branch (the client returns
  // a transport failure as `error` rather than throwing), and the `catch` beside it carries
  // the same guard for the exceptions the client does not convert.
  const realFetch = globalThis.fetch;
  let fail = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      href.includes("/code-tools") &&
      (init?.method ?? "GET").toUpperCase() === "POST"
    ) {
      await new Promise<void>((r) => {
        fail = r;
      });
      throw new Error("network is down");
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() =>
      expect(document.body.querySelectorAll("input").length > 0).toBe(true),
    );
    const fill = () => {
      fireEvent.change(
        document.body.querySelector("input") as HTMLInputElement,
        {
          target: { value: "Look up CPF" },
        },
      );
      fireEvent.change(descriptionField(), {
        target: { value: "a description" },
      });
      setCode("return 1");
    };
    fill();
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);
    fireEvent.click(screen.getByText("close-it"));
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() =>
      expect(document.body.querySelectorAll("input").length > 0).toBe(true),
    );
    fail();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryAllByText(/Could not save/i).length).toBe(0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// This component stays mounted on the Tools page and the agent editor, and the empty form starts
// with the starter body, so an ungated effect downloads the parser chunk and parses a body nobody is
// editing, on every visit to either page. Asked of the parser itself: closed, it is never called;
// opened, it is.
test("the parser only runs while the dialog is open", async () => {
  const parse = spyOn(acorn, "parse");
  jest.useFakeTimers();
  try {
    render(<TwoToolsHarness />);
    act(() => jest.advanceTimersByTime(1_000));
    await act(async () => {});
    const whileClosed = parse.mock.calls.length;
    fireEvent.click(screen.getByText("open-new"));
    act(() => jest.advanceTimersByTime(1_000));
    jest.useRealTimers();
    await waitFor(() => expect(parse.mock.calls.length).toBeGreaterThan(0));
    expect(whileClosed).toBe(0);
  } finally {
    jest.useRealTimers();
    parse.mockRestore();
  }
});

// NO WAY OUT WHILE THE SAVE IS IN FLIGHT (docs/modals.md): dismissing mid-request and reopening
// offers a second Save for a write already on its way. Asked of the dialog: Escape on an unedited
// stored tool whose save is out leaves it open.
// Edited or not: on an edited form the dismissal would otherwise open the discard prompt, whose
// "Discard" closes the dialog with the PATCH still on its way.
test.each([
  ["unedited", false],
  ["edited", true],
])("a save in flight cannot be dismissed, %s", async (_, edited) => {
  const realFetch = globalThis.fetch;
  const held: Array<() => void> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (href.includes("/code-tools") && method !== "GET") {
      await new Promise<void>((r) => held.push(r));
      return new Response(JSON.stringify({ tool: codeTool(), warnings: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/code-tools\/\d+/.test(href)) {
      return new Response(JSON.stringify({ tool: codeTool() }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-1"));
    await screen.findByDisplayValue("Look up CPF");
    if (edited) {
      fireEvent.change(descriptionField(), {
        target: { value: "an edited description" },
      });
    }
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);
    await waitFor(() => expect(held.length).toBe(1));
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await act(async () => {});
    expect(screen.queryAllByText("Edit code tool").length).toBe(1);
    expect(screen.queryByText("Discard changes?")).toBeNull();
    held[0]?.();
  } finally {
    globalThis.fetch = realFetch;
  }
});

// A save's `finally` belongs to its own opening. Asked through two saves held at once: the first is
// left behind by a programmatic close, the second is made in the next opening, and the first answers
// while the second is still out. Its `finally` must not clear the flag the second one set, or the
// open dialog would offer Cancel with a write still on its way. The dismissal half is the test above.
test("a save that answers after its dialog was reopened leaves the new save in flight", async () => {
  const realFetch = globalThis.fetch;
  const held: Array<() => void> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (
      href.includes("/code-tools") &&
      (init?.method ?? "GET").toUpperCase() === "POST"
    ) {
      await new Promise<void>((r) => held.push(r));
      return new Response(JSON.stringify({ tool: codeTool(), warnings: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const cancelDisabled = () =>
    screen.getByText("Cancel").closest("button")?.hasAttribute("disabled");
  const fillAndSave = () => {
    fireEvent.change(document.body.querySelector("input") as HTMLElement, {
      target: { value: "Look up CPF" },
    });
    fireEvent.change(descriptionField(), {
      target: { value: "a description" },
    });
    setCode("return 1");
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);
  };
  try {
    render(<TwoToolsHarness />);
    fireEvent.click(screen.getByText("open-new"));
    fillAndSave();
    await waitFor(() => expect(held.length).toBe(1));
    fireEvent.click(screen.getByText("close-it"));
    fireEvent.click(screen.getByText("open-new"));
    await waitFor(() => expect(cancelDisabled()).toBe(false));
    fillAndSave();
    await waitFor(() => expect(held.length).toBe(2));
    expect(cancelDisabled()).toBe(true);

    await act(async () => {
      held[0]?.();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(cancelDisabled()).toBe(true);
    expect(screen.queryAllByText("New code tool").length).toBe(1);

    await act(async () => {
      held[1]?.();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryAllByText("New code tool").length).toBe(0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// The starter body's comment is the first console text an author of a code tool reads, so it
// follows the console's language like every label around it. The `return` line does not: that is
// the language's own word.
test("the starter body speaks the console's language, and its code does not", async () => {
  const en = starterCode(i18n.t);
  expect(en).toContain("return { ok: true };");
  await i18n.changeLanguage("pt-BR");
  const pt = starterCode(i18n.t);
  await i18n.changeLanguage("en");
  // The comment moved.
  expect(pt).not.toBe(en);
  expect(pt.split("\n")[0]).not.toBe(en.split("\n")[0]);
  // The code did not.
  expect(pt).toContain("return { ok: true };");
  // The prose is a comment, so an untranslated line cannot hide as code.
  for (const body of [en, pt]) {
    expect(body.split("\n")[0]?.startsWith("// ")).toBe(true);
  }
});

// Two lines, and the first names the key that opens the list, the one thing the editor cannot teach
// by itself (why that key: docs/ui.md, The code tool editor). `Mod-i` has two names, and printing
// the wrong one names a key that does nothing, so the line names the current platform's name and
// NOT the other, in both catalogs.
test("the starter body is two lines, and names the platform's key", () => {
  for (const lang of ["en", "pt-BR"] as const) {
    const body = starterCode(i18n.getFixedT(lang));
    const lines = body.trimEnd().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[1]).toBe("return { ok: true };");
    expect(lines[0]).toContain(scopeKeyLabel());
    const other = scopeKeyLabel() === "Ctrl+I" ? "\u2318I" : "Ctrl+I";
    expect(lines[0]).not.toContain(other);
    // NOTE: and never the keys that do not reach the editor on some platform.
    expect(/Ctrl-Space|Alt-i|Alt-`/.test(lines[0] ?? "")).toBe(false);
  }
});

// `code-tools-locale-defaults` compares each `t()` default against the English catalog, so a chord
// hard-coded in BOTH agrees with itself and passes. Hence a sweep over the class: nothing the
// operator reads may spell a chord, since the key has two names and only `scopeKeyLabel` knows
// which.
test("no codeTools string spells a hotkey, they interpolate it", () => {
  const CHORD = /Ctrl-|Cmd-|Alt-|\u2318|\u2325|Ctrl\+|Shift\+/;
  const flat: Array<[string, string]> = [];
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string") return void flat.push([path, node]);
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node))
      walk(v, path ? `${path}.${k}` : k);
  };
  for (const [lang, cat] of [
    ["en", enLocale.codeTools],
    ["pt-BR", ptLocale.codeTools],
  ] as const) {
    walk(cat, lang);
  }
  expect(flat.filter(([, v]) => CHORD.test(v)).map(([k]) => k)).toEqual([]);
  // And the two that talk about it do interpolate, in both catalogs, or the sweep above would pass
  // on a text that simply stopped mentioning the key at all.
  for (const cat of [enLocale.codeTools, ptLocale.codeTools]) {
    expect(cat.starterHint).toContain("{{hotkey}}");
    expect(cat.codeHelp).toContain("{{hotkey}}");
  }
});

// Both names exist, each is the whole hint on its own platform, and each follows ITS platform's
// typography rather than CodeMirror's: Apple joins modifiers symbolically (⌘I, not ⌘+I or Cmd-I),
// Microsoft spells them and joins with a plus (Ctrl+I, not Ctrl-I). `Mod-i` names the binding and
// is never shown.
test("the key is named per platform, in that platform's notation", () => {
  expect(scopeKeyLabel(true)).toBe("\u2318I");
  expect(scopeKeyLabel(false)).toBe("Ctrl+I");
});

// Which platform gets which name is CodeMirror's decision, taken from `browser.mac`, which is not
// exported: `isMacLike` mirrors it and the cases below are the ones a `platform` test alone gets
// wrong. An iPhone with a hardware keyboard reports `iPhone` and would have been called a PC, and
// an iPad reports `MacIntel` and is Mac-like for a second reason. Both chords are bound, so a
// disagreement here costs the NAME rather than the key, which is why this is a table and not a
// runtime guard.
test("the mirror of CodeMirror's platform rule, at the edges", () => {
  // Not `Partial<Navigator>`: this lib types `platform` as a union of a few literals, and the whole
  // point of the table is the strings a real device reports.
  type NavFacts = {
    vendor?: string;
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
  };
  const nav = (over: NavFacts) =>
    ({
      vendor: "",
      userAgent: "",
      platform: "",
      maxTouchPoints: 0,
      ...over,
    }) as unknown as Navigator;
  const rows: Array<[string, NavFacts, boolean]> = [
    ["a Mac", { platform: "MacIntel" }, true],
    [
      "an iPhone, which reports its own platform and no Mac",
      {
        vendor: "Apple Computer, Inc.",
        userAgent: "… Mobile/15E148 Safari/604.1",
        platform: "iPhone",
      },
      true,
    ],
    [
      "an iPad on iPadOS, which reports MacIntel and many touch points",
      {
        vendor: "Apple Computer, Inc.",
        platform: "MacIntel",
        maxTouchPoints: 5,
      },
      true,
    ],
    ["Windows", { platform: "Win32" }, false],
    ["Linux", { platform: "Linux x86_64" }, false],
    // Touch alone is not Apple: a Windows laptop with a touchscreen reports plenty of points.
    ["a touchscreen PC", { platform: "Win32", maxTouchPoints: 10 }, false],
  ];
  for (const [name, over, want] of rows) {
    expect([name, isMacLike(nav(over))]).toEqual([name, want]);
  }
  expect(isMacLike(undefined)).toBe(false);
});

// A save whose dialog closed under it: the operator cannot dismiss it while the request is out ("a save
// in flight cannot be dismissed"), so the close is the page's own, and the answer arrives after. The next opening is a
// fresh form, so Cancel works there.
test("a save closed mid-flight leaves the next opening able to cancel", async () => {
  const realFetch = globalThis.fetch;
  let answer: (r: Response) => void = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (
      href.includes("/code-tools") &&
      (init?.method ?? "GET").toUpperCase() === "POST"
    ) {
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  try {
    let abandonedSaved = false;
    function SavedHarness() {
      const modal = useModalController<{ id?: string }>();
      return (
        <ToastProvider>
          <button type="button" onClick={() => modal.open({})}>
            open
          </button>
          <button type="button" onClick={() => modal.close()}>
            close-it
          </button>
          <CodeToolEditModal
            modal={modal}
            onSaved={() => {
              abandonedSaved = true;
            }}
          />
        </ToastProvider>
      );
    }
    render(<SavedHarness />);
    fireEvent.click(screen.getByText("open"));
    const label = document.body.querySelector("input") as HTMLInputElement;
    fireEvent.change(label, { target: { value: "Look up CPF" } });
    fireEvent.change(descriptionField(), {
      target: { value: "a description" },
    });
    setCode("return input.cpf;");
    fireEvent.click(screen.getByText("Save").closest("button") as HTMLElement);

    fireEvent.click(screen.getByText("close-it"));
    await waitFor(() =>
      expect(document.body.textContent?.includes("Look up CPF")).toBe(false),
    );

    await act(async () => {
      answer(
        new Response(JSON.stringify({ tool: codeTool(), warnings: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await until("the abandoned save to answer", () => abandonedSaved);
    });

    fireEvent.click(screen.getByText("open"));
    const cancel = await screen.findByText("Cancel");
    expect(cancel.closest("button")?.hasAttribute("disabled")).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
