/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { ModelPicker } from "@/client/components/ModelPicker";
import { until } from "@/tests/utils/poll";

// An empty model field still displays text, and the operator reads that text as "the model this
// will use". A fixed literal for every provider would show an Anthropic guardrail with nothing
// selected an OpenAI model, so a whole config could look configured and screen nothing. The
// placeholder names the model the runtime would actually fall back to. No credentialRef here, so the picker's loader returns [] without touching the network.
//
// NOTE: The assertion reduces to a string BEFORE expect. A failing expectation that holds a DOM node
// serializes a cyclic happy-dom tree and stalls the runner.
function shownFor(
  provider: string,
  capability?: "chat" | "transcription" | "vision",
  placeholder?: string,
): string {
  render(
    <ModelPicker
      value=""
      onChange={() => {}}
      provider={provider}
      capability={capability}
      placeholder={placeholder}
      aria-label="model"
    />,
  );
  return screen.getByLabelText("model").textContent ?? "";
}

describe("ModelPicker placeholder", () => {
  afterEach(() => cleanup());

  test("names the provider's own default, not OpenAI's", () => {
    expect(shownFor("anthropic")).toContain("claude-sonnet-5-5");
  });

  // Empty is a real choice here (single-model servers ignore the requested name), so naming a model
  // would be the lie in the other direction.
  test("promises no model where the server picks one", () => {
    const shown = shownFor("openai-compatible");
    expect([shown.includes("gpt"), shown.length > 0]).toEqual([false, true]);
  });

  // PROVIDER_DEFAULT_MODEL is a chat table; showing a chat model where a transcription model goes
  // would name something that will never be sent.
  test("promises no chat model for a non-chat capability", () => {
    expect(shownFor("openai", "transcription")).toBe("Provider default");
  });

  // The vision and STT tabs pass `X_DEFAULT_MODEL[provider] ?? ""`, and for openai-compatible those
  // tables hold "" on purpose: no default exists and the endpoint needs a named model. An empty
  // placeholder from a caller is a decision, not an omission, so it must survive verbatim.
  test("keeps a caller's empty placeholder instead of promising a default", () => {
    expect(shownFor("openai-compatible", "vision", "")).toBe("");
  });

  test("keeps a caller's non-empty placeholder", () => {
    expect(shownFor("openai", "vision", "gpt-4o")).toContain("gpt-4o");
  });
});

// The bug it catches: a keyless OpenAI-compatible endpoint asked for a list under a capability the
// listing does not serve it under (vision), which the server refuses, so a selectable configuration
// shows a failed model list.
describe("ModelPicker keyless listing", () => {
  afterEach(() => cleanup());

  // The bug it catches: a pasted endpoint with a trailing space listed at `/v1%20/models`, and a
  // blank one asked at all, while the runtime dials the trimmed address.
  test("lists a keyless endpoint at its trimmed address, and a blank one not at all", async () => {
    const realFetch = globalThis.fetch;
    const asked: (string | undefined)[] = [];
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      asked.push(
        (JSON.parse(String(init?.body ?? "{}")) as { baseURL?: string })
          .baseURL,
      );
      return new Response(JSON.stringify({ models: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    try {
      for (const baseURL of ["   ", "http://trim.local/v1 "]) {
        render(
          <ModelPicker
            value=""
            onChange={() => {}}
            provider="openai-compatible"
            baseURL={baseURL}
            capability="chat"
            aria-label={`model-${baseURL}`}
          />,
        );
      }
      await until("the padded endpoint's request", () => asked.length >= 1);
      expect(asked).toEqual(["http://trim.local/v1"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("asks a keyless compatible endpoint for chat and transcription, never for vision", async () => {
    const realFetch = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      asked.push(
        (JSON.parse(String(init?.body ?? "{}")) as { capability: string })
          .capability,
      );
      return new Response(JSON.stringify({ models: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    try {
      // A second chat picker, rendered after the vision one, is the sentinel: once its request has
      // arrived, a vision request issued by the same path in render order would have arrived too.
      for (const capability of [
        "chat",
        "transcription",
        "vision",
        "chat",
      ] as const) {
        render(
          <ModelPicker
            value=""
            onChange={() => {}}
            provider="openai-compatible"
            baseURL={`http://${capability}.local/v1`}
            capability={capability}
            aria-label={`model-${capability}`}
          />,
        );
      }
      await until("the sentinel picker's request", () => asked.length >= 3);
      expect(asked.sort()).toEqual(["chat", "chat", "transcription"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
