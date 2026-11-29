import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { GuardrailsTab } from "@/client/pages/agents/GuardrailsTab";
import type { GuardrailsRefusals } from "@/client/pages/agents/types";
import {
  GUARDRAILS_DEFAULTS,
  type GuardrailsConfig,
} from "@/modules/guardrails/settings";

// The after-transfer notice's block in the Guardrails tab: where it is drawn, what it writes, and
// what it says when the screening it borrows is switched off.

const NO_REFUSALS: GuardrailsRefusals = {
  credential: null,
  decisionsCredential: null,
  customPolicy: null,
  inputTemplateMessage: null,
  outputTemplateMessage: null,
  outputGenerationPrompt: null,
  inputHandoffMessage: null,
  outputHandoffMessage: null,
  externalUrl: null,
  externalSecret: null,
  groundingCredential: null,
  afterTransferMessage: null,
  turnRulePatterns: [],
};

const NOTICE = "Procure atendimento de emergência ou ligue 192.";

describe("GuardrailsTab after-transfer notice", () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    })) as unknown as typeof globalThis.fetch;

  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  let saved: GuardrailsConfig | null = null;
  // What the page does on Discard: a new form object with the saved values.
  let replaceForm: (next: GuardrailsConfig) => void = () => {};
  function Stateful({
    initial,
    refusals,
  }: {
    initial: GuardrailsConfig;
    refusals: GuardrailsRefusals;
  }) {
    const [g, setG] = useState(initial);
    saved = g;
    replaceForm = setG;
    return (
      <GuardrailsTab
        agentId=""
        guardrails={g}
        setGuardrails={setG as never}
        refusals={refusals}
        dirty={false}
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
      />
    );
  }
  function mount(
    edit: (c: GuardrailsConfig) => void = () => {},
    refusals: GuardrailsRefusals = NO_REFUSALS,
  ) {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    edit(c);
    render(<Stateful initial={c} refusals={refusals} />);
  }
  const block = () =>
    document.querySelector<HTMLElement>('[data-testid="gr-after-transfer"]');
  const field = <E extends HTMLElement>(id: string) =>
    document.querySelector<E>(`[data-testid="gr-after-transfer-${id}"]`);
  const on = (c: GuardrailsConfig) => {
    c.input.afterTransfer = {
      enabled: true,
      message: NOTICE,
      label: "atencao-urgente",
      intervalMinutes: 11,
    };
  };

  test("sits in the input section, off, with none of its fields drawn", () => {
    mount();
    const input = document.getElementById("gr-input") as HTMLElement;
    expect(input.contains(block())).toBe(true);
    expect(document.getElementById("gr-output")?.contains(block())).toBe(false);
    const toggle = within(block() as HTMLElement).getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(field("message")).toBeNull();
    expect(field("label")).toBeNull();
    expect(field("interval")).toBeNull();
  });

  test("switched on, it draws the text, the label and the interval, and each writes its own value", () => {
    mount();
    fireEvent.click(within(block() as HTMLElement).getByRole("switch"));
    expect(saved?.input.afterTransfer.enabled).toBe(true);
    fireEvent.change(field<HTMLTextAreaElement>("message") as HTMLElement, {
      target: { value: NOTICE },
    });
    fireEvent.change(field<HTMLInputElement>("label") as HTMLElement, {
      target: { value: "urgente-console" },
    });
    fireEvent.change(field<HTMLInputElement>("interval") as HTMLElement, {
      target: { value: "11" },
    });
    expect(saved?.input.afterTransfer).toEqual({
      enabled: true,
      message: NOTICE,
      label: "urgente-console",
      intervalMinutes: 11,
    });
    // A label cleared is no label, not an empty one.
    fireEvent.change(field<HTMLInputElement>("label") as HTMLElement, {
      target: { value: "" },
    });
    expect(saved?.input.afterTransfer.label).toBeNull();
  });

  test("shows the stored values", () => {
    mount(on);
    expect(field<HTMLTextAreaElement>("message")?.value).toBe(NOTICE);
    expect(field<HTMLInputElement>("label")?.value).toBe("atencao-urgente");
    expect(field<HTMLInputElement>("interval")?.value).toBe("11");
    expect(field("needs")).toBeNull();
  });

  test("an interval out of range stays in the box and the form keeps the last valid one", () => {
    mount(on);
    fireEvent.change(field<HTMLInputElement>("interval") as HTMLElement, {
      target: { value: "0" },
    });
    expect(field<HTMLInputElement>("interval")?.value).toBe("0");
    expect(saved?.input.afterTransfer.intervalMinutes).toBe(11);
    fireEvent.change(field<HTMLInputElement>("interval") as HTMLElement, {
      target: { value: "5000" },
    });
    expect(saved?.input.afterTransfer.intervalMinutes).toBe(11);
  });

  test("an interval typed out of range is gone once the form is discarded, even with the same saved value", () => {
    mount(on);
    fireEvent.change(field<HTMLInputElement>("interval") as HTMLElement, {
      target: { value: "0" },
    });
    expect(field<HTMLInputElement>("interval")?.value).toBe("0");
    act(() => replaceForm(structuredClone(saved as GuardrailsConfig)));
    expect(field<HTMLInputElement>("interval")?.value).toBe("11");
  });

  test("with guardrails off it is still drawn for an agent that has it on, saying why it does not run", () => {
    mount((c) => {
      on(c);
      c.enabled = false;
    });
    expect(document.getElementById("gr-input")?.contains(block())).toBe(true);
    expect(field("needs")?.textContent).toContain("guardrails enabled");
    // The rest of the input direction stays hidden, as with guardrails off everywhere else.
    expect(screen.queryByText("Checks")).toBeNull();
    expect(document.getElementById("gr-output")).toBeNull();
  });

  test("with guardrails off and the notice off, the input section is not drawn at all", () => {
    mount((c) => {
      c.enabled = false;
    });
    expect(document.getElementById("gr-input")).toBeNull();
    expect(block()).toBeNull();
  });

  test("with the input direction off it says that direction has to be on", () => {
    mount((c) => {
      on(c);
      c.input.enabled = false;
    });
    expect(field("needs")?.textContent).toContain("input direction enabled");
    expect(field("needs")?.textContent).not.toContain("guardrails enabled");
  });

  test("the server's refusal of the text is shown on the text", () => {
    mount(on, {
      ...NO_REFUSALS,
      afterTransferMessage: "expects a text that is not empty",
    });
    expect(
      within(block() as HTMLElement).getByText(
        "expects a text that is not empty",
      ),
    ).toBeTruthy();
  });
});
