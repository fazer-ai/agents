/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { FormField } from "@/client/components/FormField";
import { HighlightedTemplateField } from "@/client/components/HighlightedTemplateField";
import {
  CrossInboxCaseFields,
  readCrossInboxCaseState,
} from "@/client/pages/agents/CrossInboxCaseFields";
import { PromptPanel } from "@/client/pages/agents/PromptPanel";
import {
  SERVICE_WINDOW_FORM_DEFAULTS,
  type ServiceWindowForm,
  ServiceWindowTemplates,
} from "@/client/pages/agents/ServiceWindowTemplates";
import { isKnownPromptVar, PROMPT_PLACEHOLDER_SOURCE } from "@/graph/prompt";
import { diagnoseConditionalText } from "@/graph/prompt-conditions";

// The `{% %}` tags in the editor's fields: painted as tags over the same backdrop that colors
// {{variables}}, their keywords, names and quoted text set apart, and the tag the checker blames
// underlined. The backdrop is hidden from assistive tech, so the problem also reaches the control as
// the line under it. Every assertion reduces to a string before expect (happy-dom stalls on a node).

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

function backdrop(container: HTMLElement): HTMLElement {
  const el = container.querySelector("[data-field-backdrop]");
  if (!el) throw new Error("no backdrop");
  return el as HTMLElement;
}

function tagTexts(container: HTMLElement, faulty = false): string[] {
  const sel = faulty
    ? "[data-condition-tag][data-faulty]"
    : "[data-condition-tag]";
  return [...backdrop(container).querySelectorAll(sel)].map(
    (el) => el.textContent ?? "",
  );
}

function parts(container: HTMLElement, kind: string): string[] {
  return [...backdrop(container).querySelectorAll(`[data-part="${kind}"]`)].map(
    (el) => el.textContent ?? "",
  );
}

function Field({ value, label = "Texto" }: { value: string; label?: string }) {
  return (
    <FormField label={label}>
      <HighlightedTemplateField
        value={value}
        onChange={() => {}}
        multiline
        isKnownToken={isKnownPromptVar}
        patternSource={PROMPT_PLACEHOLDER_SOURCE}
        conditionTags={diagnoseConditionalText(value).tags}
      />
    </FormField>
  );
}

describe("the field paints conditional tags", () => {
  test("each tag, its keywords, names and quoted text, apart from the variables", () => {
    const value =
      'Olá {{nome_contato}}. {% if contato.plano == "pro" and hoje >= "2026-01-01" %}A{% else %}B{% endif %}';
    const { container } = render(<Field value={value} />);
    expect(tagTexts(container)).toEqual([
      '{% if contato.plano == "pro" and hoje >= "2026-01-01" %}',
      "{% else %}",
      "{% endif %}",
    ]);
    expect(parts(container, "keyword")).toEqual(["if", "and", "else", "endif"]);
    expect(parts(container, "name")).toEqual(["contato.plano", "hoje"]);
    expect(parts(container, "string")).toEqual(['"pro"', '"2026-01-01"']);
    expect(tagTexts(container, true)).toEqual([]);
    // The tag keeps its own color, apart from the variables' accent.
    const tag = backdrop(container).querySelector("[data-condition-tag]");
    expect(tag?.className ?? "").toContain("text-purple");
    expect(tag?.className ?? "").not.toContain("text-accent");
    const variable = [...backdrop(container).querySelectorAll("span")].find(
      (el) => el.textContent === "{{nome_contato}}",
    );
    expect(variable?.className ?? "").toContain("text-accent");
    // The whole text is still there, glyph for glyph, so the caret lines up.
    expect(backdrop(container).textContent).toBe(value);
  });

  test("underlines the tag the checker blames, not its neighbors", () => {
    const value = "{% if hoje %}a{% elsif plataforma %}b{% endif %}";
    const { container } = render(<Field value={value} />);
    expect(tagTexts(container, true)).toEqual(["{% elsif plataforma %}"]);
    const faulty = backdrop(container).querySelector("[data-faulty]");
    expect(faulty?.className ?? "").toContain("decoration-wavy");
    expect(faulty?.className ?? "").toContain("decoration-error");
  });

  test("a field that takes no conditions leaves {% as text", () => {
    const { container } = render(
      <HighlightedTemplateField
        value="{% if hoje %}a{% endif %}"
        onChange={() => {}}
        isKnownToken={isKnownPromptVar}
        patternSource={PROMPT_PLACEHOLDER_SOURCE}
      />,
    );
    expect(tagTexts(container)).toEqual([]);
  });

  test("the backdrop stays hidden and the control keeps the field's label", () => {
    const { container } = render(
      <Field value="{% if hoje %}a{% endif %}" label="Mensagem" />,
    );
    expect(backdrop(container).getAttribute("aria-hidden")).toBe("true");
    const box = screen.getByLabelText("Mensagem");
    expect(box.tagName).toBe("TEXTAREA");
    // Named by the title alone, as Input and Textarea are, not by the whole <label>.
    const title = screen.getByText("Mensagem");
    expect(box.getAttribute("aria-labelledby")).toBe(title.id);
  });
});

