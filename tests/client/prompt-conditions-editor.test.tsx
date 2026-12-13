/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18next from "i18next";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import clientEn from "@/client/locales/en.json";
import clientPt from "@/client/locales/pt-BR.json";
import { PromptPanel } from "@/client/pages/agents/PromptPanel";

// The prompt editor's side of the conditional blocks: the chips, the problem the save would refuse,
// the past-date warning, and the preview's simulation with the branch each block keeps.

afterEach(() => {
  cleanup();
});

async function inPt(ui: ReactNode) {
  const i = i18next.createInstance();
  await i.init({
    lng: "pt-BR",
    resources: {
      en: { translation: clientEn },
      "pt-BR": { translation: clientPt },
    },
    interpolation: { escapeValue: false },
  });
  return render(<I18nextProvider i18n={i}>{ui}</I18nextProvider>);
}

const attributes = { contact: ["plataforma"], conversation: ["origem"] };

function panel(value: string, onChange: (v: string) => void = () => {}) {
  return (
    <PromptPanel
      value={value}
      onChange={onChange}
      companyFallback="Loja"
      agentFallback="Alex"
      availability={{ schedule: null }}
      conditionAttributes={attributes}
    />
  );
}

describe("conditional blocks in the prompt editor", () => {
  test("offers the block skeleton and every name a condition reads", async () => {
    let next = "";
    await inPt(
      panel("Olá.", (v) => {
        next = v;
      }),
    );
    for (const name of [
      "hoje",
      "agora",
      "canal",
      "dentro_do_horario",
      "contato.plataforma",
      "conversa.origem",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("insert-condition-block"));
    expect(next).toContain('{% if contato.chave == "valor" %}');
    fireEvent.click(screen.getByRole("button", { name: "contato.plataforma" }));
    expect(next).toContain("{% if contato.plataforma %}");
  });

  test("says what the save would refuse, with the line", async () => {
    await inPt(panel("a\n{% if contato.plano %}x{% endif %}"));
    expect(screen.getByTestId("prompt-condition-issue").textContent).toContain(
      "Linha 2: contato.plano não está selecionado",
    );
  });

  test("warns about a block that depends on a date already past", async () => {
    await inPt(panel('{% if hoje == "2000-01-01" %}x{% endif %}'));
    expect(screen.getByTestId("prompt-condition-past").textContent).toContain(
      "2000-01-01",
    );
  });

  test("the preview simulates the attributes and the date and shows the branch kept", async () => {
    await inPt(
      panel(
        '{% if contato.plataforma == "ios" %}APP-IOS{% else %}OUTRA{% endif %} {% if hoje >= "2030-01-01" %}FUTURO{% endif %}',
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Pré-visualização" }));
    expect(document.body.textContent).toContain("OUTRA");
    expect(document.body.textContent).not.toContain("APP-IOS");
    fireEvent.change(screen.getByLabelText("contato.plataforma"), {
      target: { value: "ios" },
    });
    fireEvent.change(screen.getByLabelText("Data (hoje)"), {
      target: { value: "2030-06-01" },
    });
    expect(document.body.textContent).toContain("APP-IOS");
    expect(document.body.textContent).toContain("FUTURO");
    const kept = [
      ...screen
        .getByTestId("prompt-condition-blocks")
        .querySelectorAll('[data-kept="yes"]'),
    ].map((n) => n.textContent);
    expect(
      kept.some((t) => t?.includes('if contato.plataforma == "ios"')),
    ).toBe(true);
    expect(kept.some((t) => t?.includes('if hoje >= "2030-01-01"'))).toBe(true);
  });
});
