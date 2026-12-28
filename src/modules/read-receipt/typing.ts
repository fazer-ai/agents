import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { ReadReceiptMode } from "./settings";

export interface TypingChannel {
  readReceiptMode: ReadReceiptMode;
  channelType: string | null;
  whatsappProvider: string | null;
}

// Whether the typing indicator would mark the customer's messages as read under `never`. The Cloud API
// has no indicator without a receipt (Chatwoot's `whatsapp_cloud_service.rb` sends both in one request).
// A channel or provider the mirror has not named yet counts as Cloud: a missing indicator is cheaper
// than a blue tick the operator turned off.
export function typingBreaksNever(c: TypingChannel): boolean {
  return (
    c.readReceiptMode === "never" &&
    (c.channelType === null || c.channelType === "Channel::Whatsapp") &&
    (c.whatsappProvider === null || c.whatsappProvider === "whatsapp_cloud")
  );
}

// The turn's client with the indicator taken out where it would break `never`. On the client and not at
// each caller, so the balloons, the slow-tool acknowledgement and whatever types next all follow it;
// the pause between balloons is theirs and stays.
export function quietTyping(
  client: ChatwootClient,
  channel: TypingChannel,
): ChatwootClient {
  if (!typingBreaksNever(channel)) return client;
  return new Proxy(client, {
    get: (target, prop, receiver) =>
      prop === "toggleTyping"
        ? async () => undefined
        : Reflect.get(target, prop, receiver),
  });
}
