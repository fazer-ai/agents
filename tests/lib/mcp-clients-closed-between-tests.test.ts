import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import config from "@/config";
import { loadMcpToolsForAgent } from "@/graph/tools/mcp";

// A turn leaves its MCP client open in a process-wide cache. Once the server is gone, that client asks
// for its stream again through `globalThis.fetch`, which by then is the fake of another test. The hook in
// tests/setup.ts closes the clients after each test. Here the first test leaves one behind against a
// server that then stops, and the second runs a fake for longer than the client waits to reconnect.

const FIXTURE = new URL(
  "../fixtures/mcp/header-echo-server.ts",
  import.meta.url,
).pathname;
const NATIVE = ["fetch", "Headers", "AbortController", "AbortSignal"] as const;
const g = globalThis as unknown as Record<string, unknown>;
const domGlobals = Object.fromEntries(NATIVE.map((k) => [k, g[k]]));
const privateBefore = config.ssrf.allowPrivateTargets;
// The SDK waits 1s before its first attempt.
const PAST_THE_FIRST_RECONNECT_MS = 1_500;

let proc: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;

function cached(): Map<string, unknown> | undefined {
  return (
    globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>
  )[Symbol.for("fazerai.mcp.clients")];
}

describe("an MCP client a test leaves open", () => {
  beforeAll(async () => {
    config.ssrf.allowPrivateTargets = true;
    // The transport needs a real socket, so this runs on the natives tests/dom-setup.ts kept.
    for (const k of NATIVE) g[k] = g[`Bun${k[0]?.toUpperCase()}${k.slice(1)}`];
    proc = Bun.spawn(["bun", FIXTURE], { stdout: "pipe", stderr: "inherit" });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let out = "";
    while (!port) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the MCP fixture did not start");
      out += decoder.decode(value, { stream: true });
      port = Number(/"port":(\d+)/.exec(out)?.[1] ?? 0);
    }
    reader.releaseLock();
  });

  afterAll(() => {
    proc?.kill();
    config.ssrf.allowPrivateTargets = privateBefore;
    for (const k of NATIVE) g[k] = domGlobals[k];
  });

  test("is in the cache while that test runs", async () => {
    const tools = await loadMcpToolsForAgent(
      1n,
      [
        {
          connId: 901n,
          name: "left-open",
          transport: "streamableHttp",
          url: `http://127.0.0.1:${port}/mcp`,
          command: null,
          secret: null,
          credentialBaseUrl: null,
          credentialKind: null,
          credentialParamName: null,
          enabledTools: ["whoami"],
          headers: {},
        },
      ],
      { allowHttp: true, context: {} },
    );
    expect(tools).toHaveLength(1);
    expect(cached()?.has("1:901")).toBe(true);
  });

  test("makes no request through the next test's fake fetch once its server is gone", async () => {
    expect(cached()?.size).toBe(0);
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      calls.push(String(url));
      return Response.json({});
    }) as unknown as typeof fetch;
    proc?.kill();
    await proc?.exited;
    await new Promise((resolve) =>
      setTimeout(resolve, PAST_THE_FIRST_RECONNECT_MS),
    );
    expect(calls).toEqual([]);
  });
});
