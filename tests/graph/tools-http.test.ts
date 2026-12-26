import { describe, expect, test } from "bun:test";
import type { ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import {
  buildHttpTool,
  type HttpToolDef,
  parseToolInputSchema,
  sanitizeToolName,
} from "@/graph/tools/http";
import { isReadOnlyTool, isReadTool } from "@/graph/tools/reads";
import {
  buildToolpackTools,
  deadlineFetch,
  fencedFetch,
  registerToolpack,
} from "@/modules/integrations/toolpacks/types";
import { until } from "@/tests/utils/poll";

// 8.8.8.8 is a public IP literal: the SSRF guard treats it as an IP (no DNS lookup) and does not
// block it, so these tests never touch the network.
const PUBLIC = "8.8.8.8";

interface Captured {
  url?: string;
  init?: RequestInit;
}

function stubFetch(captured: Captured, status = 200, bodyText = '{"ok":true}') {
  return (async (url: string, init: RequestInit) => {
    captured.url = url;
    captured.init = init;
    return new Response(bodyText, {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function def(over: Partial<HttpToolDef> = {}): HttpToolDef {
  return {
    name: "thing",
    method: "GET",
    urlTemplate: `https://${PUBLIC}/v1/thing`,
    allowedHosts: [PUBLIC],
    headers: {},
    inputSchema: {},
    credentialRef: null,
    ...over,
  };
}

describe("sanitizeToolName / schema", () => {
  test("normalizes accents (NFD), case, spaces and collapses underscores", () => {
    expect(sanitizeToolName("Busca por CPF/CNPJ")).toBe("busca_por_cpf_cnpj");
    expect(sanitizeToolName("Consultar Pedição")).toBe("consultar_pedicao");
    expect(sanitizeToolName("  Olá   Mundo  ")).toBe("ola_mundo");
    expect(sanitizeToolName("___")).toBe("tool");
  });

  test("empty schema → no declared args", () => {
    const schema = parseToolInputSchema({});
    expect(Object.keys(schema.shape)).toEqual([]);
    expect(schema.safeParse({}).success).toBe(true);
  });
});

describe("buildHttpTool", () => {
  test("POST: credential into header, non-path fields into JSON body, never the URL", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        name: "asaas payment",
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/payments`,
        headers: { access_token: "{{secret}}" },
        inputSchema: {
          value: { type: "number", required: true },
          customer: { type: "string" },
        },
        credentialRef: "asaas-key",
      }),
      {
        resolveCredential: async () => "SECRET123",
        fetchImpl: stubFetch(captured),
      },
    );

    expect(tool.name).toBe("asaas_payment");
    const out = await tool.invoke({ value: 100, customer: "cus_1" });

    expect(captured.url).toBe(`https://${PUBLIC}/v3/payments`);
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.access_token).toBe("SECRET123");
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      value: 100,
      customer: "cus_1",
    });
    // credential never leaks into the URL or the model-visible return
    expect(captured.url).not.toContain("SECRET123");
    expect(String(out)).toContain("HTTP 200");
    expect(String(out)).not.toContain("SECRET123");
  });

  test("GET: path placeholder is encoded (no traversal), extras become query", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/things/{{id}}`,
        inputSchema: {
          id: { type: "string", required: true },
          q: { type: "string" },
        },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );

    await tool.invoke({ id: "../../admin", q: "hello world" });
    const url = new URL(captured.url as string);
    expect(url.pathname).toBe("/v1/things/..%2F..%2Fadmin");
    expect(url.searchParams.get("q")).toBe("hello world");
    expect(captured.init?.body).toBeUndefined();
  });

  // The bug it catches: a tool that writes (a POST, a GET that posts an ack to the customer or
  // registers an appointment) offered to the factual-grounding rewrite as a source it may call.
  test("a plain GET is read-only; a POST, an ack or a declared appointment is not", () => {
    const ctx = { resolveCredential: async () => null };
    expect([
      isReadOnlyTool(buildHttpTool(def(), ctx)),
      isReadOnlyTool(buildHttpTool(def({ method: "POST" }), ctx)),
      isReadOnlyTool(buildHttpTool(def({ ackMessage: "Um instante." }), ctx)),
      isReadOnlyTool(
        buildHttpTool(def({ appointment: { externalId: "$.id" } }), ctx),
      ),
      isReadTool(buildHttpTool(def({ ackMessage: "Um instante." }), ctx)),
    ]).toEqual([true, false, false, false, true]);
  });

  test("rejects when the host is not in the per-tool allowlist", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(def({ allowedHosts: ["1.1.1.1"] }), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(captured),
    });
    await expect(tool.invoke({})).rejects.toThrow(/allowlist/);
    expect(captured.url).toBeUndefined();
  });

  test("SSRF guard blocks a loopback target before any fetch", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        urlTemplate: "https://127.0.0.1/x",
        allowedHosts: ["127.0.0.1"],
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await expect(tool.invoke({})).rejects.toThrow();
    expect(captured.url).toBeUndefined();
  });
});

describe("buildHttpTool credential auto-injection (item 8)", () => {
  test("chatwoot_api_token kind injects the api-access-token header (no {{secret}} needed)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        headers: {},
        credentialRef: "cw",
        credentialKind: "chatwoot_api_token",
      }),
      {
        resolveCredential: async () => "CWTOKEN",
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["api-access-token"]).toBe("CWTOKEN");
  });

  test("bearer_token kind injects Authorization: Bearer", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({ credentialRef: "k", credentialKind: "bearer_token" }),
      { resolveCredential: async () => "abc", fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer abc");
  });

  test("query kind without paramName does not auto-inject (paramName wired at assemble time)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({ credentialRef: "k", credentialKind: "query" }),
      { resolveCredential: async () => "qk", fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    // resolveSecretInjection("query", ...) without paramName → null → no injection, under any name.
    expect(new URL(captured.url as string).search).toBe("");
    expect(
      JSON.stringify({ url: captured.url, headers: captured.init?.headers }),
    ).not.toContain("qk");
  });

  test("header kind + credentialParamName injects the named header", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        headers: {},
        credentialRef: "k",
        credentialKind: "header",
        credentialParamName: "X-Custom-Key",
      }),
      {
        resolveCredential: async () => "tok123",
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["X-Custom-Key"]).toBe("tok123");
  });

  test("query kind + credentialParamName injects the named query param", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        headers: {},
        credentialRef: "k",
        credentialKind: "query",
        credentialParamName: "token",
      }),
      { resolveCredential: async () => "qval", fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    expect(new URL(captured.url as string).searchParams.get("token")).toBe(
      "qval",
    );
  });

  test("a manually-set header wins over auto-injection", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        headers: { Authorization: "Bearer MANUAL" },
        credentialRef: "k",
        credentialKind: "bearer_token",
      }),
      { resolveCredential: async () => "abc", fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer MANUAL");
  });

  test("generic kind does NOT auto-inject (manual {{secret}} still works)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        headers: { "x-token": "{{secret}}" },
        credentialRef: "k",
        credentialKind: "generic",
      }),
      {
        resolveCredential: async () => "s3cr3t",
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["x-token"]).toBe("s3cr3t");
    expect(headers.Authorization).toBeUndefined();
  });
});

describe("buildHttpTool — relative urlTemplate + credentialBaseUrl", () => {
  test("relative template + credentialBaseUrl resolves and dispatches to credential base host without extra allowedHosts", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: "/v1/contacts/{{id}}",
        credentialBaseUrl: `https://${PUBLIC}`,
        allowedHosts: [], // empty — host implicitly allowed via credential
        inputSchema: { id: { type: "string", required: true } },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ id: "c_123" });
    expect(captured.url).toMatch(
      new RegExp(`^https://${PUBLIC}/v1/contacts/c_123`),
    );
  });

  test("relative template without credentialBaseUrl → throws at build time", () => {
    expect(() =>
      buildHttpTool(
        def({
          urlTemplate: "/v1/items",
          credentialBaseUrl: null,
          allowedHosts: [],
        }),
        { resolveCredential: async () => null },
      ),
    ).toThrow(/relative urlTemplate requires a credential with a base URL/);
  });

  test("absolute template ignores credentialBaseUrl (existing behavior unchanged)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        urlTemplate: `https://${PUBLIC}/v1/things`,
        credentialBaseUrl: "https://1.1.1.1",
        allowedHosts: [PUBLIC],
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    expect(captured.url).toBe(`https://${PUBLIC}/v1/things`);
  });

  test("origin guard still catches malicious interpolation in a relative template", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: "/v1/items/{{id}}",
        credentialBaseUrl: `https://${PUBLIC}`,
        allowedHosts: [],
        inputSchema: { id: { type: "string", required: true } },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    // A value that tries to change the origin via URL encoding should fail: encodeURIComponent
    // turns "@" into "%40", so the origin stays the same and the path just looks weird.
    // This confirms the value is properly encoded, never breaking out to a new origin.
    await tool.invoke({ id: "evil@1.1.1.1" });
    const url = new URL(captured.url as string);
    expect(url.hostname).toBe(PUBLIC);
    expect(url.pathname).toContain("evil%40");
  });
});

