/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import {
  renderConversation,
  stubConversationApi,
} from "../utils/conversation-page";

// The conversation page marks a reply the channel refused after Chatwoot took it: error tone instead
// of the accent fill, the channel's reason, and what the agents did. A delivered reply renders as it
// always has, and a refused message a person sent carries the mark and the reason with no action.

// Absence is asserted as a boolean: a failing expectation holding a DOM node pretty-prints the whole
// happy-dom tree and stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const message = (over: Record<string, unknown>) => ({
  content: "",
  messageType: 1,
  private: false,
  createdAt: 1_790_000_000,
  senderName: "Atendente",
  senderType: "agent_bot",
  attachments: [],
  inReplyTo: null,
  isReaction: false,
  status: "sent",
  externalError: null,
  resendOf: null,
  ...over,
});

const bubbleOf = (text: string) =>
  screen.getByText(text).closest("div.rounded-2xl") as HTMLElement;

describe("a refused reply on the conversation page", () => {
  test("is marked in the error tone with the reason and the resend, and the resend reads as delivered", async () => {
    const stub = stubConversationApi({
      channelFailures: [
        {
          messageId: 900,
          code: "131000",
          class: "unknown",
          action: "resend",
          at: "2026-11-01T12:00:00.000Z",
        },
      ],
    });
    stub.messages = [
      message({
        id: 900,
        content: "Horário confirmado.",
        status: "failed",
        externalError: "(#131000) Something went wrong",
      }),
      message({
        id: 905,
        content: "Horário confirmado, segue o endereço.",
        status: "delivered",
        resendOf: 900,
      }),
    ];
    await renderConversation(stub);

    const refused = bubbleOf("Horário confirmado.");
    expect(refused.className).toContain("bg-error-soft");
    expect(refused.className.includes("bg-accent-solid")).toBe(false);
    expect(
      refused.textContent?.includes("Not delivered: the channel refused it"),
    ).toBe(true);
    expect(
      refused.textContent?.includes("(#131000) Something went wrong"),
    ).toBe(true);
    expect(refused.textContent?.includes("Resent")).toBe(true);

    const resend = bubbleOf("Horário confirmado, segue o endereço.");
    expect(resend.className).toContain("bg-accent-solid");
    expect(resend.textContent?.includes("Not delivered")).toBe(false);
  });

  test("a person's refused message has the mark and the reason, with no action", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({
        id: 910,
        content: "Pode vir amanhã.",
        senderName: "Ana",
        senderType: "user",
        status: "failed",
        externalError: "(#131047) Re-engagement message",
      }),
    ];
    await renderConversation(stub);

    const refused = bubbleOf("Pode vir amanhã.");
    expect(refused.className).toContain("bg-error-soft");
    expect(
      refused.textContent?.includes("(#131047) Re-engagement message"),
    ).toBe(true);
    expect(/Resen|resen/.test(refused.textContent ?? "")).toBe(false);
  });
});
