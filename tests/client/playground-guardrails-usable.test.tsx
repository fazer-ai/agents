/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { usePlaygroundChat } from "@/client/pages/agents/usePlaygroundChat";
import { until } from "@/tests/utils/poll";

// The playground's "Run guardrails" switch shows off, and cannot be turned on, when the guardrails
// cannot run (a compatible chat model with no endpoint, say). The bug it catches: the turn still
// asked the server for guardrails, since the hook sent its own switch state, which defaults to on,
// so the server ran a gate the operator saw switched off.

const realFetch = globalThis.fetch;
const posted: unknown[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/playground") && init?.method === "POST")
    posted.push(JSON.parse(String(init.body ?? "{}")));
  const body = url.endsWith("/playground/threads")
    ? { threadId: "1:playground:7:fresh" }
    : url.endsWith("/playground")
      ? { reply: "ok", turns: [] }
      : { sessions: [] };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;

afterEach(() => {
  cleanup();
  posted.length = 0;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("a turn asks for guardrails only when the switch can be on", async () => {
  const sent: unknown[] = [];
  for (const guardrailsUsable of [false, true]) {
    const hook = renderHook(() =>
      usePlaygroundChat("7", false, { guardrailsUsable }),
    );
    act(() => hook.result.current.setInput("oi"));
    await act(async () => {
      await hook.result.current.send();
    });
    await until("the turn's request", () => posted.length > 0);
    sent.push((posted[0] as { guardrails?: unknown }).guardrails);
    cleanup();
    posted.length = 0;
  }
  expect(sent).toEqual([false, true]);
});
