import { describe, expect, test } from "bun:test";
import { settlementOf } from "@/modules/chatwoot/delivery-sweep";

// What a turn reported reaching the customer decides how its messages settle, never the outcome word:
// a transfer that sent its closing line and then read the conversation as the team's answered, one
// that ended as posted without its line going out did not, and a send that may have landed is
// neither answered nor consumed.
describe("the settlement of a turn's messages", () => {
  test.each([
    ["delivered", "answered"],
    ["unconfirmed", "unconfirmed"],
    [null, "consumed"],
  ] as const)("%s settles as %s", (answer, expected) => {
    expect(settlementOf(answer)).toBe(expected);
  });
});
