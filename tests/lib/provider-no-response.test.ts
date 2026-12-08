import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { dialsVendorHost } from "@/graph/model-endpoint";
import { isFallbackWorthy } from "@/graph/model-fallback";
import { createChatModel, type ResolvedModelConfig } from "@/graph/models";
import { gotNoResponse, providerFailure } from "@/lib/provider-failure";
import {
  redirectHosts,
  startUnreachableEndpoints,
  type UnreachableEndpoints,
} from "../utils/unreachable-endpoint";

// The errors each provider SDK raises when no HTTP response arrived, raised for real: the factory's
// client for the vendor's own host, redirected to an endpoint that resets, refuses or does not
// resolve. A bump that changes one of these shapes fails here.

const SDKS: Array<{ name: string; mc: ResolvedModelConfig; host: string }> = [
  {
    name: "openai (the OpenAI SDK, shared by deepseek and openrouter)",
    mc: {
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "k",
      maxRetries: 0,
    },
    host: "api.openai.com",
  },
  {
    name: "anthropic",
    mc: {
      provider: "anthropic",
      model: "claude-x",
      apiKey: "k",
      maxRetries: 0,
    },
    host: "api.anthropic.com",
  },
  {
    name: "google",
    mc: { provider: "google", model: "gemini-x", apiKey: "k", maxRetries: 0 },
    host: "generativelanguage.googleapis.com",
  },
];

async function raised(mc: ResolvedModelConfig, host: string, target: string) {
  const restore = redirectHosts([host], target);
  try {
    await createChatModel(mc).invoke("oi");
  } catch (err) {
    return err;
  } finally {
    restore();
  }
  throw new Error("the call did not fail");
}

let endpoints: UnreachableEndpoints;
let hang: net.Server;
let hangUrl: string;
let http: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  endpoints = await startUnreachableEndpoints();
  hang = net.createServer(() => {});
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
  hangUrl = `http://127.0.0.1:${(hang.address() as net.AddressInfo).port}`;
  http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new (
        globalThis as unknown as { BunResponse: typeof Response }
      ).BunResponse(JSON.stringify({ error: { message: "x" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
  });
});
afterAll(async () => {
  await endpoints.close();
  hang.close();
  http.stop(true);
});

describe("a call that got no HTTP response", () => {
  for (const sdk of SDKS) {
    for (const way of ["reset", "refused", "dns"] as const) {
      test(`${sdk.name}, connection ${way}`, async () => {
        const err = await raised(sdk.mc, sdk.host, endpoints[way]);
        expect(gotNoResponse(err)).toBe(true);
        expect(providerFailure(err)).toBe("provider error");
        expect(isFallbackWorthy(err, { vendorHost: true })).toBe(true);
        expect(isFallbackWorthy(err, { vendorHost: false })).toBe(false);
      });
    }
  }
});

describe("what is not a missing response", () => {
  for (const sdk of SDKS) {
    test(`${sdk.name}, an answered 503 is read by its status`, async () => {
      const err = await raised(
        sdk.mc,
        sdk.host,
        `http://127.0.0.1:${http.port}`,
      );
      expect(gotNoResponse(err)).toBe(false);
      expect(providerFailure(err)).toBe("HTTP 503");
    });
  }

  test("the OpenAI SDK's own timeout is a timeout, not a missing response", async () => {
    const err = await raised(
      {
        provider: "openai",
        model: "gpt-4o-mini",
        apiKey: "k",
        maxRetries: 0,
        timeoutMs: 50,
      },
      "api.openai.com",
      hangUrl,
    );
    expect(providerFailure(err)).toBe("timeout");
    expect(gotNoResponse(err)).toBe(false);
  });

  test("a request the Gemini SDK refuses before dialing", () => {
    let err: unknown;
    try {
      new GoogleGenerativeAI("k")
        .getGenerativeModel({ model: "gemini-x" })
        .startChat({ history: [{ role: "model", parts: [{ text: "x" }] }] });
    } catch (e) {
      err = e;
    }
    expect((err as Error).constructor.name).toBe("GoogleGenerativeAIError");
    expect(gotNoResponse(err)).toBe(false);
    expect(isFallbackWorthy(err, { vendorHost: true })).toBe(false);
  });

  test("an Error that only CALLS itself a connection error", () => {
    const err = Object.assign(new Error("Connection error."), {
      name: "APIConnectionError",
    });
    expect(gotNoResponse(err)).toBe(false);
  });

  test("not an Error, including a rejection with nothing in it", () => {
    expect(gotNoResponse("Connection error.")).toBe(false);
    expect(gotNoResponse(undefined)).toBe(false);
    expect(isFallbackWorthy(null, { vendorHost: true })).toBe(false);
  });
});

describe("which configurations dial the vendor's own host", () => {
  const ROWS: Array<[string, string | null | undefined, boolean]> = [
    ["openai", undefined, true],
    ["openai", "https://ignored.example", true],
    ["anthropic", undefined, true],
    ["google", "https://ignored.example", true],
    ["deepseek", undefined, true],
    ["openrouter", undefined, true],
    ["openrouter", null, true],
    ["openrouter", "", true],
    ["openrouter", "   ", true],
    ["openrouter", "https://router.operator.example/v1", false],
    ["openai-compatible", "https://llm.operator.example/v1", false],
    ["openai-compatible", undefined, false],
  ];
  for (const [provider, baseURL, vendor] of ROWS) {
    test(`${provider} with base URL ${JSON.stringify(baseURL)} → ${vendor ? "vendor" : "operator"}`, () => {
      expect(dialsVendorHost(provider, baseURL)).toBe(vendor);
    });
  }
});