describe("buildHttpTool slow-tool ack (item 4)", () => {
  test("posts the ack BEFORE the fetch when ackMessage is set + emitAck wired", async () => {
    const order: string[] = [];
    const captured: Captured = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      order.push("fetch");
      captured.url = url;
      captured.init = init;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const tool = buildHttpTool(def({ ackMessage: "Já verifico pra você…" }), {
      resolveCredential: async () => null,
      fetchImpl,
      emitAck: async (m) => {
        order.push(`ack:${m}`);
      },
    });
    // The model MUST write the holding message (__wait_message is required); the operator's ackMessage
    // is only the tone example and is never sent verbatim.
    await tool.invoke({ __wait_message: "Só um momento!" });
    expect(order).toEqual(["ack:Só um momento!", "fetch"]);
  });

  test("an ack that reports the run called off stops the tool before any request", async () => {
    // The ack's send is a wait after the graph's own ask at the tool boundary; a run called
    // off inside it (e.g. the operator's flip to monitoring) makes no request.
    const order: string[] = [];
    const fetchImpl = (async () => {
      order.push("fetch");
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const tool = buildHttpTool(def({ ackMessage: "Já verifico pra você…" }), {
      resolveCredential: async () => null,
      fetchImpl,
      emitAck: async (m) => {
        order.push(`ack:${m}`);
        return false;
      },
    });
    const out = await tool.invoke({ __wait_message: "Só um momento!" });
    expect(order).toEqual(["ack:Só um momento!"]);
    expect(String(out)).toContain("called off");
  });

  test("__wait_message is required (non-empty) in the schema when ackMessage is set", () => {
    const tool = buildHttpTool(def({ ackMessage: "One sec…" }), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch({}),
    });
    const schema = tool.schema as z.ZodTypeAny;
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ __wait_message: "" }).success).toBe(false);
    expect(schema.safeParse({ __wait_message: "Checking…" }).success).toBe(
      true,
    );
  });

  test("rejects the call (no ack, no request) when __wait_message is missing", async () => {
    const captured: Captured = {};
    const acks: string[] = [];
    const tool = buildHttpTool(def({ ackMessage: "One sec…" }), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(captured),
      emitAck: async (m) => {
        acks.push(m);
      },
    });
    await expect(tool.invoke({})).rejects.toThrow();
    expect(acks).toEqual([]);
    expect(captured.url).toBeUndefined();
  });

  test("a whitespace-only __wait_message returns an error and runs neither the ack nor the request", async () => {
    const captured: Captured = {};
    const acks: string[] = [];
    const tool = buildHttpTool(def({ ackMessage: "One sec…" }), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(captured),
      emitAck: async (m) => {
        acks.push(m);
      },
    });
    // Passes the schema's min(1) but the exec guard trims and refuses, returning an error string the
    // model sees (so it retries) — without ever sending a blank ack or hitting the endpoint.
    const result = await tool.invoke({ __wait_message: "   " });
    expect(String(result)).toContain("wait message is required");
    expect(acks).toEqual([]);
    expect(captured.url).toBeUndefined();
  });

  test("no ack when ackMessage is null (default)", async () => {
    const order: string[] = [];
    const captured: Captured = {};
    const tool = buildHttpTool(def({ ackMessage: null }), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(captured),
      emitAck: async (m) => {
        order.push(`ack:${m}`);
      },
    });
    await tool.invoke({});
    expect(order).toEqual([]);
  });

  test("ack arg still required but simply not sent when emitAck is absent (playground)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        ackMessage: "Já verifico…",
        inputSchema: { q: { type: "string" } },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
      },
    );
    // Still required: a call without it is refused before anything is sent.
    await expect(tool.invoke({ q: "x" })).rejects.toThrow();
    expect(captured.url).toBeUndefined();
    // The model still writes __wait_message; with no emitAck wired it is a no-op and the call runs,
    // carrying only its own arguments.
    await tool.invoke({ q: "x", __wait_message: "Checando…" });
    expect(captured.url).toBe(`https://${PUBLIC}/v1/thing?q=x`);
  });
});

