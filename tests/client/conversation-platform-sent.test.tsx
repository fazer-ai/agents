/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import {
  renderConversation,
  stubConversationApi,
} from "../utils/conversation-page";

// A message under the platform's mark is filed in Chatwoot under the owner of the token that posted
// it. The conversation page says it was sent automatically instead of showing it as that person's.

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
  senderName: "Ana",
  senderType: "user",
  platformSent: false,
  attachments: [],
  inReplyTo: null,
  isReaction: false,
  status: "sent",
  externalError: null,
  resendOf: null,
  adReferral: null,
  ...over,
});

const bubbleText = (text: string) =>
  screen.getByText(text).closest("div.rounded-2xl")?.textContent ?? "";

const AUTOMATIC = "Automatic message, through Ana's account";

describe("a message sent under the platform's mark", () => {
  test("says it is automatic, and a person's own message keeps only the name", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({ id: 1, content: "Seu link: abc", platformSent: true }),
      message({ id: 2, content: "Oi, sou a Ana." }),
      message({
        id: 3,
        content: "Sem dono.",
        platformSent: true,
        senderName: null,
      }),
    ];
    await renderConversation(stub);
    expect(bubbleText("Seu link: abc")).toContain(AUTOMATIC);
    expect(bubbleText("Oi, sou a Ana.")).toContain("Ana");
    expect(bubbleText("Oi, sou a Ana.")).not.toContain("Automatic message");
    expect(bubbleText("Sem dono.")).toContain("Automatic message");
    expect(bubbleText("Sem dono.")).not.toContain("account");
  });

  test("a private note and a quote of it say so too", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({
        id: 1,
        content: "Pedido aberto.",
        platformSent: true,
        private: true,
      }),
      message({ id: 2, content: "Boleto enviado.", platformSent: true }),
      message({
        id: 3,
        content: "Recebi",
        messageType: 0,
        senderName: "Cliente",
        senderType: "contact",
        inReplyTo: 2,
      }),
    ];
    await renderConversation(stub);
    expect(
      screen.getByText("Pedido aberto.").closest("div.max-w-xl")?.textContent,
    ).toContain(AUTOMATIC);
    expect(bubbleText("Recebi")).toContain(AUTOMATIC);
  });
});
