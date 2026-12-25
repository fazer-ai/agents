/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { TestModeBadge } from "@/client/components/TestModeBadge";
import i18n from "@/client/lib/i18n";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

test("the waiting badge names the command in the word the console's language uses", async () => {
  const labels: (string | null)[] = [];
  for (const language of ["en", "pt-BR"]) {
    await i18n.changeLanguage(language);
    labels.push(
      render(<TestModeBadge state="waiting" />).container.textContent,
    );
    cleanup();
  }
  expect(labels).toEqual([
    "Test mode · awaiting /test",
    "Modo teste · aguardando /teste",
  ]);
});