describe("the prompt editor", () => {
  test("underlines the faulty tag and points the control at the problem line", () => {
    const { container } = render(
      <PromptPanel
        value={
          "Olá.\n{% if contato.plano %}a{% endif %}{% if contato.cpf %}b{% endif %}"
        }
        onChange={() => {}}
        companyFallback="Loja"
        agentFallback="Alex"
        availability={{ schedule: null }}
        conditionAttributes={{ contact: ["plano"], conversation: [] }}
      />,
    );
    expect(tagTexts(container, true)).toEqual(["{% if contato.cpf %}"]);
    const issue = screen.getByTestId("prompt-condition-issue");
    expect(issue.textContent ?? "").toContain("contato.cpf");
    const box = container.querySelector("textarea");
    expect((box?.getAttribute("aria-describedby") ?? "").split(" ")).toContain(
      issue.id,
    );
  });
});

describe("the cross-inbox case texts", () => {
  test("judge a condition against Data in context, as the save does", async () => {
    globalThis.fetch = (async () =>
      new Response("[]", {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    function Harness() {
      const [value, setValue] = useState({
        ...readCrossInboxCaseState(undefined),
        openingTemplate:
          "{% if contato.plano %}Olá{% endif %}{% if contato.cpf %}CPF{% endif %}",
      });
      return (
        <CrossInboxCaseFields
          agentId="1"
          value={value}
          onChange={setValue}
          conditionAttributes={{ contact: ["plano"], conversation: [] }}
        />
      );
    }
    const { container } = render(<Harness />);
    expect(tagTexts(container, true)).toEqual(["{% if contato.cpf %}"]);
    const field = screen.getByLabelText("Opening message");
    expect(field.tagName).toBe("TEXTAREA");
    const issue = screen.getByTestId("prompt-condition-issue");
    expect((field.getAttribute("aria-describedby") ?? "").split(" ")).toContain(
      issue.id,
    );
  });
});

describe("the 24h window's params", () => {
  test("read only hoje and agora, and each line is its own param", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ templates: [], reminderOffsets: [] }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    function Harness() {
      const [value, setValue] = useState<ServiceWindowForm>({
        ...structuredClone(SERVICE_WINDOW_FORM_DEFAULTS),
        def: {
          ...SERVICE_WINDOW_FORM_DEFAULTS.def,
          name: "manual",
          language: "pt_BR",
          params: [
            '{% if hoje >= "2026-01-01" %}a{% endif %}',
            "{% if canal %}b{% endif %}",
          ],
        },
      });
      return (
        <ServiceWindowTemplates agentId="1" value={value} onChange={setValue} />
      );
    }
    const { container } = render(<Harness />);
    const field = await screen.findByLabelText("Body params");
    expect(field.tagName).toBe("TEXTAREA");
    expect(tagTexts(container, true)).toEqual(["{% if canal %}"]);
    const issue = screen.getByTestId("prompt-condition-issue");
    expect(issue.textContent ?? "").toContain("Line 2");
    expect(issue.textContent ?? "").toContain("canal");
    expect((field.getAttribute("aria-describedby") ?? "").split(" ")).toContain(
      issue.id,
    );
  });
});

describe("the 24h window's params, one per line", () => {
  test("a block split across two lines is two broken params", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ templates: [], reminderOffsets: [] }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    function Harness() {
      const [value, setValue] = useState<ServiceWindowForm>({
        ...structuredClone(SERVICE_WINDOW_FORM_DEFAULTS),
        def: {
          ...SERVICE_WINDOW_FORM_DEFAULTS.def,
          name: "manual",
          language: "pt_BR",
          params: ["{% if hoje %}a", "b{% endif %}"],
        },
      });
      return (
        <ServiceWindowTemplates agentId="1" value={value} onChange={setValue} />
      );
    }
    const { container } = render(<Harness />);
    await screen.findByLabelText("Body params");
    expect(tagTexts(container, true)).toEqual(["{% if hoje %}", "{% endif %}"]);
    const issue = screen.getByTestId("prompt-condition-issue");
    expect(issue.textContent ?? "").toContain("Line 1");
  });
});