describe("buildHttpTool — n8n model (fixed fields, context, raw body, dynamic ack)", () => {
  test("a spec without source defaults to AI (in the schema); fixed is excluded", () => {
    const aiSchema = parseToolInputSchema({
      x: { type: "string", required: true },
    });
    expect(aiSchema.safeParse({ x: "a" }).success).toBe(true);
    expect(aiSchema.safeParse({}).success).toBe(false);

    const fixedSchema = parseToolInputSchema({
      y: { source: "fixed", value: "v" },
    });
    expect("y" in fixedSchema.shape).toBe(false);
    expect(fixedSchema.safeParse({}).success).toBe(true);
  });

  test("fixed field is sent with its context-interpolated value, not asked of the model", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/payments`,
        inputSchema: {
          amount: { type: "number", required: true },
          conv: { source: "fixed", value: "{{conversation_id}}" },
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({ amount: 100 });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      amount: 100,
      conv: "42",
    });
  });

  test("context placeholder resolves in the URL", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/conversations/{{conversation_id}}`,
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({});
    expect(new URL(captured.url as string).pathname).toBe(
      "/v1/conversations/42",
    );
  });

  test("new native context vars (message_id/contact_id/inbox_id/agent_name) resolve in URL + body", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v1/inboxes/{{inbox_id}}/contacts/{{contact_id}}`,
        body: {
          mode: "raw",
          raw: '{"msg":"{{message_id}}","agent":"{{agent_name}}"}',
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: {
          inbox_id: "7",
          contact_id: "99",
          message_id: "555",
          agent_name: "Joãozinho",
        },
      },
    );
    await tool.invoke({});
    expect(new URL(captured.url as string).pathname).toBe(
      "/v1/inboxes/7/contacts/99",
    );
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      msg: "555",
      agent: "Joãozinho",
    });
  });

  test("raw body mode sends the interpolated template (AI + context)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: { name: { type: "string", required: true } },
        body: {
          mode: "raw",
          raw: '{"who":"{{name}}","conv":"{{conversation_id}}"}',
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({ name: "Maria" });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      who: "Maria",
      conv: "42",
    });
  });

  describe("a value in a raw JSON body", () => {
    async function sentBody(
      raw: string,
      input: Record<string, unknown> = {},
      over: Partial<HttpToolDef> = {},
    ): Promise<string> {
      const captured: Captured = {};
      const tool = buildHttpTool(
        def({
          method: "POST",
          inputSchema: { name: { type: "string" }, count: { type: "number" } },
          body: { mode: "raw", raw },
          ...over,
        }),
        {
          resolveCredential: async () => 'se"cret',
          fetchImpl: stubFetch(captured),
          context: { contact_name: 'Ana "Teste"' },
        },
      );
      await tool.invoke(input);
      return captured.init?.body as string;
    }

    test.each(['Ana "Teste"', "Ana\nTeste", "C:\\Users", "C:\\new", "Ana"])(
      "inside quotes arrives as it was given: %j",
      async (name) => {
        const body = await sentBody(
          '{"properties":{"firstname":"{{name}}","note":"Hi, \\"{{ name }}\\"!"}}',
          { name },
        );
        expect(JSON.parse(body)).toEqual({
          properties: { firstname: name, note: `Hi, "${name}"!` },
        });
      },
    );

    test("the context, a fixed value and the credential are escaped too", async () => {
      const body = await sentBody(
        '{"who":"{{contact_name}}","fixed":"{{greeting}}","key":"{{secret}}"}',
        {},
        {
          inputSchema: {
            greeting: { source: "fixed", value: "Hi {{contact_name}}" },
          },
          credentialRef: "k",
        },
      );
      expect(JSON.parse(body)).toEqual({
        who: 'Ana "Teste"',
        fixed: 'Hi Ana "Teste"',
        key: 'se"cret',
      });
    });

    test("outside quotes goes as it is", async () => {
      expect(
        await sentBody('{"count":{{count}},"data":{{name}}}', {
          count: 3,
          name: '{"a":["b"]}',
        }),
      ).toBe('{"count":3,"data":{"a":["b"]}}');
    });

    test("in a body that is not JSON goes as it is", async () => {
      expect(await sentBody('<a b="{{name}}"/>', { name: 'x "y"' })).toBe(
        '<a b="x "y""/>',
      );
    });
  });

  test("{{secret}} resolves wherever written (header, URL, body), never in the model return", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x?token={{secret}}`,
        headers: { authorization: "Bearer {{secret}}" },
        body: { mode: "raw", raw: '{"t":"{{secret}}"}' },
        credentialRef: "k",
      }),
      {
        resolveCredential: async () => "TOPSECRET",
        fetchImpl: stubFetch(captured),
      },
    );
    // No model arg supplies the secret — it comes only from the resolved credential.
    const out = await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer TOPSECRET");
    expect(captured.url).toContain("token=TOPSECRET");
    expect(captured.init?.body as string).toContain("TOPSECRET");
    // The secret still never reaches the model-visible return.
    expect(String(out)).not.toContain("TOPSECRET");
  });

  test("dynamic ack: the model's __wait_message is used and never sent in the request body", async () => {
    const captured: Captured = {};
    const acks: string[] = [];
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: { name: { type: "string" } },
        ackMessage: "One sec…",
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        emitAck: async (m) => {
          acks.push(m);
        },
      },
    );
    await tool.invoke({ name: "Maria", __wait_message: "Checking now!" });
    expect(acks).toEqual(["Checking now!"]);
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      name: "Maria",
    });

    // No static fallback: omitting __wait_message is a schema violation, so the model is forced to
    // retry with a message instead of silently sending the operator's tone example.
    acks.length = 0;
    await expect(tool.invoke({ name: "João" })).rejects.toThrow();
    expect(acks).toEqual([]);
  });
});

describe("buildHttpTool — extended AI types (enum/integer/array/object)", () => {
  test("enum: accepts a listed value, rejects others", () => {
    const schema = parseToolInputSchema({
      status: { type: "enum", enumValues: ["open", "closed"], required: true },
    });
    expect(schema.safeParse({ status: "open" }).success).toBe(true);
    expect(schema.safeParse({ status: "pending" }).success).toBe(false);
  });

  test("enum with no values falls back to a free string", () => {
    const schema = parseToolInputSchema({
      status: { type: "enum", enumValues: [] },
    });
    expect(schema.safeParse({ status: "anything" }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true); // optional
  });

  test("integer rejects a non-integer", () => {
    const schema = parseToolInputSchema({
      n: { type: "integer", required: true },
    });
    expect(schema.safeParse({ n: 3 }).success).toBe(true);
    expect(schema.safeParse({ n: 3.5 }).success).toBe(false);
  });

  test("array of integer keeps its type in the kv body", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: {
          ids: { type: "array", itemType: "integer", required: true },
        },
        body: { mode: "kv", rows: [{ key: "ids", value: "{{ids}}" }] },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ ids: [1, 2, 3] });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      ids: [1, 2, 3],
    });
  });

  test("object keeps its nested structure in the kv body", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: { data: { type: "object", required: true } },
        body: { mode: "kv", rows: [{ key: "payload", value: "{{data}}" }] },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ data: { a: 1, b: ["x", "y"] } });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      payload: { a: 1, b: ["x", "y"] },
    });
  });
});

describe("buildHttpTool — kv body assembly", () => {
  test("lone {{aiField}} keeps its type; a literal row stays a string", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: { value: { type: "number", required: true } },
        body: {
          mode: "kv",
          rows: [
            { key: "value", value: "{{value}}" },
            { key: "note", value: "fixed-text" },
          ],
        },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ value: 100 });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      value: 100,
      note: "fixed-text",
    });
  });

  test("a lone context placeholder resolves to a string", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        body: {
          mode: "kv",
          rows: [{ key: "conv", value: "{{conversation_id}}" }],
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({});
    expect(JSON.parse(captured.init?.body as string)).toEqual({ conv: "42" });
  });

  test('an optional aiField the model omits is dropped (never emitted as "")', async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        inputSchema: { opt: { type: "string" } },
        body: { mode: "kv", rows: [{ key: "opt", value: "{{opt}}" }] },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({});
    expect(JSON.parse(captured.init?.body as string)).toEqual({});
  });
});

