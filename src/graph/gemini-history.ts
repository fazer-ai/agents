import {
  AIMessage,
  type BaseMessage,
  type MessageContent,
} from "@langchain/core/messages";
import { contentToText } from "./message-text";

// What Gemini is sent of an assistant turn another provider wrote. @langchain/google-genai converts
// every content block it recognizes: a Claude `thinking` block goes out with Anthropic's signature,
// and a `tool_use` block as a second `functionCall` beside the one built from `tool_calls`. Gemini
// answers either with a 400. A block it does not recognize throws before the request.

const GOOGLE = "google-genai";

/** Whether the message names a provider other than Google. The adapter leaves the name out of a
 * reply it did not stream, so a message with none is not taken for a foreign one. */
function isForeign(m: BaseMessage): boolean {
  if (m.getType() !== "ai" || !Array.isArray(m.content)) return false;
  const origin = (m as AIMessage).response_metadata?.model_provider;
  return typeof origin === "string" && origin !== GOOGLE;
}

function withTextOnly(m: AIMessage): AIMessage {
  const text: MessageContent = contentToText(m.content);
  return new AIMessage({
    content: text,
    tool_calls: m.tool_calls,
    invalid_tool_calls: m.invalid_tool_calls,
    additional_kwargs: m.additional_kwargs,
    response_metadata: m.response_metadata,
    usage_metadata: m.usage_metadata,
    id: m.id,
    name: m.name,
  });
}

/** The history with each foreign assistant turn reduced to its text and `tool_calls`. The messages
 * handed in are left as they are: the thread keeps the blocks for the provider that wrote them. */
export function toGeminiHistory(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((m) => (isForeign(m) ? withTextOnly(m as AIMessage) : m));
}
