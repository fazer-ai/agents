import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  lastSavedSettings,
  renderEditor,
  stubEditorApi,
} from "../utils/agent-editor";

// The readReceipt block through the editor: nothing stored loads as today's behaviour, the pick says
// what it does, it is what the save writes, and the next load reads it back.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const field = () =>
  screen.getByLabelText("Mark messages as read") as HTMLSelectElement;
const section = () => document.getElementById("readReceipt") as HTMLElement;

test("an agent with no block loads as the default, and the pick is saved and read back", async () => {
  const stub = stubEditorApi({ settings: {} });
  await renderEditor(stub, "behavior");
  expect(field().value).toBe("on_read");
  expect([...field().options].map((o) => [o.value, o.text])).toEqual([
    ["on_read", "When the agent reads the message (default)"],
    ["on_typing", "When the agent starts typing"],
    ["never", "Never"],
  ]);
  expect(section().textContent).toContain("ends up not answering");
  fireEvent.change(field(), { target: { value: "never" } });
  expect(section().textContent).toContain("The agent marks nothing as read.");
  expect(section().textContent).toContain("so it is not shown");
  fireEvent.change(field(), { target: { value: "on_typing" } });
  expect(section().textContent).toContain("the messages stay unread");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(lastSavedSettings(stub)?.readReceipt).toEqual({ mode: "on_typing" }),
  );
  cleanup();
  await renderEditor(stub, "behavior");
  expect(field().value).toBe("on_typing");
});

test("a monitoring agent, which marks nothing, is not offered it", async () => {
  await renderEditor(
    stubEditorApi({ mode: "monitoring", settings: {} }),
    "behavior",
  );
  expect(section().className.split(/\s+/)).toContain("hidden");
});
