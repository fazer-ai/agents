import { describe, expect, test } from "bun:test";
import {
  commandAnswers,
  commandLanguage,
} from "@/modules/chatwoot/command-answers";

test("the account's language picks the answer's, and one with no translation reads Portuguese", () => {
  const cases: [string | null, string][] = [
    ["en", "en"],
    ["es", "es"],
    ["pt_BR", "pt-BR"],
    ["pt", "pt-BR"],
    ["en_US", "en"],
    ["fr", "pt-BR"],
    // Estonian, not Spanish: the whole code counts, not how it starts.
    ["est", "pt-BR"],
    ["", "pt-BR"],
    [null, "pt-BR"],
  ];
  expect(cases.map(([locale]) => commandLanguage(locale))).toEqual(
    cases.map(([, language]) => language) as ReturnType<
      typeof commandLanguage
    >[],
  );
});

describe("the answer to /reset", () => {
  test("names what was not cleared in the answer's language", () => {
    expect(
      (["pt-BR", "en", "es"] as const).map((language) =>
        commandAnswers(language).reset(["memória", "card do kanban"], null),
      ),
    ).toEqual([
      "⚠️ Reset parcial: não consegui limpar memória, card do kanban. O restante foi limpo.",
      "⚠️ Partial reset: could not clear memory, Kanban card. Everything else was cleared.",
      "⚠️ Reset parcial: no se pudo borrar memoria, tarjeta del Kanban. El resto se borró.",
    ]);
  });

  test("says after it why the agent will not answer", () => {
    expect(commandAnswers("en").reset([], "taken-over")).toBe(
      "🔄 This conversation's memory, audio preference and labels/attributes were cleared. Someone took over the conversation during the reset, so it stays with them.",
    );
  });
});

test("the silence notice says who holds the conversation, whether the agent is off and whether it was opened", () => {
  const { silence } = commandAnswers("en");
  expect([
    silence("none", false),
    silence("none", true),
    silence("ownership", false),
    silence("disabled", false),
    silence("disabled", true),
  ]).toEqual([
    "🧪 This agent is in test mode. It does not reply automatically in this conversation. Send /teste to turn on replies here.",
    "🧪 This agent is in test mode and does not reply automatically in this conversation, so it was opened for the team. Send /teste to have the agent reply here.",
    "🧪 This agent is in test mode and this conversation is not with it, so it will not reply. Send /teste to turn on replies here and then /reset to return the conversation to the agent.",
    "🧪 This agent is turned off, so it will not reply in this conversation.",
    "🧪 This agent is turned off, so it will not reply in this conversation. It was opened for the team.",
  ]);
});
