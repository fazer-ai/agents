import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  BaseChatModel,
  type BindToolsInput,
} from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import { buildAgentGraph } from "@/graph/graph";
import { REDACTED } from "@/graph/langfuse-otel";
import {
  buildLangfuseHandler,
  buildToolTraceMetadata,
  type LangfuseConfig,
  setLangfuseDeliveryRetryForTest,
  shutdownLangfuseClients,
} from "@/graph/observability";
import { acted } from "@/graph/tools/call-scope";
import { failableTool } from "@/graph/tools/failure";
import { markedSensitive, markSensitiveTool } from "@/graph/tools/sensitive";
import {
  type FlatSpan,
  LANGFUSE_OTLP_PATH,
  otlpBodyText,
  otlpSpans,
} from "../utils/otlp-capture";

// The Langfuse half of the sensitive switch: with `sendContent` on, a sensitive tool's span is sent with its
// input and output redacted, and so is every other span of the turn that carries its call or its
// result (the generation that read the result above all), while a plain tool's span in the same turn
// keeps its content. Captured at the OTLP endpoint, from a real graph run, after the drain.

let posted: { url: string; body: string }[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  setLangfuseDeliveryRetryForTest({ fetchRetryCount: 0, fetchRetryDelay: 1 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("http://lf-")) return realFetch(input, init);
    posted.push({ url, body: otlpBodyText(init?.body) });
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(async () => {
  await shutdownLangfuseClients();
  posted = [];
});

afterAll(() => {
  globalThis.fetch = realFetch;
  setLangfuseDeliveryRetryForTest(undefined);
});

const ARG_HIDDEN = "ARG-HIDDEN-2b7e";
const RESULT_HIDDEN = "RESULT-HIDDEN-e801";
const ARG_OPEN = "ARG-OPEN-19ac";
const RESULT_OPEN = "RESULT-OPEN-6f4d";
const REDACTED_ATTR = JSON.stringify(REDACTED);

// A real chat model, so the Langfuse handler sees each generation start and end. First call asks for
// both tools in one batch, every later call answers in text. Records what each call was sent.
class BatchThenReplyModel extends BaseChatModel {
  seen: BaseMessage[][] = [];
  calls = 0;
  _llmType() {
    return "fake-batch";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this as never;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    this.calls += 1;
    const message =
      this.calls === 1
        ? new AIMessage({
            content: "",
            tool_calls: [
              { name: "lookup_patient", args: { nome: ARG_HIDDEN }, id: "c1" },
              { name: "lookup_hours", args: { q: ARG_OPEN }, id: "c2" },
            ],
          })
        : new AIMessage("tudo certo");
    return { generations: [{ text: "", message }] };
  }
}

// A provider that rejects the prompt and quotes it back in the error, as some do.
class RejectingModel extends BaseChatModel {
  _llmType() {
    return "fake-rejecting";
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    throw new Error(`invalid request: ${String(messages[0]?.content)}`);
  }
}

// A generation whose call to the sensitive tool did not parse: it lives only in `invalid_tool_calls`,
// with the arguments quoted in the narration beside it.
class MalformedCallModel extends BaseChatModel {
  _llmType() {
    return "fake-malformed";
  }
  async _generate(): Promise<ChatResult> {
    const message = new AIMessage({
      content: `vou conferir ${ARG_HIDDEN}`,
      invalid_tool_calls: [
        {
          name: "lookup_patient",
          args: `{"nome": "${ARG_HIDDEN}`,
          id: "c1",
          error: "unterminated",
          type: "invalid_tool_call",
        },
      ],
    });
    return { generations: [{ text: "", message }] };
  }
}

function tools(sensitive: boolean, throws = false): StructuredToolInterface[] {
  const secret = failableTool(
    async () => {
      if (throws) throw new Error(`lookup failed for ${ARG_HIDDEN}`);
      return acted(`found ${RESULT_HIDDEN}`);
    },
    {
      name: "lookup_patient",
      description: "identity check",
      schema: z.object({ nome: z.string() }),
    },
  );
  const open = failableTool(async () => acted(`found ${RESULT_OPEN}`), {
    name: "lookup_hours",
    description: "opening hours",
    schema: z.object({ q: z.string() }),
  });
  return [sensitive ? markSensitiveTool(secret) : secret, open];
}

const cfg: LangfuseConfig = {
  publicKey: "pk-lf-s",
  secretKey: "sk-lf-s",
  baseUrl: "http://lf-s.test",
  sendContent: true,
};

async function runTurns(
  sensitive: boolean,
  turns: number,
  secondary = false,
  throws = false,
  opts: { laterWithout?: boolean; secondaryFails?: boolean } = {},
) {
  const toolset = tools(sensitive, throws);
  const model = new BatchThenReplyModel({});
  const checkpointer = new MemorySaver();
  const graphOf = (ts: StructuredToolInterface[]) =>
    buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model,
      systemPrompt: "Você é prestativa.",
      checkpointer,
      tools: ts,
    });
  // After the first turn the sensitive tool can be gone from the toolset (grant removed, renamed,
  // deleted) while the thread's history still holds its call and result.
  const later = opts.laterWithout ? toolset.slice(1) : toolset;
  const threadId = `lf-sens-${crypto.randomUUID()}`;
  const traceIds: string[] = [];
  for (let i = 0; i < turns; i++) {
    const turnId = crypto.randomUUID();
    traceIds.push(turnId.replace(/-/g, ""));
    const ts = i === 0 ? toolset : later;
    const graph = graphOf(ts);
    const handler = buildLangfuseHandler(cfg, {
      tenantId: 7n,
      threadId,
      turnId,
      ...buildToolTraceMetadata(ts, false),
    });
    await graph.invoke(
      { messages: [new HumanMessage(i === 0 ? "oi" : "e agora?")] },
      {
        configurable: { thread_id: threadId },
        callbacks: [handler as never],
      },
    );
    if (secondary) {
      // A guardrail reviewing the turn: its own handler, no tool names, the result quoted as text.
      const review = buildLangfuseHandler(cfg, {
        tenantId: 7n,
        threadId,
        turnId,
        updateRoot: false,
      });
      const reviewer = opts.secondaryFails
        ? new RejectingModel({})
        : new FakeListChatModel({ responses: ["clean"] });
      await reviewer
        .invoke(`review this reply against: found ${RESULT_HIDDEN}`, {
          callbacks: [review as never],
        })
        .catch(() => undefined);
    }
  }
  await shutdownLangfuseClients();
  const bodies = posted
    .filter((p) => p.url === `http://lf-s.test${LANGFUSE_OTLP_PATH}`)
    .map((p) => p.body);
  return { model, spans: otlpSpans(bodies), traceIds, raw: bodies.join("") };
}

