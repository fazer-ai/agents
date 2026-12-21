/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import {
  renderConversation,
  stubConversationApi,
} from "../utils/conversation-page";

// The conversation page draws the Click-to-WhatsApp ad a contact came from inside that contact's
// message, as Chatwoot does: the label, the thumbnail, the headline, the text and the link to the ad.

// Absence is asserted as a boolean: a failing expectation holding a DOM node pretty-prints the whole
// happy-dom tree and stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const message = (over: Record<string, unknown>) => ({
  content: "",
  messageType: 0,
  private: false,
  createdAt: 1_790_000_000,
  senderName: "Contato",
  senderType: "contact",
  attachments: [],
  inReplyTo: null,
  isReaction: false,
  status: "sent",
  externalError: null,
  resendOf: null,
  adReferral: null,
  ...over,
});

const AD = {
  sourceType: "ad",
  sourceId: "120210000000000",
  sourceUrl: "https://fb.me/abc123",
  title: "Aulas de violão para iniciantes",
  body: "Primeira aula grátis, vagas limitadas.",
  thumbnailUrl: "https://scontent.xx.fbcdn.net/v/t45/thumb.jpg",
};

const bubbleOf = (text: string) =>
  screen.getByText(text).closest("div.rounded-2xl") as HTMLElement;

describe("the ad a contact came from, on the conversation page", () => {
  test("is drawn inside the contact's message with the thumbnail, headline, text and a link to the ad", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({
        id: 10,
        content: "Olá! Posso ter mais informações sobre isso?",
        adReferral: AD,
      }),
    ];
    await renderConversation(stub);

    const card = screen.getByTestId("ad-referral-card");
    const bubble = bubbleOf("Olá! Posso ter mais informações sobre isso?");
    expect(bubble.contains(card)).toBe(true);
    expect(card.textContent).toContain("Ad");
    expect(card.textContent).toContain(AD.title);
    expect(card.textContent).toContain(AD.body);
    expect(card.textContent).toContain("View ad");

    expect(card.tagName).toBe("A");
    expect(card.getAttribute("href")).toBe(AD.sourceUrl);
    expect(card.getAttribute("target")).toBe("_blank");
    expect(card.getAttribute("rel")).toBe("noopener noreferrer");

    const img = card.querySelector("img") as HTMLImageElement;
    expect(img.currentSrc || img.src).toBe(AD.thumbnailUrl);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("alt")).toBe(AD.title);
  });

  test("drops the thumbnail when it fails to load and keeps the rest of the card", async () => {
    const stub = stubConversationApi();
    stub.messages = [message({ id: 11, content: "Oi", adReferral: AD })];
    await renderConversation(stub);

    const card = screen.getByTestId("ad-referral-card");
    fireEvent.error(card.querySelector("img") as HTMLImageElement);
    expect(card.querySelector("img") === null).toBe(true);
    expect(card.textContent).toContain(AD.title);
  });

  test("without a link it is not a link and names no way to open the ad", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({
        id: 12,
        content: "Oi",
        adReferral: { ...AD, sourceUrl: null, thumbnailUrl: null },
      }),
    ];
    await renderConversation(stub);

    const card = screen.getByTestId("ad-referral-card");
    expect(card.tagName).toBe("DIV");
    expect(card.textContent?.includes("View ad")).toBe(false);
    expect(card.querySelector("img") === null).toBe(true);
  });

  test("a post is named as a post", async () => {
    const stub = stubConversationApi();
    stub.messages = [
      message({
        id: 13,
        content: "Oi",
        adReferral: { ...AD, sourceType: "post" },
      }),
    ];
    await renderConversation(stub);

    const card = screen.getByTestId("ad-referral-card");
    expect(card.textContent).toContain("Post");
    expect(card.textContent).toContain("View post");
    expect(card.textContent?.includes("View ad")).toBe(false);
  });

  test("a message that came from no ad carries no card", async () => {
    const stub = stubConversationApi();
    stub.messages = [message({ id: 14, content: "Bom dia" })];
    await renderConversation(stub);

    expect(screen.getByText("Bom dia") !== null).toBe(true);
    expect(screen.queryByTestId("ad-referral-card") === null).toBe(true);
  });
});
