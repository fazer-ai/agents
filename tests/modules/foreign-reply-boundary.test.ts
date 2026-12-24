import { describe, expect, test } from "bun:test";
import { CHATWOOT_PLATFORM_SENT_KEY } from "@/modules/chatwoot/constants";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import {
  foreignReplyBoundary,
  selectOpenMessages,
} from "@/modules/debounce/watermark";

const identity = { managedBotId: 7, whatsappProvider: null };

// The customer writes (10), then a `user` row lands above it (11) while the turn is running.
const pageWith = (contentAttributes: Record<string, unknown>) =>
  parseChatwootMessages({
    payload: [
      {
        id: 10,
        content: "quero continuar",
        message_type: 0,
        private: false,
        sender: { id: 1, type: "contact" },
      },
      {
        id: 11,
        content: "https://example.com/confirm",
        message_type: 1,
        private: false,
        sender: { id: 2, type: "user" },
        content_attributes: contentAttributes,
      },
    ],
  });

const openForReply = (contentAttributes: Record<string, unknown>) =>
  selectOpenMessages({
    page: pageWith(contentAttributes),
    scalarFloor: null,
    state: {
      floor: null,
      resetAt: null,
      claimed: new Set(),
      dispensed: new Set(),
    },
    purpose: "reply",
    ...identity,
  }).map((m) => m.id);

describe("foreignReplyBoundary and the platform-sent mark", () => {
  test("a person's reply closes the messages before it", () => {
    expect(foreignReplyBoundary(pageWith({}), identity)).toBe(11);
    expect(openForReply({})).toEqual([]);
  });

  test("a marked message sent under a user is not somebody else's reply", () => {
    const mark = { [CHATWOOT_PLATFORM_SENT_KEY]: true };
    expect(foreignReplyBoundary(pageWith(mark), identity)).toBe(0);
    expect(openForReply(mark)).toEqual([10]);
  });

  test("only the literal `true` counts as the mark", () => {
    const notTheMark = { [CHATWOOT_PLATFORM_SENT_KEY]: "true" };
    expect(foreignReplyBoundary(pageWith(notTheMark), identity)).toBe(11);
  });
});