const IN = "langfuse.observation.input";
const OUT = "langfuse.observation.output";
const TYPE = "langfuse.observation.type";

function toolSpan(spans: FlatSpan[], name: string): FlatSpan {
  const s = spans.find((x) => x.attrs[TYPE] === "tool" && x.name === name);
  if (!s) throw new Error(`no tool span ${name}`);
  return s;
}

function everything(spans: FlatSpan[]): string {
  return JSON.stringify(spans.map((s) => s.attrs));
}

describe("sensitive tools in Langfuse (sendContent on)", () => {
  test("the sensitive tool's span is redacted, the plain tool's is whole, and no span of the turn carries the secret", async () => {
    const { model, spans, raw } = await runTurns(true, 1);

    const secret = toolSpan(spans, "lookup_patient");
    expect(secret.attrs[IN]).toBe(REDACTED_ATTR);
    expect(secret.attrs[OUT]).toBe(REDACTED_ATTR);

    const open = toolSpan(spans, "lookup_hours");
    expect(String(open.attrs[IN])).toContain(ARG_OPEN);
    expect(String(open.attrs[OUT])).toContain(RESULT_OPEN);

    // The generation that read both results, whole input redacted (the sensitive result is in it).
    const generations = spans.filter((s) => s.attrs[TYPE] === "generation");
    expect(generations.length).toBe(2);
    for (const g of generations) expect(g.attrs[IN]).toBe(REDACTED_ATTR);

    expect(everything(spans)).not.toContain(ARG_HIDDEN);
    expect(everything(spans)).not.toContain(RESULT_HIDDEN);
    expect(raw).not.toContain(ARG_HIDDEN);
    expect(raw).not.toContain(RESULT_HIDDEN);

    // The model itself still read the sensitive result.
    const read = (model.seen[1] ?? [])
      .filter((m): m is ToolMessage => m instanceof ToolMessage)
      .map((m) => String(m.content))
      .join("|");
    expect(read).toContain(RESULT_HIDDEN);
  });

  test("a later turn whose history replays the sensitive call does not send it either", async () => {
    const { spans, traceIds, raw } = await runTurns(true, 2);
    const later = spans.filter((s) => s.traceId === traceIds[1]);
    expect(later.length).toBeGreaterThan(0);
    expect(everything(later)).not.toContain(ARG_HIDDEN);
    expect(everything(later)).not.toContain(RESULT_HIDDEN);
    expect(raw).not.toContain(RESULT_HIDDEN);
  });

  test("a secondary call of the same turn that quotes the result as plain text is sent redacted too", async () => {
    const { spans, raw } = await runTurns(true, 1, true);
    const review = spans.filter(
      (s) =>
        s.attrs[TYPE] === "generation" &&
        String(s.attrs["langfuse.observation.model.parameters"] ?? "") !== "" &&
        s.name !== "BatchThenReplyModel",
    );
    expect(review.length).toBeGreaterThan(0);
    expect(raw).not.toContain(RESULT_HIDDEN);
  });

  test("a later turn replays the call after the tool left the toolset, and still does not send it", async () => {
    const { spans, traceIds, raw } = await runTurns(true, 2, false, false, {
      laterWithout: true,
    });
    const later = spans.filter((s) => s.traceId === traceIds[1]);
    expect(later.some((s) => s.attrs[TYPE] === "generation")).toBe(true);
    expect(everything(later)).not.toContain(ARG_HIDDEN);
    expect(everything(later)).not.toContain(RESULT_HIDDEN);
    expect(raw).not.toContain(ARG_HIDDEN);
    expect(raw).not.toContain(RESULT_HIDDEN);
  });

  test("a secondary call whose provider rejects the prompt and quotes it sends no error text with the result", async () => {
    const { raw } = await runTurns(true, 1, true, false, {
      secondaryFails: true,
    });
    // The rejected call was sent, its error status included, with the text redacted.
    expect(raw).toContain("RejectingModel");
    expect(raw).toContain("langfuse.observation.status_message");
    expect(raw).not.toContain(RESULT_HIDDEN);
  });

  test("a sensitive tool that throws sends neither its input nor its error text", async () => {
    const { spans, raw } = await runTurns(true, 1, false, true);
    const secret = toolSpan(spans, "lookup_patient");
    expect(secret.attrs[IN]).toBe(REDACTED_ATTR);
    expect(raw).not.toContain(ARG_HIDDEN);
  });

  test("an unanswered call marked sensitive, replayed after its tool left the toolset, is not sent", async () => {
    // A turn cut off between the step and its answer: the checkpoint holds the marked step alone.
    const step = markedSensitive(
      new AIMessage({
        content: "",
        tool_calls: [
          { name: "renamed_since", args: { nome: ARG_HIDDEN }, id: "c1" },
        ],
      }),
    );
    const handler = buildLangfuseHandler(cfg, {
      tenantId: 7n,
      threadId: `lf-sens-${crypto.randomUUID()}`,
      turnId: crypto.randomUUID(),
    });
    await new FakeListChatModel({ responses: ["oi"] }).invoke(
      [new HumanMessage("oi"), step, new HumanMessage("e agora?")],
      { callbacks: [handler as never] },
    );
    await shutdownLangfuseClients();
    const raw = posted
      .filter((p) => p.url === `http://lf-s.test${LANGFUSE_OTLP_PATH}`)
      .map((p) => p.body)
      .join("");
    expect(raw).toContain("FakeListChatModel");
    expect(raw).not.toContain(ARG_HIDDEN);
  });

  test("a handler told to redact everything sends no content, whatever sendContent says", async () => {
    // An input screening whose context window was cut from a thread holding a sensitive result: the
    // window is flattened text, so the gate decides and the handler redacts every span.
    const handler = buildLangfuseHandler(cfg, {
      tenantId: 7n,
      threadId: `lf-sens-${crypto.randomUUID()}`,
      turnId: crypto.randomUUID(),
      updateRoot: false,
      redactAll: true,
    });
    await new FakeListChatModel({ responses: ["clean"] }).invoke(
      `judge this, with context: ${RESULT_HIDDEN}`,
      { callbacks: [handler as never] },
    );
    await shutdownLangfuseClients();
    const raw = posted
      .filter((p) => p.url === `http://lf-s.test${LANGFUSE_OTLP_PATH}`)
      .map((p) => p.body)
      .join("");
    expect(raw).toContain("FakeListChatModel");
    expect(raw).not.toContain(RESULT_HIDDEN);
  });

  test("a generation that asks for the tool only through an unparsed call is sent redacted", async () => {
    const handler = buildLangfuseHandler(cfg, {
      tenantId: 7n,
      threadId: `lf-sens-${crypto.randomUUID()}`,
      turnId: crypto.randomUUID(),
      sensitiveTools: ["lookup_patient"],
    });
    await new MalformedCallModel({}).invoke([new HumanMessage("oi")], {
      callbacks: [handler as never],
    });
    await shutdownLangfuseClients();
    const raw = posted
      .filter((p) => p.url === `http://lf-s.test${LANGFUSE_OTLP_PATH}`)
      .map((p) => p.body)
      .join("");
    expect(raw).toContain("MalformedCallModel");
    expect(raw).not.toContain(ARG_HIDDEN);
  });

  test("with the flag off the same turn is sent whole", async () => {
    const { spans } = await runTurns(false, 1);
    const all = everything(spans);
    expect(all).toContain(ARG_HIDDEN);
    expect(all).toContain(RESULT_HIDDEN);
    expect(String(toolSpan(spans, "lookup_patient").attrs[OUT])).toContain(
      RESULT_HIDDEN,
    );
  });
});
