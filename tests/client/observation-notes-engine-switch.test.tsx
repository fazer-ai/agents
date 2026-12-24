/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  editTab,
  lastSavedSettings,
  renderEditor,
  stubEditorApi,
} from "../utils/agent-editor";

// An agent that looks only when asked in a note, and the engine that answers no note: neither choice
// changes the other without the operator picking it.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const DECISIONS = {
  provider: "typesafe",
  credentialRef: "vault:1",
  questions: [{ name: "q", type: "yes_no", instructions: "?" }],
  rules: [],
};
const watcher = (monitoring: Record<string, unknown>) =>
  stubEditorApi({
    mode: "monitoring",
    settings: { monitoring: { decisions: DECISIONS, ...monitoring } },
  });

const goTo = async (tab: string) => {
  fireEvent.click(screen.getByRole("tab", { name: tab }));
  await screen.findByRole("tab", { name: tab, selected: true });
};
const save = () =>
  screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
const pick = async (engine: "llm" | "decisions") => {
  const card = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      `[data-testid="engine-${engine}"]`,
    );
    if (!el) throw new Error("the engine cards are not there yet");
    return el;
  });
  fireEvent.click(card);
};
const analysis = () =>
  screen.getByLabelText("When to classify") as HTMLSelectElement;
const monitoringSaved = (stub: ReturnType<typeof watcher>) =>
  lastSavedSettings(stub)?.monitoring as Record<string, unknown> | undefined;
const missing = () =>
  document.querySelector('[data-testid="engine-missing"]')?.textContent ?? "";

describe("notes only and the engine", () => {
  test("switching to questions and rules asks when to look, and saves nothing until it is chosen", async () => {
    const stub = watcher({
      engine: "llm",
      analysis: "notes_only",
      notes: { trigger: "prefix", prefix: "/ra" },
    });
    await renderEditor(stub, "general");
    await pick("decisions");
    editTab("general");
    await waitFor(() =>
      expect(missing()).toContain("choose when it looks at the conversation"),
    );
    fireEvent.click(save());
    await screen.findByRole("tab", { name: "Behavior", selected: true });
    expect(stub.writes.length).toBe(0);
    expect(analysis().value).toBe("");
    expect(analysis().getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(analysis(), { target: { value: "on_resolve" } });
    fireEvent.click(save());
    await waitFor(() =>
      expect(monitoringSaved(stub)).toMatchObject({
        engine: "decisions",
        analysis: "on_resolve",
      }),
    );
  });

  test("notes only picked and then left under the stored engine is asked about too", async () => {
    const stub = watcher({ engine: "decisions", analysis: "on_resolve" });
    await renderEditor(stub, "general");
    await pick("llm");
    await goTo("Behavior");
    fireEvent.change(analysis(), { target: { value: "notes_only" } });
    await goTo("General");
    await pick("decisions");
    fireEvent.click(screen.getByRole("button", { name: "Open Behavior" }));
    await screen.findByRole("tab", { name: "Behavior", selected: true });
    fireEvent.click(save());
    await waitFor(() =>
      expect(analysis().getAttribute("aria-invalid")).toBe("true"),
    );
    expect(stub.writes.length).toBe(0);
  });

  test("going back to the model leaves the choice and the prefix as they were", async () => {
    const stub = watcher({
      engine: "llm",
      analysis: "notes_only",
      notes: { trigger: "prefix", prefix: "/ra" },
    });
    await renderEditor(stub, "general");
    await pick("decisions");
    await waitFor(() => expect(save().disabled).toBe(false));
    await pick("llm");
    await waitFor(() => expect(save().disabled).toBe(true));
    await goTo("Behavior");
    expect(analysis().value).toBe("notes_only");
    expect((screen.getByLabelText("Prefix") as HTMLInputElement).value).toBe(
      "/ra",
    );
  });

  test("the model and notes only, chosen together, are saved together", async () => {
    const stub = watcher({ engine: "decisions", analysis: "on_resolve" });
    await renderEditor(stub, "general");
    await pick("llm");
    await goTo("Behavior");
    fireEvent.change(analysis(), { target: { value: "notes_only" } });
    fireEvent.click(save());
    await waitFor(() => expect(monitoringSaved(stub)).toBeDefined());
    expect(monitoringSaved(stub)).toMatchObject({
      engine: "llm",
      analysis: "notes_only",
      notes: { trigger: "all" },
    });
  });

  test("the hint under the choice describes the option chosen", async () => {
    const stub = watcher({ engine: "llm", analysis: "incremental" });
    await renderEditor(stub, "behavior");
    const hint = () =>
      document.getElementById(analysis().getAttribute("aria-describedby") ?? "")
        ?.textContent ?? "";
    expect(hint()).toContain("final pass when the conversation is resolved");
    const seen = [hint()];
    for (const value of ["on_resolve", "notes_only"]) {
      fireEvent.change(analysis(), { target: { value } });
      expect(hint()).not.toContain("final pass");
      seen.push(hint());
    }
    expect(new Set(seen).size).toBe(3);
  });
});
