/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  NATIVE_CATALOG,
  renderEditor,
  stubEditorApi,
} from "../utils/agent-editor";

// A rule that runs a tool the agent is not granted decides and never acts. A rename can leave one
// there (an earlier upgrade put every rule on the first row it renamed), so the editor's warnings say
// which tool, whatever tab is open, and the button opens the rules.
//
// Assertions reduce to strings or booleans before `expect`: a failing expectation that holds a DOM
// node serializes a cyclic happy-dom tree and stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const SETTINGS = {
  monitoring: {
    engine: "decisions",
    decisions: {
      provider: "typesafe",
      credentialRef: "",
      questions: [{ name: "urgente", type: "yes_no", instructions: "x" }],
      rules: [
        {
          when: [{ question: "urgente", minProbability: 0.7 }],
          action: { tool: "abrir_ticket", args: {} },
        },
      ],
    },
  },
};

const CATALOG = {
  ...NATIVE_CATALOG,
  toolDefinitions: [
    {
      id: "7",
      label: "Abrir ticket",
      toolName: "abrir_ticket",
      args: [],
      enabled: true,
    },
  ],
};

const HTTP_GRANT = {
  source: "HTTP",
  toolDefinitionId: "7",
  mcpServerConnectionId: null,
  integrationInstanceId: null,
  documentTemplateId: null,
  codeToolDefinitionId: null,
  knowledgeBaseIds: [],
  enabledTools: [],
};

const warningTexts = () =>
  [...document.querySelectorAll("li")]
    .filter((li) => li.querySelector("button"))
    .map((li) => li.querySelector("span")?.textContent ?? "");

const notGranted = () =>
  warningTexts().filter((w) => w.includes("not allowed to use"));

async function open(grants: unknown[]) {
  await renderEditor(
    stubEditorApi(
      { mode: "monitoring", settings: SETTINGS },
      { catalog: CATALOG, grants },
    ),
    "general",
  );
  await act(async () => {});
}

describe("a Decisions rule on a tool the agent is not granted", () => {
  test("is named in the warnings, and the button opens the rules", async () => {
    await open([]);
    await waitFor(() => expect(notGranted().length).toBe(1));
    expect(notGranted()[0]).toContain("abrir_ticket");
    const li = [...document.querySelectorAll("li")].find((l) =>
      (l.textContent ?? "").includes("not allowed to use"),
    );
    const button = li?.querySelector("button");
    if (!button) throw new Error("no button on the warning");
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() =>
      expect(Boolean(document.getElementById("decisions-rules"))).toBe(true),
    );
  });

  test("is not warned about once the tool is granted", async () => {
    await open([HTTP_GRANT]);
    // The warnings are drawn once the catalog has loaded: the classifier's missing key is one.
    await waitFor(() => expect(warningTexts().length).toBeGreaterThan(0));
    expect(notGranted()).toEqual([]);
  });
});
