import { describe, expect, test } from "bun:test";
import { RequestNotSentError } from "@/lib/outbound";
import {
  buildToolsCallRequest,
  callGoogleMcpTool,
  classifyResponse,
  type GoogleMcpCallRecord,
  googleMcpUrl,
} from "@/modules/integrations/google-mcp/client";
import {
  fencedFetch,
  ToolpackCalledOffError,
} from "@/modules/integrations/toolpacks/types";
import discoverFixture from "../fixtures/google-mcp/calendar-server-discover.json";
import noTokenFixture from "../fixtures/google-mcp/calendar-tools-call-no-token.json";
import serviceDisabledFixture from "../fixtures/google-mcp/calendar-tools-call-service-disabled.json";
import v1Tools from "../fixtures/google-mcp/calendar-v1-tools-list.json";
import v1selfTools from "../fixtures/google-mcp/calendar-v1self-tools-list.json";

const VALID = "valid-token";

type Behavior = (
  tool: string,
  args: Record<string, unknown>,
) => { status: number; body: unknown; sse?: boolean };

// Personifies Google's Calendar MCP server on the 2026-07-28 wire, with the checks the real server
// answers: the `Mcp-Method` / `Mcp-Name` headers must match the body (400, -32020), `_meta` must carry
// the protocol version and capabilities (400, -32602), and a missing bearer is a 401 whose body is the
// recorded one.
function fakeGoogle(behavior: Behavior) {
  const requests: Array<{
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), headers, body });
    const json = (status: number, b: unknown) =>
      new Response(JSON.stringify(b), {
        status,
        headers: { "Content-Type": "application/json; charset=UTF-8" },
      });
    const meta = body.params?._meta ?? {};
    if (
      meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
      typeof meta["io.modelcontextprotocol/clientCapabilities"] !== "object"
    )
      return json(400, {
        error: {
          code: -32602,
          message:
            "Missing or invalid io.modelcontextprotocol/protocolVersion or io.modelcontextprotocol/clientCapabilities in _meta",
        },
        id: body.id,
        jsonrpc: "2.0",
      });
    if (
      headers.get("mcp-method") !== body.method ||
      headers.get("mcp-protocol-version") !== "2026-07-28" ||
      (body.method === "tools/call" &&
        headers.get("mcp-name") !== body.params?.name)
    )
      return json(400, {
        error: { code: -32020, message: "Header mismatch" },
        id: body.id,
        jsonrpc: "2.0",
      });
    if (headers.get("authorization") !== `Bearer ${VALID}`)
      return json(noTokenFixture.httpStatus, {
        ...noTokenFixture.body,
        id: body.id,
      });
    const out = behavior(body.params.name, body.params.arguments);
    if (out.sse) {
      const text = (out.body as unknown[])
        .map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`)
        .join("");
      return new Response(text, {
        status: out.status,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return json(out.status, out.body);
  }) as unknown as typeof fetch;
  return { impl, requests };
}

const ok = (id: number, text: string) => ({
  jsonrpc: "2.0",
  id,
  result: { resultType: "complete", content: [{ type: "text", text }] },
});

const noSsrf = async () => {};

describe("Google MCP wire", () => {
  test("a tools/call carries the documented headers, the SEP-2243 headers and _meta without elicitation", () => {
    const { url, init } = buildToolsCallRequest({
      product: "calendar",
      endpoint: "v1self",
      tool: "get_event",
      args: { eventId: "e1" },
      token: "t",
      language: "pt-BR",
    });
    expect(url).toBe("https://calendarmcp.googleapis.com/mcp/v1self");
    const h = new Headers(init.headers);
    expect(h.get("authorization")).toBe("Bearer t");
    expect(h.get("accept")).toBe("application/json, text/event-stream");
    expect(h.get("mcp-protocol-version")).toBe("2026-07-28");
    expect(h.get("mcp-method")).toBe("tools/call");
    expect(h.get("mcp-name")).toBe("get_event");
    expect(h.get("accept-language")).toBe("pt-BR");
    const body = JSON.parse(String(init.body));
    expect(body.method).toBe("tools/call");
    expect(body.params.arguments).toEqual({ eventId: "e1" });
    expect(
      body.params._meta["io.modelcontextprotocol/clientCapabilities"],
    ).toEqual({});
  });

  test("the endpoint defaults to v1self", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: ok(1, "{}") }));
    await callGoogleMcpTool({
      product: "calendar",
      tool: "list_calendars",
      args: {},
      token: VALID,
      fetchImpl: g.impl,
      assertSafe: noSsrf,
    });
    expect(g.requests[0]?.url).toBe(googleMcpUrl("calendar", "v1self"));
  });

  test("a request the fake accepts is one the recorded server accepts: discover advertises 2026-07-28", () => {
    expect(discoverFixture.body.result.supportedVersions).toContain(
      "2026-07-28",
    );
  });
});

describe("Google MCP results", () => {
  const call = (behavior: Behavior, token = VALID) => {
    const g = fakeGoogle(behavior);
    const records: GoogleMcpCallRecord[] = [];
    return callGoogleMcpTool({
      product: "calendar",
      tool: "get_event",
      args: { eventId: "e1" },
      token,
      fetchImpl: g.impl,
      assertSafe: noSsrf,
      onCall: (r) => records.push(r),
    }).then((result) => ({ result, records, requests: g.requests }));
  };

  test("a text block holding JSON comes back parsed", async () => {
    const { result } = await call(() => ({
      status: 200,
      body: ok(1, JSON.stringify({ id: "e1", status: "confirmed" })),
    }));
    expect(result).toEqual({
      ok: true,
      data: { id: "e1", status: "confirmed" },
    });
  });

  test("structuredContent wins over the text block", async () => {
    const { result } = await call(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "ignored" }],
          structuredContent: { id: "e1" },
        },
      },
    }));
    expect(result).toEqual({ ok: true, data: { id: "e1" } });
  });

  test("an SSE answer is read by request id, not by position in the stream", async () => {
    const { result } = await call(() => ({
      status: 200,
      sse: true,
      body: [
        { jsonrpc: "2.0", method: "notifications/progress", params: {} },
        ok(1, JSON.stringify({ id: "e1" })),
        { jsonrpc: "2.0", id: 99, method: "ping" },
      ],
    }));
    expect(result).toEqual({ ok: true, data: { id: "e1" } });
  });

  test("the recorded no-token answer is unauthorized, with Google's text", async () => {
    const { result } = await call(() => {
      throw new Error("unreachable");
    }, "wrong");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("unauthorized");
    expect(result.httpStatus).toBe(401);
    expect(result.message).toContain("missing required authentication");
  });

  test("-32021 MissingRequiredClientCapability is approval_required", async () => {
    const { result } = await call(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32021,
          message:
            "Action could not be completed. This action requires user confirmation, which this client does not support.",
          data: { requiredCapabilities: { elicitation: { form: {} } } },
        },
      },
    }));
    expect(result).toMatchObject({ ok: false, kind: "approval_required" });
  });

  test("input_required is approval_required, never a success", async () => {
    const { result } = await call(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: { resultType: "input_required", inputRequests: {} },
      },
    }));
    expect(result).toMatchObject({ ok: false, kind: "approval_required" });
  });

  test("only a caller that shows the question to a person gets it, and only on v1", async () => {
    const asked = () => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          resultType: "input_required",
          requestState: "opaque",
          inputRequests: {
            approval_choice: {
              params: {
                message: "**Consulta**",
                requestedSchema: {
                  properties: {
                    approval_choice: {
                      title: "Allow?",
                      enum: ["ALLOW_ONCE", "DENY_ONCE"],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const outcomes: string[] = [];
    const base = {
      product: "calendar" as const,
      tool: "create_event",
      args: { summary: "x" },
      token: VALID,
      assertSafe: noSsrf,
      onCall: (r: GoogleMcpCallRecord) => outcomes.push(r.outcome),
    };
    const { impl, requests } = fakeGoogle(asked);
    const alone = await callGoogleMcpTool({ ...base, fetchImpl: impl });
    expect(JSON.stringify(alone)).not.toContain("opaque");
    const person = await callGoogleMcpTool({
      ...base,
      fetchImpl: impl,
      endpoint: "v1",
      person: {},
    });
    expect(person).toMatchObject({
      kind: "approval_required",
      prompt: {
        title: "Allow?",
        message: "**Consulta**",
        choices: ["ALLOW_ONCE", "DENY_ONCE"],
        requestState: "opaque",
      },
    });
    expect(outcomes).toEqual(["approval_required", "approval_requested"]);
    const params = requests.map(
      (r) => r.body.params as Record<string, unknown>,
    );
    expect(
      params.map(
        (p) =>
          (p._meta as Record<string, unknown>)[
            "io.modelcontextprotocol/clientCapabilities"
          ],
      ),
    ).toEqual([{}, { elicitation: { form: {} } }]);
    // Asking is not answering.
    expect(params.some((p) => "inputResponses" in p)).toBe(false);
    await expect(
      callGoogleMcpTool({ ...base, fetchImpl: impl, person: {} }),
    ).rejects.toThrow("v1 endpoint");
  });

  test("AdminPolicyBlock and UserDeniedAction come from the structured reason", async () => {
    const withReason = (reason: string, text: string) => () => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          resultType: "complete",
          isError: true,
          content: [{ type: "text", text }],
          _meta: {
            "google.com/error": {
              code: 400,
              status: "FAILED_PRECONDITION",
              details: [{ reason, domain: "mcp.googleapis.com" }],
            },
          },
        },
      },
    });
    const a = await call(
      withReason("AdminPolicyBlock", "Your administrator has blocked"),
    );
    expect(a.result).toMatchObject({
      ok: false,
      kind: "admin_blocked",
      reason: "AdminPolicyBlock",
      message: "Your administrator has blocked",
    });
    const u = await call(withReason("UserDeniedAction", "Action canceled."));
    expect(u.result).toMatchObject({ ok: false, kind: "user_denied" });
  });

  test("isError without a structured reason is a tool error with Google's text", async () => {
    const { result } = await call(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "Event not found" }],
        },
      },
    }));
    expect(result).toMatchObject({
      ok: false,
      kind: "tool_error",
      message: "Event not found",
    });
  });

  test("HTTP status classifies a body that is not JSON-RPC", async () => {
    for (const [status, kind] of [
      [403, "forbidden"],
      [429, "rate_limited"],
      [503, "unavailable"],
      [400, "protocol"],
    ] as const) {
      expect(classifyResponse(status, "text/html", "<html>", 1)).toMatchObject({
        ok: false,
        kind,
        httpStatus: status,
      });
    }
  });

  test("a network failure is unavailable and still counted", async () => {
    const records: GoogleMcpCallRecord[] = [];
    const result = await callGoogleMcpTool({
      product: "calendar",
      tool: "get_event",
      args: {},
      token: VALID,
      fetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
      assertSafe: noSsrf,
      onCall: (r) => records.push(r),
    });
    expect(result).toMatchObject({ ok: false, kind: "unavailable" });
    expect(records).toEqual([
      {
        product: "calendar",
        endpoint: "v1self",
        tool: "get_event",
        outcome: "unavailable",
      },
    ]);
  });

  test("a body over the cap is a protocol failure, not a truncated success", async () => {
    const big = "x".repeat(5_000);
    const result = await callGoogleMcpTool({
      product: "calendar",
      tool: "get_event",
      args: {},
      token: VALID,
      cap: 1_000,
      fetchImpl: fakeGoogle(() => ({ status: 200, body: ok(1, big) })).impl,
      assertSafe: noSsrf,
    });
    expect(result).toMatchObject({ ok: false, kind: "protocol" });
    if (!result.ok) expect(result.message).toContain("over the 1000");
  });

  test("every request is counted once, with its outcome", async () => {
    const { records } = await call(() => ({
      status: 200,
      body: ok(1, "{}"),
    }));
    expect(records).toEqual([
      {
        product: "calendar",
        endpoint: "v1self",
        tool: "get_event",
        outcome: "ok",
      },
    ]);
  });

  test("the SSRF guard runs on the Google URL before the request", async () => {
    const seen: string[] = [];
    const g = fakeGoogle(() => ({ status: 200, body: ok(1, "{}") }));
    await callGoogleMcpTool({
      product: "sheets",
      tool: "get_values",
      args: {},
      token: VALID,
      fetchImpl: g.impl,
      assertSafe: async (u) => {
        seen.push(u);
      },
    });
    expect(seen).toEqual(["https://sheetsmcp.googleapis.com/mcp/v1self"]);
  });

  test("a guard that cannot resolve the host is a failure that sends and counts nothing", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: ok(1, "{}") }));
    const counted: unknown[] = [];
    const out = await callGoogleMcpTool({
      product: "calendar",
      tool: "update_event",
      args: {},
      token: VALID,
      fetchImpl: g.impl,
      assertSafe: async () => {
        throw new Error("getaddrinfo ENOTFOUND calendarmcp.googleapis.com");
      },
      onCall: (r) => counted.push(r),
    });
    expect({ ok: out.ok, kind: !out.ok && out.kind, counted }).toEqual({
      ok: false,
      kind: "unavailable",
      counted: [],
    });
  });
});

describe("a request refused before it leaves", () => {
  // The turn's own fence and deadline refuse inside fetchImpl, before anything is sent. Google
  // never saw those, so the credential's count does not either; a transport failure still counts.
  const attempt = async (thrown: Error) => {
    const counted: unknown[] = [];
    const out = await callGoogleMcpTool({
      product: "calendar",
      tool: "list_events",
      args: {},
      token: VALID,
      fetchImpl: (async () => {
        throw thrown;
      }) as unknown as typeof fetch,
      assertSafe: async () => undefined,
      onCall: (r) => counted.push(r),
    });
    return { kind: !out.ok && out.kind, counted: counted.length };
  };

  test("a called-off or out-of-budget request counts nothing, a broken connection counts", async () => {
    expect({
      calledOff: await attempt(new ToolpackCalledOffError()),
      deadline: await attempt(
        new RequestNotSentError("the run's time budget ran out"),
      ),
      reset: await attempt(new Error("ECONNRESET")),
    }).toEqual({
      calledOff: { kind: "unavailable", counted: 0 },
      deadline: { kind: "unavailable", counted: 0 },
      reset: { kind: "unavailable", counted: 1 },
    });
  });

  // The turn's fence can outlast the provider timeout: the refusal then comes back wrapped in the
  // timeout error, and Google still never saw the request.
  test("a refusal that outlasts the provider timeout counts nothing, a provider that does not answer counts", async () => {
    const run = async (sends: boolean) => {
      const counted: unknown[] = [];
      let sent = 0;
      const inner = ((_u: string, init?: RequestInit) => {
        sent += 1;
        return new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          ),
        );
      }) as unknown as typeof fetch;
      const out = await callGoogleMcpTool({
        product: "calendar",
        tool: "list_events",
        args: {},
        token: VALID,
        timeoutMs: 5,
        fetchImpl: fencedFetch(inner, async () => {
          if (!sends) await Bun.sleep(25);
          return true;
        }),
        assertSafe: async () => undefined,
        onCall: (r) => counted.push(r),
      });
      return { ok: out.ok, sent, counted: counted.length };
    };
    expect({ fence: await run(false), provider: await run(true) }).toEqual({
      fence: { ok: false, sent: 0, counted: 0 },
      provider: { ok: false, sent: 1, counted: 1 },
    });
  });
});

describe("a disabled Calendar MCP service", () => {
  test("Google's recorded answer is classified as SERVICE_DISABLED", () => {
    expect(
      classifyResponse(
        403,
        "application/json",
        JSON.stringify(serviceDisabledFixture),
        1,
      ),
    ).toMatchObject({
      ok: false,
      kind: "forbidden",
      httpStatus: 403,
      reason: "SERVICE_DISABLED",
    });
  });

  test("another 403 tool error keeps no reason", () => {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [
          { type: "text", text: "The caller does not have permission" },
        ],
      },
    };
    const res = classifyResponse(
      403,
      "application/json",
      JSON.stringify(body),
      1,
    );
    expect(res).toMatchObject({ ok: false, kind: "forbidden" });
    expect(res.ok === false && res.reason).toBeFalsy();
  });
});

describe("recorded Calendar tool schemas", () => {
  const names = (f: { body: { result: { tools: { name: string }[] } } }) =>
    f.body.result.tools.map((t) => t.name).sort();

  test("v1self omits delete_event and keeps the tools the Calendar toolpack calls", () => {
    const self = names(v1selfTools);
    expect(self).not.toContain("delete_event");
    for (const t of [
      "list_events",
      "get_event",
      "create_event",
      "update_event",
      "list_calendars",
    ])
      expect(self).toContain(t);
    expect(names(v1Tools)).toContain("delete_event");
  });
});
