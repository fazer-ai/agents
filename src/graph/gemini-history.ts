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
// Gemini also refuses a call with no thought signature in the turn being answered, which is where a
// fallback takes over after a tool ran. A call another provider wrote has none, so it goes with the
// value Google documents for that case, under the key the adapter reads by call id. The adapter fills
// in one of its own only when the model id contains "gemini-3".
const CALL_SIGNATURES = "__gemini_function_call_thought_signatures__";
const FOREIGN_CALL_SIGNATURE = "skip_thought_signature_validator";

/** Whether the message names a provider other than Google. The adapter leaves the name out of a
 * reply it did not stream, so a message with none is not taken for a foreign one. */
function isForeign(m: BaseMessage): boolean {
  if (m.getType() !== "ai") return false;
  const origin = (m as AIMessage).response_metadata?.model_provider;
  return typeof origin === "string" && origin !== GOOGLE;
}

function withTextOnly(m: AIMessage): AIMessage {
  const text: MessageContent = contentToText(m.content);
  return new AIMessage({
    content: text,
    tool_calls: m.tool_calls,
    invalid_tool_calls: m.invalid_tool_calls,
    additional_kwargs: {
      [CALL_SIGNATURES]: Object.fromEntries(
        (m.tool_calls ?? []).map((c) => [c.id, FOREIGN_CALL_SIGNATURE]),
      ),
    },
    response_metadata: m.response_metadata,
    usage_metadata: m.usage_metadata,
    id: m.id,
    name: m.name,
  });
}

/** The history with each foreign assistant turn reduced to its text and signed `tool_calls`. The
 * messages handed in are left as they are: the thread keeps the blocks for the provider that wrote
 * them. */
export function toGeminiHistory(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((m) => (isForeign(m) ? withTextOnly(m as AIMessage) : m));
}