describe("buildHttpTool — query params (any method)", () => {
  test("explicit query applies on POST alongside the body", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v3/x`,
        query: { trace: "{{conversation_id}}" },
        body: { mode: "kv", rows: [{ key: "x", value: "1" }] },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({});
    const url = new URL(captured.url as string);
    expect(url.searchParams.get("trace")).toBe("42");
    expect(JSON.parse(captured.init?.body as string)).toEqual({ x: "1" });
  });

  test("query value is encoded once (no double-encode)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({ method: "GET", query: { q: "hello world" } }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    expect(new URL(captured.url as string).searchParams.get("q")).toBe(
      "hello world",
    );
    expect(captured.url).not.toContain("%2520");
  });

  test("{{secret}} resolves in a query value and never leaks to the return", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        query: { token: "{{secret}}" },
        credentialRef: "k",
      }),
      {
        resolveCredential: async () => "SECRET",
        fetchImpl: stubFetch(captured),
      },
    );
    const out = await tool.invoke({});
    expect(new URL(captured.url as string).searchParams.get("token")).toBe(
      "SECRET",
    );
    expect(String(out)).not.toContain("SECRET");
  });

  test("explicit query suppresses the legacy fields→query derivation", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        inputSchema: { foo: { type: "string" } },
        query: { bar: "static" },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ foo: "X" });
    const url = new URL(captured.url as string);
    expect(url.searchParams.get("bar")).toBe("static");
    expect(url.searchParams.get("foo")).toBeNull();
  });
});

describe("buildHttpTool — programmatic authoring shapes (JSON-Schema input_schema + single-brace placeholders)", () => {
  // The natural shapes an API/MCP author writes: standard JSON Schema for the input and
  // OpenAPI-style single-brace path params. Both must work (converted/normalized), not fail silently.
  const JSON_SCHEMA_INPUT = {
    required: ["valor"],
    properties: { valor: { type: "string" } },
  };

  test("JSON-Schema input_schema exposes the real fields, not the schema keywords", () => {
    const schema = parseToolInputSchema(JSON_SCHEMA_INPUT);
    expect("valor" in schema.shape).toBe(true);
    expect("properties" in schema.shape).toBe(false);
    expect("required" in schema.shape).toBe(false);
    expect(schema.safeParse({}).success).toBe(false); // valor is required
    expect(schema.safeParse({ valor: "TESTE123" }).success).toBe(true);
  });

  test("single-brace path var + JSON-Schema input: the argument reaches the URL", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/anything/{valor}`,
        inputSchema: JSON_SCHEMA_INPUT,
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ valor: "TESTE123" });
    expect(new URL(captured.url as string).pathname).toBe("/anything/TESTE123");
  });

  test("two single-brace path vars (compact schema) both substitute", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/debug-echo/{nome_cliente}/{faixa_etaria}`,
        inputSchema: {
          nome_cliente: { type: "string", required: true },
          faixa_etaria: { type: "string", required: true },
        },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ nome_cliente: "Maria", faixa_etaria: "30-40" });
    expect(new URL(captured.url as string).pathname).toBe(
      "/debug-echo/Maria/30-40",
    );
  });

  test("single-brace value in the query dict resolves to the argument", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        inputSchema: { nome_cliente: { type: "string", required: true } },
        query: { nome_cliente: "{nome_cliente}" },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ nome_cliente: "Maria" });
    expect(
      new URL(captured.url as string).searchParams.get("nome_cliente"),
    ).toBe("Maria");
  });

  test("single-brace value in a header resolves to the argument", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        inputSchema: { nome_cliente: { type: "string", required: true } },
        headers: { "X-Nome-Cliente": "{nome_cliente}" },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ nome_cliente: "Maria" });
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["X-Nome-Cliente"]).toBe("Maria");
  });

  // NOTE: the three "empty" spellings send three different things (`{}` is not "no body"). Pinned
  // together so the contract the REST/MCP descriptions state has something to be checked against.
  test("the three empty body spellings are not interchangeable", async () => {
    const cases: [unknown, string][] = [
      // `{}` is the legacy fallback, NOT an empty request.
      [{}, JSON.stringify({ valor: "TESTE123" })],
      [{ mode: "kv", rows: [] }, "{}"],
      [{ mode: "raw", raw: "" }, ""],
    ];
    for (const [body, want] of cases) {
      const captured: Captured = {};
      const tool = buildHttpTool(
        def({
          method: "POST",
          urlTemplate: `https://${PUBLIC}/v1/x`,
          inputSchema: JSON_SCHEMA_INPUT,
          body,
        }),
        { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
      );
      await tool.invoke({ valor: "TESTE123" });
      expect(captured.init?.body ?? "").toBe(want);
    }
  });

  test("single-brace context var resolves in the URL", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/conversations/{conversation_id}`,
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: { conversation_id: "42" },
      },
    );
    await tool.invoke({});
    expect(new URL(captured.url as string).pathname).toBe(
      "/v1/conversations/42",
    );
  });

  test("a single-brace token matching nothing declared stays literal (raw body)", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        inputSchema: { name: { type: "string", required: true } },
        body: {
          mode: "raw",
          raw: '{"who":"{{name}}","tpl":"{unknown_token}"}',
        },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    await tool.invoke({ name: "Maria" });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      who: "Maria",
      tpl: "{unknown_token}",
    });
  });

  test("{{secret}} in the URL with no resolvable credential throws a config error, no fetch", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x?token={{secret}}`,
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    // NOTE: a missing credential is operator config, not model input: the model must never be told to
    // retry with a "secret" field.
    await expect(tool.invoke({})).rejects.toThrow(/credential/);
    expect(captured.url).toBeUndefined();
  });

  test("a fixed URL field depending on an unavailable {{secret}} throws, no fetch", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x/{{token}}`,
        inputSchema: { token: { source: "fixed", value: "{{secret}}" } },
        credentialRef: "k",
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    // NOTE: the fixed value resolves to "" (headers/body semantics), but the URL guard must still refuse
    // to fetch an incomplete URL and name the credential as the root cause.
    await expect(tool.invoke({})).rejects.toThrow(/credential/);
    expect(captured.url).toBeUndefined();
  });

  test("a missing context variable in the URL throws (a retry hint would loop), no fetch", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/contacts/{{contact_email}}`,
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(captured),
        context: {},
      },
    );
    // NOTE: context vars are injected by the platform; the model can never supply them.
    await expect(tool.invoke({})).rejects.toThrow(/contact_email/);
    expect(captured.url).toBeUndefined();
  });

  test("unresolved URL placeholder returns an instructive error to the model, no fetch", async () => {
    const captured: Captured = {};
    const tool = buildHttpTool(
      def({
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/things/{{id}}`,
        inputSchema: { id: { type: "string" } },
      }),
      { resolveCredential: async () => null, fetchImpl: stubFetch(captured) },
    );
    const out = await tool.invoke({});
    expect(String(out)).toBe(
      "Error: no value available for URL placeholder(s): {{id}}. Call the tool again providing the missing input field(s).",
    );
    expect(captured.url).toBeUndefined();
  });
});

// A tool may DECLARE the statuses that are results rather than failures. The model-facing
// text is identical either way (same "HTTP <status>" with the same body), so only the failure
// marking, and therefore the log level and the alert dispatch, moves.
describe("buildHttpTool — declared expected statuses (issue #59)", () => {
  async function callWith(status: number, expectedStatuses?: number[]) {
    const tool = buildHttpTool(
      { ...def(), ...(expectedStatuses ? { expectedStatuses } : {}) },
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, status, '{"found":false}'),
      },
    );
    return (await tool.invoke({
      type: "tool_call",
      id: `call_es_${status}`,
      name: "thing",
      args: {},
    })) as ToolMessage;
  }

  test("a declared 404 stops being an integration failure", async () => {
    const out = await callWith(404, [404]);
    expect(out.status).toBe("success");
  });

  test("the model sees exactly the same text either way", async () => {
    const declared = await callWith(404, [404]);
    const undeclared = await callWith(404);
    expect(String(declared.content)).toContain("HTTP 404");
    expect(String(declared.content)).toBe(String(undeclared.content));
  });

  // The reason this is a list and not a range: an operator declaring "not found is data" must not
  // silently stop hearing about the credential failures next to it.
  test("declaring 404 does not cover 401 or 403", async () => {
    for (const s of [401, 403]) {
      const out = await callWith(s, [404]);
      expect(out.status).toBe("error");
    }
  });
});

// For operator-authored HTTP tools EVERY non-2xx is an integration failure:
// invoked as a tool_call it returns a ToolMessage with status "error" carrying the same
// "HTTP <status>" body the model already saw; 2xx stays a plain success.
describe("buildHttpTool — non-2xx marked as integration failure (issue #40)", () => {
  test("HTTP 500 and HTTP 404 return ToolMessage status error; 200 stays success", async () => {
    for (const [status, id] of [
      [500, "call_h1"],
      [404, "call_h2"],
    ] as const) {
      const tool = buildHttpTool(def(), {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, status, '{"err":true}'),
      });
      const out = (await tool.invoke({
        type: "tool_call",
        id,
        name: "thing",
        args: {},
      })) as ToolMessage;
      expect(out.status).toBe("error");
      expect(String(out.content)).toContain(`HTTP ${status}`);
    }
    const ok = buildHttpTool(def(), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch({}, 200),
    });
    const okOut = (await ok.invoke({
      type: "tool_call",
      id: "call_h3",
      name: "thing",
      args: {},
    })) as ToolMessage;
    expect(okOut.status).toBe("success");
    expect(String(okOut.content)).toContain("HTTP 200");
  });
});

// A lookup whose response is bigger than the clip, whose first kilobytes are third-party data the
// tool was never asked for, and whose registration status sits past the cut. Without a template the
// model gets the head of the body and invents the tail.
function measuredBody(): string {
  return JSON.stringify({
    // NOTE: 5 partners with names and masked tax ids, none of it asked for.
    qsa: Array.from({ length: 5 }, (_, i) => ({
      nome_socio: `SOCIO ${i}`,
      cnpj_cpf_do_socio: `***${i}00000**`,
      faixa_etaria: "Entre 41 a 50 anos",
      data_entrada_sociedade: "2000-01-01",
      qualificacao_socio: "Sócio-Administrador",
      padding: "x".repeat(800),
    })),
    razao_social: "MAGAZINE LUIZA S/A",
    municipio: "FRANCA",
    cnae_fiscal_descricao: "Comércio varejista",
    data_inicio_atividade: "1957-11-16",
    descricao_situacao_cadastral: "ATIVA",
  });
}

describe("response template (#456)", () => {
  const TEMPLATE =
    "**{{razao_social}}** — {{municipio}}\nSituação: {{descricao_situacao_cadastral}}\nAbertura: {{data_inicio_atividade}}";

  test("without a template the status field is clipped away, and the clip is reported", async () => {
    const body = measuredBody();
    expect(body.length).toBeGreaterThan(4000);
    expect(body.indexOf("descricao_situacao_cadastral")).toBeGreaterThan(4000);
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(def(), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch({}, 200, body),
      onSideEffectError: (e) =>
        notes.push({ phase: e.phase, detail: e.detail }),
    });
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    const text = String(out.content ?? out);
    expect(text).toContain("…[truncated]");
    expect(text).not.toContain("ATIVA");
    // The operator's only signal that the model was handed a partial answer.
    expect(notes.map((n) => n.phase)).toEqual(["response_clipped"]);
    expect(notes[0]?.detail).toMatchObject({
      limit: 4000,
      chars: body.length,
      templated: false,
    });
  });

  test("with a template the field past the clip DOES reach the model, and the noise does not", async () => {
    // The whole point of rendering BEFORE the clip: char 4001 onwards is not reachable otherwise.
    const tool = buildHttpTool(
      def({ outputSchema: { mode: "template", template: TEMPLATE } }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, 200, measuredBody()),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    const text = String(out.content ?? out);
    expect(text).toBe(
      "HTTP 200\n**MAGAZINE LUIZA S/A** — FRANCA\nSituação: ATIVA\nAbertura: 1957-11-16",
    );
    expect(text).not.toContain("SOCIO");
    expect(text).not.toContain("…[truncated]");
  });

  test("a path that misses is named to the operator, and the model sees the marker", async () => {
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      def({
        outputSchema: { mode: "template", template: "Status: {{situacao}}" },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(
          {},
          200,
          '{"descricao_situacao_cadastral":"ATIVA"}',
        ),
        onSideEffectError: (e) =>
          notes.push({ phase: e.phase, detail: e.detail }),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    expect(String(out.content ?? out)).toBe("HTTP 200\nStatus: (not returned)");
    expect(notes.map((n) => n.phase)).toEqual(["response_template"]);
    expect(notes[0]?.detail).toMatchObject({ missing: ["situacao"] });
  });

  test("a body that is not JSON keeps the raw text and says why", async () => {
    const notes: string[] = [];
    const tool = buildHttpTool(
      def({ outputSchema: { mode: "template", template: "{{a}}" } }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, 200, "<html>maintenance</html>"),
        onSideEffectError: (e) => notes.push(e.phase),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    expect(String(out.content ?? out)).toBe(
      "HTTP 200\n<html>maintenance</html>",
    );
    expect(notes).toEqual(["response_template"]);
  });

  test("a non-2xx body reaches the model verbatim, template or not", async () => {
    // The error text is what the model needs; a template aimed at success fields would paper it
    // over with a block of absent markers.
    const tool = buildHttpTool(
      def({
        expectedStatuses: [404],
        outputSchema: { mode: "template", template: "Name: {{name}}" },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(
          {},
          404,
          '{"message":"CNPJ 00.000.000/0001-00 não encontrado"}',
        ),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    expect(String(out.content ?? out)).toBe(
      'HTTP 404\n{"message":"CNPJ 00.000.000/0001-00 não encontrado"}',
    );
  });

  test("an unreadable declaration is ignored, exactly as before the feature", async () => {
    const tool = buildHttpTool(
      // A real JSON Schema, which this column has accepted through MCP since it existed.
      def({
        outputSchema: { type: "object", properties: { a: { type: "string" } } },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, 200, '{"a":"1"}'),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    expect(String(out.content ?? out)).toBe('HTTP 200\n{"a":"1"}');
  });

  test("a rendered template is still clipped, as a backstop, and says so", async () => {
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      def({ outputSchema: { mode: "template", template: "A{{a}}B{{b}}" } }),
      {
        resolveCredential: async () => null,
        maxResponseChars: 50,
        onSideEffectError: (e) =>
          notes.push({ phase: e.phase, detail: e.detail }),
        fetchImpl: stubFetch(
          {},
          200,
          JSON.stringify({ a: "x".repeat(60), b: "y".repeat(60) }),
        ),
      },
    );
    const out = (await tool.invoke({})) as unknown as ToolMessage;
    const text = String(out.content ?? out);
    // Starts with the TEMPLATE's own literal, so this is the rendered text being clipped and not
    // the raw body: the raw body starts with `{`.
    expect(text.startsWith("HTTP 200\nAxxx")).toBe(true);
    expect(text.endsWith("…[truncated]")).toBe(true);
    expect(text.length).toBeLessThan(80);
    // A template that overruns loses its own tail, which is the same silent hole as an unprojected
    // body losing its end. `templated` is what tells the operator which fix theirs is.
    expect(notes.map((n) => n.phase)).toEqual(["response_clipped"]);
    expect(notes[0]?.detail).toMatchObject({ templated: true, limit: 50 });
  });
});

// A template with no tokens says the same thing whatever the body is, and the reader accepts one on
// purpose. Gating it on the body PARSING as JSON would deny it to the endpoint that most wants a
// constant answer: the one that returns 204 with nothing in it.
describe("a response template with no tokens does not need a body", () => {
  async function modelText(status: number, body: string | null) {
    const tool = buildHttpTool(
      {
        name: "done",
        method: "POST",
        urlTemplate: "https://8.8.8.8/v1/x",
        allowedHosts: ["8.8.8.8"],
        headers: {},
        inputSchema: {},
        expectedStatuses: [],
        credentialRef: null,
        credentialKind: null,
        credentialParamName: null,
        credentialBaseUrl: null,
        ackMessage: null,
        outputSchema: {
          mode: "template",
          template: "Done. The booking is confirmed.",
        },
      },
      {
        resolveCredential: async () => null,
        fetchImpl: (async () =>
          new Response(body, { status })) as unknown as typeof fetch,
      },
    );
    return String(await tool.invoke({}));
  }

  test("a 204 with no body still hands the model the operator's own text", async () => {
    expect(await modelText(204, null)).toBe(
      "HTTP 204\nDone. The booking is confirmed.",
    );
  });

  test.each([
    ["plain text", "OK"],
    ["an empty 200", ""],
    ["JSON", '{"id":7}'],
  ])("and so does %s", async (_label, body) => {
    expect(await modelText(200, body)).toBe(
      "HTTP 200\nDone. The booking is confirmed.",
    );
  });
});

// "Not rendered" covers a tool with NO template and a tool whose template deliberately does not
// apply here, so the clip notice cannot have just two branches: the second tool would be told to
// declare a template it already has, for a case where a template is not the remedy.
describe("the clip notice says which fix applies", () => {
  async function clipNoticeFor(opts: {
    status?: number;
    body: string;
    template?: string;
  }) {
    const notices: { message: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      {
        name: "t",
        method: "GET",
        urlTemplate: "https://8.8.8.8/v1/x",
        allowedHosts: ["8.8.8.8"],
        headers: {},
        inputSchema: {},
        expectedStatuses: [opts.status ?? 200],
        credentialRef: null,
        credentialKind: null,
        credentialParamName: null,
        credentialBaseUrl: null,
        ackMessage: null,
        outputSchema: opts.template
          ? { mode: "template", template: opts.template }
          : undefined,
      },
      {
        resolveCredential: async () => null,
        onSideEffectError: (e) => {
          if (e.phase === "response_clipped") {
            notices.push({
              message: e.err instanceof Error ? e.err.message : String(e.err),
              detail: e.detail,
            });
          }
        },
        fetchImpl: (async () =>
          new Response(opts.body, {
            status: opts.status ?? 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      },
    );
    await tool.invoke({});
    return notices[0];
  }

  const BIG = JSON.stringify({ a: "x".repeat(5000) });

  test("no template: declare one", async () => {
    const n = await clipNoticeFor({ body: BIG });
    expect(n?.message).toContain("declare a response template");
    expect(n?.detail).toMatchObject({ templated: false });
  });

  test("a template that rendered too much: shorten it", async () => {
    // Two fields, because `renderResponseTemplate` clips each VALUE at 2,000 characters: one token
    // can never overrun on its own.
    const n = await clipNoticeFor({
      body: JSON.stringify({ a: "x".repeat(2500), b: "y".repeat(2500) }),
      template: "{{a}}\n---\n{{b}}",
    });
    expect(n?.message).toContain("shorten it");
    expect(n?.detail).toMatchObject({ templated: true });
  });

  test("a template skipped for a non-2xx: not a template problem", async () => {
    const n = await clipNoticeFor({
      status: 500,
      body: BIG,
      template: "{{a}}",
    });
    // The tool HAS a template. Telling the operator to declare one names something they did.
    expect(n?.message).not.toContain("declare a response template");
    expect(n?.message).toContain("does not apply outside 2xx");
    expect(n?.detail).toMatchObject({ skipped: "not-2xx" });
  });

  test("a template skipped for a body that is not JSON: says so", async () => {
    const n = await clipNoticeFor({
      body: "z".repeat(5000),
      template: "{{a}}",
    });
    expect(n?.message).not.toContain("declare a response template");
    expect(n?.message).toContain("not JSON");
    expect(n?.detail).toMatchObject({ skipped: "not-json" });
  });
});

// A search that returns N rows cannot be projected by tokens (every token addresses one value), and
// the raw clip reads to the model as ~40 rows and an end. The block renders one line per row and
// COUNTS the rest.
describe("a list of unknown length renders through a block (#459)", () => {
  const results = Array.from({ length: 120 }, (_, i) => ({
    id: i + 1,
    nome: `Produto ${i + 1}`,
    preco: (i + 1) * 10,
    descricao: "x".repeat(60),
  }));
  const body = JSON.stringify({ total: 120, resultados: results });
  const TEMPLATE =
    "{{total}} resultados:\n{{#each resultados}}\n- #{{id}} {{nome}} — R$ {{preco}}\n{{/each}}";

  test("with a block the model receives one line per row, the noise dropped, and the rest counted", async () => {
    const notes: string[] = [];
    const tool = buildHttpTool(
      def({ outputSchema: { mode: "template", template: TEMPLATE } }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, 200, body),
        onSideEffectError: (e) => notes.push(e.phase),
      },
    );
    const text = String(await tool.invoke({}));
    expect(
      text.startsWith("HTTP 200\n120 resultados:\n- #1 Produto 1 — R$ 10\n"),
    ).toBe(true);
    expect(text).toContain(
      "- #50 Produto 50 — R$ 500\n(and 70 more not shown)",
    );
    expect(text).not.toContain("#51 ");
    expect(text).not.toContain("descricao");
    expect(text).not.toContain("…[truncated]");
    // Nothing to report: every path resolved, and the render fit under the clip.
    expect(notes).toEqual([]);
  });

  test("rows too long for fifty still leave the model a count, not a cut", async () => {
    // 100 rows of ~100 characters: rendered whole, the clip would take the count.
    const long = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      descricao: "d".repeat(80),
    }));
    const notes: string[] = [];
    const tool = buildHttpTool(
      def({
        outputSchema: {
          mode: "template",
          template: "{{#each itens}}- #{{id}} {{descricao}}\n{{/each}}",
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch({}, 200, JSON.stringify({ itens: long })),
        onSideEffectError: (e) => notes.push(e.phase),
      },
    );
    const text = String(await tool.invoke({}));
    expect(text).not.toContain("…[truncated]");
    // Whole rows from the first, none cut, and the count is exactly what was left out.
    const shown = [...text.matchAll(/^- #(\d+) (d*)$/gm)];
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.map((m) => [Number(m[1]), m[2]])).toEqual(
      shown.map((_, i) => [i + 1, "d".repeat(80)]),
    );
    expect(text.endsWith(`(and ${100 - shown.length} more not shown)\n`)).toBe(
      true,
    );
    expect(notes).toEqual([]);
  });

  test("text before the block that already fills the clip is the clip's case, and it says so on both sides", async () => {
    // Two values at the per-value cap leave no room for the list or its count. Not the block's to
    // fix (shrinking earlier values would be a second cap deciding what the template says): the
    // model reads the cut where it happened, and the operator gets the note with the advice.
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      def({
        outputSchema: {
          mode: "template",
          template: "{{a}}{{b}}\n{{#each itens}}- {{.}}\n{{/each}}",
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(
          {},
          200,
          JSON.stringify({
            a: "a".repeat(3000),
            b: "b".repeat(3000),
            itens: ["x", "y"],
          }),
        ),
        onSideEffectError: (e) =>
          notes.push({ phase: e.phase, detail: e.detail }),
      },
    );
    const text = String(await tool.invoke({}));
    expect(text.endsWith("…[truncated]")).toBe(true);
    expect(notes.map((n) => n.phase)).toEqual(["response_clipped"]);
    expect(notes[0]?.detail).toMatchObject({ templated: true });
  });

  test("a field a row lacks is named to the operator at the row that lacks it", async () => {
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      def({
        outputSchema: {
          mode: "template",
          template: "{{#each itens}}{{nome}}: {{preco}}\n{{/each}}",
        },
      }),
      {
        resolveCredential: async () => null,
        fetchImpl: stubFetch(
          {},
          200,
          '{"itens":[{"nome":"a","preco":1},{"nome":"b"},{"nome":"c"}]}',
        ),
        onSideEffectError: (e) =>
          notes.push({ phase: e.phase, detail: e.detail }),
      },
    );
    const text = String(await tool.invoke({}));
    expect(text).toBe("HTTP 200\na: 1\nb: (not returned)\nc: (not returned)\n");
    expect(notes.map((n) => n.phase)).toEqual(["response_template"]);
    expect(notes[0]?.detail).toMatchObject({ missing: ["itens.1.preco"] });
  });
});

// ABORTING AN INVOKE STOPS THE CALLER WAITING, NOT THIS HANDLER WRITING. The observer's tick has a
// whole-turn budget; when it runs out the tick is reported as a RETRYABLE failure, so anything the
// handler still sends afterwards is sent again by the retry. The Chatwoot client refuses past its
// deadline for that reason, and an external endpoint needs the same, having no Chatwoot idempotency.
describe("the turn's deadline reaches an http tool", () => {
  test("a budget that ran out while the credential resolved stops the request", async () => {
    const captured: Captured = {};
    const ctrl = new AbortController();
    const tool = buildHttpTool(
      def({
        method: "POST",
        credentialRef: "k",
        credentialKind: "bearer_token",
      }),
      {
        // The wait this exists to catch: the deadline expires DURING credential resolution, which
        // is above the send and cannot itself be interrupted.
        resolveCredential: async () => {
          ctrl.abort();
          return "segredo";
        },
        fetchImpl: stubFetch(captured),
        expiresOn: ctrl.signal,
      },
    );
    const out = await tool.invoke({});
    expect(captured.url).toBeUndefined();
    expect(String(out)).toContain("time budget");
  });

  test("a live deadline does not stop anything, and rides along to the fetch", async () => {
    const ctrl = new AbortController();
    let sentTo: string | undefined;
    let inFlight: AbortSignal | undefined;
    const tool = buildHttpTool(def(), {
      resolveCredential: async () => null,
      // NOTE: a request that stays in flight until its own signal aborts.
      fetchImpl: ((url: string, init?: RequestInit) => {
        sentTo = url;
        inFlight = init?.signal ?? undefined;
        return new Promise((_, reject) => {
          inFlight?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        });
      }) as unknown as typeof fetch,
      expiresOn: ctrl.signal,
    });
    const run = tool.invoke({}).catch((e: unknown) => e);
    await until("the request to go out", () => inFlight);
    expect(sentTo).toBe(`https://${PUBLIC}/v1/thing`);
    expect(inFlight?.aborted).toBe(false);
    // Relayed onto the bounded fetch's own controller, so a request in flight is cancelled when the
    // budget ends instead of running to its own timeout past the end of the tick.
    ctrl.abort();
    expect(inFlight?.aborted).toBe(true);
    await run;
  });
});

// A DEADLINE SAYS THERE IS NO TIME LEFT; THE FENCE SAYS NOBODY IS WAITING. A `/reset`, a supersede
// or a detach landing while a tool resolves a credential or a DNS name leaves the budget perfectly
// alive and the run withdrawn all the same, and the POST would reach somebody else's system anyway.
describe("the turn's withdrawal fence reaches an http tool", () => {
  test("a run called off while the credential resolved stops the request", async () => {
    const captured: Captured = {};
    let wanted = true;
    const tool = buildHttpTool(
      def({
        method: "POST",
        credentialRef: "k",
        credentialKind: "bearer_token",
      }),
      {
        resolveCredential: async () => {
          wanted = false;
          return "segredo";
        },
        fetchImpl: stubFetch(captured),
        stillWanted: async () => wanted,
      },
    );
    const out = await tool.invoke({});
    expect(captured.url).toBeUndefined();
    expect(String(out)).toContain("called off");
  });

  test("a fence that says yes, and one that cannot answer, both send", async () => {
    const yes: Captured = {};
    await buildHttpTool(def(), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(yes),
      stillWanted: async () => true,
    }).invoke({});
    expect(yes.url).toContain("/v1/thing");
    // An unreadable fence is not the operator saying no, which is how every other fence here reads.
    const broken: Captured = {};
    await buildHttpTool(def(), {
      resolveCredential: async () => null,
      fetchImpl: stubFetch(broken),
      stillWanted: async () => {
        throw new Error("database blip");
      },
    }).invoke({});
    expect(broken.url).toContain("/v1/thing");
  });
});

// THE SAME DEADLINE, THE OTHER FAMILY OF TOOLS. Four toolpacks each have their own request helper,
// so enforcing this at each of them is four places to forget and a fifth uncovered the day someone
// adds a pack. It is applied by wrapping the ctx's `fetchImpl` at the build seam instead — the shape
// the Chatwoot client's mutedFetch already uses.
describe("the turn's deadline reaches a toolpack", () => {
  test("a budget already spent stops the request before it is sent", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    let called = false;
    const wrapped = deadlineFetch(
      (async () => {
        called = true;
        return new Response("{}");
      }) as unknown as typeof fetch,
      ctrl.signal,
    );
    await expect(wrapped("https://example.com/x")).rejects.toThrow(
      "time budget",
    );
    expect(called).toBe(false);
  });

  test("a live budget passes through and rides along as the request's signal", async () => {
    const ctrl = new AbortController();
    let seen: RequestInit | undefined;
    const wrapped = deadlineFetch(
      (async (_u: unknown, init: RequestInit) => {
        seen = init;
        return new Response("{}");
      }) as unknown as typeof fetch,
      ctrl.signal,
    );
    await wrapped("https://example.com/x", { method: "DELETE" });
    expect(seen?.method).toBe("DELETE");
    expect(seen?.signal).toBe(ctrl.signal);
  });

  test("the wrap is applied at the build seam, so no pack can miss it", async () => {
    // The seam, not the helper: `deadlineFetch` being right proves nothing if buildToolpackTools
    // hands the pack the raw fetch. Registered under a private catalogType so the real registry is
    // untouched.
    const ctrl = new AbortController();
    ctrl.abort();
    let handed: typeof fetch | undefined;
    registerToolpack({
      catalogType: "__test_deadline__",
      toolSpecs: [{ name: "t", schema: z.object({}) }],
      build(_sel, ctx) {
        handed = ctx.fetchImpl;
        return [];
      },
    });
    buildToolpackTools(
      [
        {
          instanceId: 1n,
          catalogType: "__test_deadline__",
          config: {},
          credentialRef: null,
          enabledTools: ["t"],
        },
      ],
      {
        tenantId: 1n,
        base: {} as never,
        threadId: "t",
        resolveCredential: async () => null,
        expiresOn: ctrl.signal,
      },
    );
    expect(handed).toBeDefined();
    await expect(
      (handed as typeof fetch)("https://example.com/x"),
    ).rejects.toThrow("time budget");
  });

  // A pack says neither which tools only read nor when one refused in plain words, so an
  // observation goes on to read every integration result (graph/tools/reads.ts), through both
  // wrappers the seam may add.
  for (const fenced of [false, true]) {
    test(`every pack tool reaches the toolset marked as a read${fenced ? ", fenced" : ""}`, () => {
      registerToolpack({
        catalogType: "__test_reads__",
        toolSpecs: [{ name: "find_rows", schema: z.object({}) }],
        build() {
          return [
            tool(async () => "linha", {
              name: "find_rows",
              description: "find",
              schema: z.object({}),
            }),
          ];
        },
      });
      const built = buildToolpackTools(
        [
          {
            instanceId: 1n,
            catalogType: "__test_reads__",
            config: {},
            credentialRef: null,
            enabledTools: ["find_rows"],
          },
        ],
        {
          tenantId: 1n,
          base: {} as never,
          threadId: "t",
          resolveCredential: async () => null,
          ...(fenced
            ? { stillWanted: async () => true, onNoEffect: () => {} }
            : {}),
        },
      );
      expect(built.map(isReadTool)).toEqual([true]);
      // Read for an observation, never read-only: a pack does not say which of its tools write.
      expect(built.map(isReadOnlyTool)).toEqual([false]);
    });
  }

  test("both signals survive: the pack's timeout AND the deadline", async () => {
    // The half a `??` gets wrong, and it is the common case rather than the edge one: by the time
    // this wrapper runs, fetchBounded has already put its OWN controller in `init.signal`, so
    // preferring the caller's would drop the deadline on every real toolpack call, and preferring
    // ours would disarm the pack's timeout.
    const deadline = new AbortController();
    const own = new AbortController();
    const seen: (AbortSignal | null | undefined)[] = [];
    const wrapped = deadlineFetch(
      (async (_u: unknown, init: RequestInit) => {
        seen.push(init.signal);
        return new Response("{}");
      }) as unknown as typeof fetch,
      deadline.signal,
    );
    await wrapped("https://example.com/x", { signal: own.signal });
    const combined = seen[0];
    expect(combined).toBeDefined();
    expect(combined).not.toBe(own.signal);
    expect(combined?.aborted).toBe(false);
    // The pack's own timeout still cuts it.
    own.abort();
    expect(combined?.aborted).toBe(true);
  });

  test("and the deadline alone also cuts a request the pack did not arm", async () => {
    const deadline = new AbortController();
    const own = new AbortController();
    const seen: (AbortSignal | null | undefined)[] = [];
    const wrapped = deadlineFetch(
      (async (_u: unknown, init: RequestInit) => {
        seen.push(init.signal);
        return new Response("{}");
      }) as unknown as typeof fetch,
      deadline.signal,
    );
    await wrapped("https://example.com/x", { signal: own.signal });
    deadline.abort();
    expect(seen[0]?.aborted).toBe(true);
  });
});

