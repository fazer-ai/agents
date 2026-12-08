import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import { lastAssistantText } from "@/graph/graph";
import { createChatModel, type ResolvedModelConfig } from "@/graph/models";
import { type AgentConfig, buildModelAndGraph } from "@/graph/prepare";
import { makeConfig } from "../utils/agent-config";
import {
  redirectHosts,
  startUnreachableEndpoints,
  type UnreachableEndpoints,
} from "../utils/unreachable-endpoint";

// A primary that got no HTTP response at all, driven through the real factory and the real SDK: the
// agent's model is built by `createChatModel` for the vendor's own host, and that host is redirected
// to an endpoint that resets, refuses or does not resolve. Only the fallback is scripted.

const VENDOR_HOSTS = [
  "generativelanguage.googleapis.com",
  "api.openai.com",
  "api.anthropic.com",
  "api.deepseek.com",
  "openrouter.ai",
  "llm.operator.example",
];

const FALLBACK_MODEL = "fallback-model";

class Answers extends BaseChatModel {
  calls = 0;
  constructor() {
    super({});
  }
  _llmType() {
    return "answers";
  }
  async _generate(): Promise<ChatResult> {
    this.calls += 1;
    const message = new AIMessage("from the fallback");
    return { generations: [{ text: "from the fallback", message }] };
  }
}

let endpoints: UnreachableEndpoints;
beforeAll(async () => {
  endpoints = await startUnreachableEndpoints();
});
afterAll(async () => {
  await endpoints.close();
});

async function turn(
  mc: AgentConfig["mc"],
  target: string,
  over: Partial<AgentConfig> = {},
) {
  const fallback = new Answers();
  const fallbacks: Array<{ failure: string }> = [];
  const cfg = makeConfig({
    mc,
    modelFallback: {
      provider: mc.provider === "openai" ? "anthropic" : "openai",
      model: FALLBACK_MODEL,
      credentialRef: "vault:9",
      baseURL: null,
      timeoutMs: null,
    },
    modelFallbackApiKey: "sk-fallback",
    ...over,
  });
  const restore = redirectHosts(VENDOR_HOSTS, target);
  try {
    const graph = await buildModelAndGraph(cfg, [], {
      makeModel: (m: ResolvedModelConfig) =>
        m.model === FALLBACK_MODEL ? fallback : createChatModel(m),
      checkpointer: new MemorySaver(),
      onModelFallback: (info) => fallbacks.push(info),
    });
    const out = await graph
      .invoke(
        { messages: [new HumanMessage("oi")] },
        { configurable: { thread_id: `unreachable-${crypto.randomUUID()}` } },
      )
      .then(
        (s) => ({ reply: lastAssistantText(s.messages), error: null }),
        (e: Error) => ({ reply: null, error: e.message }),
      );
    return { ...out, fallbackCalls: fallback.calls, fallbacks };
  } finally {
    restore();
  }
}

const FIXED_HOST: Array<{ name: string; mc: AgentConfig["mc"] }> = [
  { name: "google", mc: { provider: "google", model: "gemini-3.6-flash" } },
  { name: "openai", mc: { provider: "openai", model: "gpt-4o-mini" } },
  { name: "anthropic", mc: { provider: "anthropic", model: "claude-x" } },
  { name: "deepseek", mc: { provider: "deepseek", model: "deepseek-chat" } },
  {
    name: "openrouter with no base URL",
    mc: { provider: "openrouter", model: "openai/gpt-4o-mini" },
  },
];

describe("a primary on the vendor's own host that never answered hands the turn over", () => {
  for (const { name, mc } of FIXED_HOST) {
    for (const way of ["reset", "refused", "dns"] as const) {
      test(`${name}, connection ${way}`, async () => {
        const r = await turn(mc, endpoints[way]);
        expect(r.error).toBeNull();
        expect(r.reply).toBe("from the fallback");
        expect(r.fallbackCalls).toBe(1);
        // NOTE: the closed vocabulary is unchanged: the line still says the primary gave no status.
        expect(r.fallbacks.map((f) => f.failure)).toEqual(["provider error"]);
      });
    }
  }
});

describe("an address the operator typed keeps today's behaviour, so a wrong one is not hidden", () => {
  const OPERATOR = "https://llm.operator.example/v1";
  const cases: Array<{
    name: string;
    mc: AgentConfig["mc"];
    over?: Partial<AgentConfig>;
  }> = [
    {
      name: "openai-compatible",
      mc: { provider: "openai-compatible", model: "llama", baseURL: OPERATOR },
    },
    {
      name: "openrouter with a base URL",
      mc: { provider: "openrouter", model: "x/y", baseURL: OPERATOR },
    },
    {
      name: "openrouter with the base URL on its credential",
      mc: { provider: "openrouter", model: "x/y" },
      over: { credentialBaseUrl: OPERATOR },
    },
  ];
  for (const { name, mc, over } of cases) {
    for (const way of ["reset", "refused", "dns"] as const) {
      test(`${name}, connection ${way}`, async () => {
        const r = await turn(mc, endpoints[way], over);
        expect(r.reply).toBeNull();
        expect(r.error).toBe("provider error");
        expect(r.fallbackCalls).toBe(0);
      });
    }
  }
});

describe("a vendor host that DID answer is decided by its status, as before", () => {
  let http: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // NOTE: the native Response: happy-dom's, the global under test, is not one Bun.serve sends.
      fetch: () =>
        new (
          globalThis as unknown as { BunResponse: typeof Response }
        ).BunResponse(
          JSON.stringify({ error: { message: "nope", code: 400 } }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });
  });
  afterAll(() => {
    http.stop(true);
  });

  test("a 400 from Gemini's own host stays on the primary", async () => {
    const r = await turn(
      { provider: "google", model: "gemini-3.6-flash" },
      `http://127.0.0.1:${http.port}`,
    );
    expect(r.error).toBe("HTTP 400");
    expect(r.fallbackCalls).toBe(0);
  });
});
