import {
  AIMessage,
  type BaseMessage,
  type MessageContent,
} from "@langchain/core/messages";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import {
  cleanTranscription,
  quoteMarker,
  quoteSnippet,
  withoutLeadingQuoteMarker,
} from "@/modules/chatwoot/render";

// The agent's reply quoting a message of the conversation (`quote_message`, tools/native.ts). The model
// names the message by its words, never by an id; the tool finds it, records it on the turn, and the
// runtime sends the reply's first message with `in_reply_to`. See docs/chatwoot.md, "Quoting a message".

// What identifies the tool's result in `additional_kwargs`, holding the quoted snippet: out of reach
// of any response body, as `SKIP_REPLY_MARK` (../silence.ts).
export const QUOTE_MARK = "fazer_quote";

export interface QuoteChannel {
  channelType: string | null;
  whatsappProvider: string | null;
}

// Whether the channel turns `in_reply_to` into a quote the customer sees. Only the WhatsApp Cloud API
// for now: the fork sends it as the message's `context` there.
export function channelQuotes(channel: QuoteChannel | undefined): boolean {
  return (
    channel?.channelType === "Channel::Whatsapp" &&
    channel.whatsappProvider === "whatsapp_cloud"
  );
}

const normalized = (s: string): string =>
  s.replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR");

// The text a message is read by: its content, or a voice note's transcription (as
// `buildQuoteResolver` reads it).
function effectiveText(m: ChatwootMessageRow): string {
  return m.content.trim() || cleanTranscription(m.transcribedText ?? "");
}

// The message the customer can see that contains `text`, counted from the newest: `occurrence` 1 is
// the newest match, 2 the one before. Our messages and the customer's both count (a template we sent
// included); a private note, an activity row and a reaction never do. Null when there is no such match.
export function findQuoteTarget(
  rows: readonly ChatwootMessageRow[],
  text: string,
  occurrence: number,
): { id: number; snippet: string } | null {
  const needle = normalized(text);
  if (!needle) return null;
  const matches = rows
    .filter(
      (m) =>
        !m.private &&
        !m.isReaction &&
        (m.messageType === "incoming" ||
          m.messageType === "outgoing" ||
          m.messageType === "template"),
    )
    .map((m) => ({ id: m.id, text: effectiveText(m) }))
    .filter((m) => m.text && normalized(m.text).includes(needle))
    .sort((a, b) => b.id - a.id);
  const hit = matches[occurrence - 1];
  return hit ? { id: hit.id, snippet: quoteSnippet(hit.text) } : null;
}

// On the tool's result, or on the reply itself when the reader does not see the call
// (./agent-view.ts).
function quoteOf(m: BaseMessage): string | null {
  const v = m.additional_kwargs?.[QUOTE_MARK];
  return typeof v === "string" && v ? v : null;
}

function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  const first = content.find(
    (b) => typeof b === "object" && b !== null && "text" in b,
  ) as { text?: unknown } | undefined;
  return typeof first?.text === "string" ? first.text : "";
}

// The first text of the message rewritten, wherever it lives: `content`, and the Responses API's raw
// `output` that `@langchain/openai` replays instead of it.
function rewriteFirstText(
  ai: AIMessage,
  rewrite: (text: string) => string,
): AIMessage {
  let done = false;
  const content: MessageContent =
    typeof ai.content === "string"
      ? rewrite(ai.content)
      : (ai.content.map((b) => {
          if (done || typeof b !== "object" || b === null || !("text" in b))
            return b;
          done = true;
          return { ...b, text: rewrite(String(b.text)) };
        }) as MessageContent);
  const meta = ai.response_metadata;
  let outputDone = false;
  const output = Array.isArray(meta?.output)
    ? (meta.output as { content?: unknown }[]).map((item) => {
        if (outputDone || !Array.isArray(item?.content)) return item;
        return {
          ...item,
          content: (item.content as { type?: unknown; text?: unknown }[]).map(
            (part) => {
              if (
                outputDone ||
                (part?.type !== "output_text" && part?.type !== "text") ||
                typeof part.text !== "string"
              )
                return part;
              outputDone = true;
              return { ...part, text: rewrite(part.text) };
            },
          ),
        };
      })
    : undefined;
  return new AIMessage({
    ...(typeof ai.id === "string" ? { id: ai.id } : {}),
    content,
    tool_calls: ai.tool_calls,
    invalid_tool_calls: ai.invalid_tool_calls,
    additional_kwargs: ai.additional_kwargs,
    response_metadata: output ? { ...meta, output } : meta,
    ...(ai.usage_metadata ? { usage_metadata: ai.usage_metadata } : {}),
    ...(ai.name ? { name: ai.name } : {}),
  });
}

// The history as the model reads it: the reply a quote went out with shows the quote the way a
// customer's does, `<em resposta a: "…">` ahead of the text. That reply is the first assistant text
// after the tool's marked result, before the next person's message. Rendered on the way to the
// provider and never into the checkpoint, as `datedHistory` (./history-dates.ts). A marker the model
// wrote itself at the top of a reply is taken out first, so it is never read twice or read as ours.
export function quotedHistory(messages: BaseMessage[]): BaseMessage[] {
  let pending: string | null = null;
  return messages.map((m) => {
    const type = m.getType();
    if (type === "human") {
      pending = null;
      return m;
    }
    const quoted = quoteOf(m);
    if (quoted) pending = quoted;
    if (type !== "ai") return m;
    const text = textOf(m.content);
    if (!text.trim()) return m;
    const marker = pending ? quoteMarker(pending) : null;
    pending = null;
    const bare = withoutLeadingQuoteMarker(text);
    if (!marker && bare === text) return m;
    return rewriteFirstText(m as AIMessage, (t) => {
      const own = withoutLeadingQuoteMarker(t);
      return marker ? `${marker}\n${own}` : own;
    });
  });
}