// THE FENCE, AT THE SAME SEAM AND FOR THE SAME REASON. A pack's helper never learns about
// it; the wrap does, so a pack written next month is covered the day it is registered.
describe("the turn's withdrawal fence reaches a toolpack", () => {
  test("a run called off refuses the request before it leaves", async () => {
    let called = false;
    const wrapped = fencedFetch(
      (async () => {
        called = true;
        return new Response("{}");
      }) as unknown as typeof fetch,
      async () => false,
    );
    await expect(wrapped("https://example.com/x")).rejects.toThrow(
      "called off",
    );
    expect(called).toBe(false);
  });

  test("a refusal the pack SWALLOWED is still reported once, with the tool's own name", async () => {
    // The observer's tick has to know that nothing left the process, or it counts the
    // dispatch as a write and stops retrying. Every real pack catches a transport error and answers
    // a tool failure, so nothing escapes the invoke and a report waiting outside it would never
    // fire. Two requests, one report: the per-dispatch frame dedupes.
    const reported: string[] = [];
    registerToolpack({
      catalogType: "TEST_NOEFFECT_PACK",
      toolSpecs: [{ name: "probe_twice", schema: z.object({}) }],
      build: (_sel, packCtx) => [
        tool(
          async () => {
            const f = packCtx.fetchImpl ?? fetch;
            const out: string[] = [];
            for (const u of ["https://8.8.8.8/a", "https://8.8.8.8/b"]) {
              try {
                await f(u);
                out.push("sent");
              } catch {
                out.push("failed to reach the provider");
              }
            }
            return out.join(",");
          },
          {
            name: "probe_twice",
            description: "two requests",
            schema: z.object({}),
          },
        ),
      ],
    });
    const [built] = buildToolpackTools(
      [
        {
          instanceId: 1n,
          catalogType: "TEST_NOEFFECT_PACK",
          config: {},
          credentialRef: null,
          enabledTools: ["probe_twice"],
        },
      ],
      {
        tenantId: 1n,
        base: {} as never,
        threadId: "t",
        resolveCredential: async () => null,
        fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
        stillWanted: async () => false,
        onNoEffect: (name: string) => {
          reported.push(name);
        },
      },
    );
    if (!built) throw new Error("the pack tool was not built");
    expect(await built.invoke({})).toBe(
      "failed to reach the provider,failed to reach the provider",
    );
    expect(reported).toEqual(["probe_twice"]);
  });

  test("a fence that turns false AFTER a request left reports nothing", async () => {
    // A pack tool is not one request. `asaas_create_pix_charge` POSTs the charge and then
    // GETs its QR code: a withdrawal between the two is a refusal with the charge already made, and
    // saying "no effect" there hands the scheduler a retry that charges twice.
    const reported: string[] = [];
    const sent: string[] = [];
    let allow = true;
    registerToolpack({
      catalogType: "TEST_SPENT_PACK",
      toolSpecs: [{ name: "charge_then_qr", schema: z.object({}) }],
      build: (_sel, packCtx) => [
        tool(
          async () => {
            const f = packCtx.fetchImpl ?? fetch;
            const out: string[] = [];
            for (const u of ["https://8.8.8.8/charge", "https://8.8.8.8/qr"]) {
              try {
                await f(u);
                out.push("sent");
              } catch {
                out.push("failed");
              }
            }
            return out.join(",");
          },
          {
            name: "charge_then_qr",
            description: "a write and then a read",
            schema: z.object({}),
          },
        ),
      ],
    });
    const [built] = buildToolpackTools(
      [
        {
          instanceId: 1n,
          catalogType: "TEST_SPENT_PACK",
          config: {},
          credentialRef: null,
          enabledTools: ["charge_then_qr"],
        },
      ],
      {
        tenantId: 1n,
        base: {} as never,
        threadId: "t",
        resolveCredential: async () => null,
        fetchImpl: (async (u: unknown) => {
          sent.push(String(u));
          // The charge lands, and the world moves while its response is read.
          allow = false;
          return new Response("{}");
        }) as unknown as typeof fetch,
        stillWanted: async () => allow,
        onNoEffect: (name: string) => {
          reported.push(name);
        },
      },
    );
    if (!built) throw new Error("the pack tool was not built");
    expect(await built.invoke({})).toBe("sent,failed");
    expect(sent).toEqual(["https://8.8.8.8/charge"]);
    // The dispatch is NOT reported: something already left, so the counter must keep reading it as
    // a write and the tick must not be retried.
    expect(reported).toEqual([]);
  });

  test("a fence that says yes, and one that cannot answer, both pass through", async () => {
    const calls: string[] = [];
    const inner = (async (u: unknown) => {
      calls.push(String(u));
      return new Response("{}");
    }) as unknown as typeof fetch;
    await fencedFetch(inner, async () => true)("https://example.com/yes");
    await fencedFetch(inner, async () => {
      throw new Error("database blip");
    })("https://example.com/broken");
    expect(calls).toEqual([
      "https://example.com/yes",
      "https://example.com/broken",
    ]);
  });

  test("the wrap is applied at the build seam, so no pack can miss it", async () => {
    // The seam, not the helper: `fencedFetch` being right proves nothing if buildToolpackTools hands
    // the pack the raw fetch.
    let handed: typeof fetch | undefined;
    registerToolpack({
      catalogType: "__test_fence__",
      toolSpecs: [{ name: "t", schema: z.object({}) }],
      build(_sel, ctx) {
        handed = ctx.fetchImpl;
        return [];
      },
    });
    let called = false;
    buildToolpackTools(
      [
        {
          instanceId: 1n,
          catalogType: "__test_fence__",
          config: {},
          credentialRef: null,
          enabledTools: ["t"],
        },
      ],
      {
        tenantId: 1n,
        base: undefined as never,
        threadId: "1:1:1",
        resolveCredential: async () => null,
        fetchImpl: (async () => {
          called = true;
          return new Response("{}");
        }) as unknown as typeof fetch,
        stillWanted: async () => false,
      },
    );
    if (!handed) throw new Error("the pack was handed no fetch");
    await expect(handed("https://example.com/x")).rejects.toThrow("called off");
    expect(called).toBe(false);
  });
});
