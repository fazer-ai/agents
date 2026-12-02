import { describe, expect, test } from "bun:test";
import { settlementOf } from "@/modules/chatwoot/delivery-sweep";

// What a turn reported reaching the customer decides how its messages settle, and the outcome word
// decides only when nothing was reported: a transfer that sent its closing line and then read the
// conversation as the team's answered, and a send that may have landed is neither answered nor
// consumed.
describe("the settlement of a turn's messages", () => {
  test.each([
    ["posted", "delivered", "answered"],
    ["posted-partial", "delivered", "answered"],
    ["taken-over", "delivered", "answered"],
    ["posted-partial", "unconfirmed", "unconfirmed"],
    ["taken-over", "unconfirmed", "unconfirmed"],
    [null, "unconfirmed", "unconfirmed"],
    ["posted", null, "answered"],
    ["posted-partial", null, "answered"],
    ["empty", null, "consumed"],
    ["taken-over", null, "consumed"],
    [null, null, "consumed"],
  ] as const)(
    "%s with %s reported settles as %s",
    (outcome, answer, expected) => {
      expect(settlementOf(outcome, answer)).toBe(expected);
    },
  );
});
