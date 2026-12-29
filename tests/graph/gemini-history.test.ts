import { afterEach, describe, expect, test } from "bun:test";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { toGeminiHistory } from "@/graph/gemini-history";
import { createChatModel } from "@/graph/models";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

type Part = Record<string, unknown>;

// The `contents` Gemini is sent for a history, read off the request itself.
async function sentParts(
  history: BaseMessage[],
  { stream = false }: { stream?: boolean } = {},
): Promise<Part[][]> {
  let body: { contents: { parts: Part[] }[] } | undefined;
  const reply = {
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
  };
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return stream
      ? new Response(`data: ${JSON.stringify(reply)}\r\n\r\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      : Response.json(reply);
  }) as unknown as typeof fetch;
  const model = createChatModel({
    provider: "google",
    model: "gemini-2.5-flash",
    apiKey: "test",
    maxRetries: 0,
  });
  if (stream) for await (const _ of await model.stream(history));
  else await model.invoke(history);
  return (body?.contents ?? []).map((c) => c.parts);
}

const claudeTurn = () =>
  new AIMessage({
    id: "a1",
    content: [
      { type: "thinking", thinking: "Look it up.", signature: "claude-sig" },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "t1", name: "get_order", input: { id: 7 } },
    ],
    tool_calls: [{ id: "t1", name: "get_order", args: { id: 7 } }],
    response_metadata: { model_provider: "anthropic" },
  });

const afterClaude = () => [
  new HumanMessage("Where is my order?"),
  claudeTurn(),
  new ToolMessage({ content: "shipped", tool_call_id: "t1" }),
  new AIMessage({
    content: [
      { type: "thinking", thinking: "Done.", signature: "claude-sig-2" },
      { type: "text", text: "It shipped." },
    ],
    response_metadata: { model_provider: "anthropic" },
  }),
  new HumanMessage("Thanks. When?"),
];

describe("a thread with turns another provider wrote, sent to Gemini", () => {
  for (const stream of [false, true]) {
    test(`a Claude turn goes as its text and one call (stream: ${stream})`, async () => {
      const parts = await sentParts(afterClaude(), { stream });
      expect(parts[1]).toEqual([
        { text: "Checking." },
        {
          functionCall: { name: "get_order", args: { id: 7 } },
          thoughtSignature: "skip_thought_signature_validator",
        },
      ]);
      expect(parts[3]).toEqual([{ text: "It shipped." }]);
      expect(JSON.stringify(parts)).not.toContain("claude-sig");
    });
  }

  // A fallback takes over between the tool result and the answer, where Gemini refuses a call with
  // no signature. The content is a string on Chat Completions and a list of blocks elsewhere.
  const parallel = [
    { id: "c1", name: "get_order", args: { id: 7 } },
    { id: "c2", name: "get_order", args: { id: 8 } },
  ];
  for (const [provider, content] of [
    ["openai", "Checking."],
    ["deepseek", ""],
    ["openai", [{ type: "text", text: "Checking." }]],
  ] as const) {
    test(`every call of an unfinished ${provider} turn is signed (content: ${JSON.stringify(content)})`, async () => {
      const parts = await sentParts([
        new HumanMessage("Where are my orders?"),
        new AIMessage({
          content: content as AIMessage["content"],
          tool_calls: parallel,
          response_metadata: { model_provider: provider },
        }),
        ...parallel.map(
          (c) => new ToolMessage({ content: "shipped", tool_call_id: c.id }),
        ),
      ]);
      expect(parts[1]).toEqual([
        ...(content === "" ? [] : [{ text: "Checking." }]),
        ...parallel.map(({ name, args }) => ({
          functionCall: { name, args },
          thoughtSignature: "skip_thought_signature_validator",
        })),
      ]);
    });
  }

  // With LC_OUTPUT_VERSION=v1 the stored turn carries `output_version`, which makes a message built
  // with it repeat its calls as content blocks.
  test("a turn stored as standard content still sends each call once", async () => {
    const parts = await sentParts([
      new HumanMessage("Where is my order?"),
      new AIMessage({
        content: [{ type: "text", text: "Checking." }],
        tool_calls: [{ id: "t1", name: "get_order", args: { id: 7 } }],
        response_metadata: { model_provider: "openai", output_version: "v1" },
      }),
      new ToolMessage({ content: "shipped", tool_call_id: "t1" }),
    ]);
    expect(parts[1]).toEqual([
      { text: "Checking." },
      {
        functionCall: { name: "get_order", args: { id: 7 } },
        thoughtSignature: "skip_thought_signature_validator",
      },
    ]);
  });

  test("Gemini's own calls keep the signatures they came with", async () => {
    // As the adapter stores them: one signature, on the first of the parallel calls.
    for (const response_metadata of [{ model_provider: "google-genai" }, {}]) {
      const parts = await sentParts([
        new HumanMessage("Where are my orders?"),
        new AIMessage({
          content: "",
          tool_calls: parallel,
          additional_kwargs: {
            __gemini_function_call_thought_signatures__: { c1: "gemini-sig" },
          },
          response_metadata,
        }),
        ...parallel.map(
          (c) => new ToolMessage({ content: "shipped", tool_call_id: c.id }),
        ),
      ]);
      expect(parts[1]).toEqual([
        {
          functionCall: { name: "get_order", args: { id: 7 } },
          thoughtSignature: "gemini-sig",
        },
        { functionCall: { name: "get_order", args: { id: 8 } } },
      ]);
    }
  });

  test("a block the adapter does not know no longer fails the call", async () => {
    const parts = await sentParts([
      new HumanMessage("Hi"),
      new AIMessage({
        content: [
          { type: "redacted_thinking", data: "x" },
          { type: "text", text: "Hello." },
        ],
        response_metadata: { model_provider: "anthropic" },
      }),
      new HumanMessage("Bye"),
    ]);
    expect(parts[1]).toEqual([{ text: "Hello." }]);
  });

  test("Gemini's own turn keeps its thinking and its signature", async () => {
    const own = {
      content: [
        { type: "thinking", thinking: "Hm.", signature: "gemini-sig" },
        { type: "text", text: "Hello." },
      ],
    };
    const kept = [
      { text: "Hm.", thought: true, thoughtSignature: "gemini-sig" },
      { text: "Hello." },
    ];
    // A streamed reply names its provider; one that was not streamed does not.
    for (const response_metadata of [{ model_provider: "google-genai" }, {}]) {
      const parts = await sentParts([
        new HumanMessage("Hi"),
        new AIMessage({ ...own, response_metadata }),
        new HumanMessage("Bye"),
      ]);
      expect(parts[1]).toEqual(kept);
    }
  });

  test("the thread's messages are not changed", () => {
    const history = afterClaude();
    const sent = toGeminiHistory(history);
    expect(history[1]?.content).toEqual(claudeTurn().content);
    expect(history[1]?.additional_kwargs).toEqual({});
    expect(sent[0]).toBe(history[0] as BaseMessage);
    expect(sent[1]?.id).toBe("a1");
  });
});
