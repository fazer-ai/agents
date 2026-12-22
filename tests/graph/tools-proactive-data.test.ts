import { describe, expect, test } from "bun:test";
import type { PrismaClient } from "@/../generated/prisma/client";
import { runCodeToolDefinition } from "@/graph/tools/code";
import { buildHttpTool, type HttpToolDef } from "@/graph/tools/http";
import { runCodeToolTest } from "@/modules/code-tools/test-run";
import { fetchBackToolProblem } from "@/modules/integrations/fetch-back-run";
import { unusedCredentialWarning } from "@/modules/tool-definitions/credential-wiring";
import {
  carriedProactiveFields,
  malformedProactiveToken,
} from "@/modules/tool-definitions/proactive-placeholder";
import { runToolTest } from "@/modules/tool-definitions/test-run";

// `{{proactive.<field>}}` in an HTTP tool and `context.proactive` in a code tool: a value of the message
// sent to the customer, put there by code. Which message counts is tests/modules/proactive-tool-data.test.ts.

const PUBLIC = "8.8.8.8";

function harness(
  over: Partial<HttpToolDef>,
  data: Record<string, unknown> | null | undefined,
  extra: { stillWanted?: () => Promise<boolean> } = {},
) {
  const sent: { url: string; body: string | null; headers: Headers }[] = [];
  const noEffect: string[] = [];
  const acks: string[] = [];
  const tool = buildHttpTool(
    {
      name: "close_order",
      method: "POST",
      urlTemplate: `https://${PUBLIC}/orders`,
      allowedHosts: [PUBLIC],
      headers: {},
      inputSchema: {},
      credentialRef: null,
      body: { mode: "kv", rows: [{ key: "id", value: "{{proactive.id}}" }] },
      ...over,
    },
    {
      resolveCredential: async () => null,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        sent.push({
          url: String(url),
          body: init?.body ? String(init.body) : null,
          headers: new Headers(init?.headers),
        });
        return new Response('{"ok":true}', { status: 200 });
      }) as unknown as typeof fetch,
      onNoEffect: (name) => noEffect.push(name),
      emitAck: async (m) => {
        acks.push(m);
        return true;
      },
      ...(data === undefined
        ? {}
        : {
            proactiveData: async (fields) =>
              data && carriedProactiveFields(data, fields),
          }),
      ...extra,
    },
  );
  return { tool, sent, noEffect, acks };
}

describe("an HTTP tool that uses the data of a proactive message", () => {
  test("the base URL of a credential does not make a tool need a message", async () => {
    const h = harness(
      {
        body: {},
        credentialBaseUrl: `https://${PUBLIC}/{{proactive.id}}`,
      },
      null,
    );
    await h.tool.invoke({});
    expect(h.sent.map((r) => r.url)).toEqual([`https://${PUBLIC}/orders`]);
    // One that builds its address on it refuses its own calls, and the agent keeps its other tools.
    const relative = harness(
      {
        urlTemplate: "/orders",
        credentialBaseUrl: `https://${PUBLIC}/{{proactive.id}}`,
      },
      { id: 1 },
    );
    expect(String(await relative.tool.invoke({}))).toContain(
      "base URL of its credential",
    );
    expect(relative.sent).toEqual([]);
  });

  test("renders it everywhere a variable goes, and alone in a row it keeps its type", async () => {
    const h = harness(
      {
        urlTemplate: `https://${PUBLIC}/orders/{{proactive.order id}}`,
        headers: { "x-id": "{{proactive.id}}" },
        query: { q: "n-{{ proactive.id }}" },
        body: {
          mode: "kv",
          rows: [
            { key: "id", value: "{{proactive.id}}" },
            { key: "text", value: "id {{proactive.id}}" },
            { key: "items", value: "{{proactive.items}}" },
          ],
        },
      },
      { id: 4512, "order id": "a/b", items: [{ sku: "x" }] },
    );
    await h.tool.invoke({});
    expect(h.sent[0]?.url).toBe(`https://${PUBLIC}/orders/a%2Fb?q=n-4512`);
    expect(h.sent[0]?.headers.get("x-id")).toBe("4512");
    expect(JSON.parse(h.sent[0]?.body ?? "")).toEqual({
      id: 4512,
      text: "id 4512",
      items: [{ sku: "x" }],
    });
  });

  test("the model neither sees the value nor replaces it", async () => {
    const h = harness(
      {
        inputSchema: {
          "proactive.id": { type: "string", required: true },
          note: { type: "string" },
        },
      },
      { id: 1 },
    );
    const { shape } = h.tool.schema as unknown as {
      shape: Record<string, unknown>;
    };
    expect(Object.keys(shape)).toEqual(["note"]);
    await h.tool.invoke({ note: "n", "proactive.id": "999" });
    expect(JSON.parse(h.sent[0]?.body ?? "")).toEqual({ id: 1 });
  });

  test("without a message that carries it, nothing is sent, not even the holding message, and the model reads why", async () => {
    for (const data of [null, undefined, { id: null }, { id: "  " }]) {
      const h = harness({ ackMessage: "One moment." }, data);
      const out = String(
        await h.tool.invoke({ __wait_message: "One moment." }),
      );
      expect(out).toContain("{{proactive.id}}");
      expect(out).toContain("Could not call the tool");
      expect(h.sent).toEqual([]);
      expect(h.acks).toEqual([]);
      expect(h.noEffect).toEqual(["close_order"]);
    }
  });

  test("a run called off while the data is read sends nothing, not even the holding message", async () => {
    const h = harness(
      { ackMessage: "One moment." },
      { id: 1 },
      { stillWanted: async () => false },
    );
    await h.tool.invoke({ __wait_message: "One moment." });
    expect(h.sent).toEqual([]);
    expect(h.acks).toEqual([]);
    expect(h.noEffect).toEqual(["close_order"]);
  });
});

describe("a code tool that uses the data of a proactive message", () => {
  const code =
    "return { id: context.proactive.id, extra: Object.hasOwn(context.proactive, 'secret_note') };";
  const DEF = { name: "calc", description: "", inputSchema: {}, code };
  const deps = (data: Record<string, unknown>) => ({
    proactiveData: async (fields: readonly string[]) =>
      carriedProactiveFields(data, fields),
  });

  test("is handed the fields it names, with their types, and no other", async () => {
    const r = await runCodeToolDefinition(
      DEF,
      {},
      deps({ id: 7, secret_note: "x" }),
    );
    expect(r.text).toBe('Result: {"id":7,"extra":false}');
  });

  test("does not run without a message that carries them", async () => {
    let ran = false;
    const run = (async () => {
      ran = true;
      return { kind: "value", value: "1", logs: [] };
    }) as never;
    for (const d of [{ run }, { run, ...deps({}) }]) {
      const r = await runCodeToolDefinition(DEF, {}, d);
      expect([r.outcome.kind, r.failed]).toEqual([
        "no_proactive_message",
        false,
      ]);
      expect(r.text).toContain("{{proactive.id}}");
    }
    expect(ran).toBe(false);
  });

  test("a body that names no field fails as its author's to fix", async () => {
    const r = await runCodeToolDefinition(
      { ...DEF, code: "return context.proactive[input.k];" },
      {},
      deps({ id: 1 }),
    );
    expect(r.failed).toBe(true);
    expect(r.text).toContain("line 1 reads context.proactive without naming");
    // Not the sandbox being down, which a tapped button's action would try again.
    expect(r.outcome.kind).toBe("error");
  });
});

describe("the console's test run", () => {
  const base = {} as unknown as PrismaClient;
  const ctx = { tenantId: 1n, userId: null, role: "TENANT_ADMIN" } as const;

  test("asks for the values, and runs with the ones typed", async () => {
    const definition = {
      method: "POST",
      urlTemplate: `https://${PUBLIC}/orders`,
      allowedHosts: [PUBLIC],
      body: { mode: "kv", rows: [{ key: "id", value: "{{proactive.id}}" }] },
    };
    await expect(runToolTest(ctx, { definition }, base)).rejects.toMatchObject({
      statusCode: 400,
      field: "context",
    });
    let body = "";
    const r = await runToolTest(
      ctx,
      { definition, context: { "proactive.id": "9" } },
      base,
      {
        fetchImpl: (async (_u: string, init?: RequestInit) => {
          body = String(init?.body);
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(r.status).toBe(200);
    expect(JSON.parse(body)).toEqual({ id: "9" });
  });

  test("a token the save refuses is refused before the request", async () => {
    let calls = 0;
    const definition = {
      method: "POST",
      urlTemplate: `https://${PUBLIC}/orders`,
      allowedHosts: [PUBLIC],
      body: { mode: "kv", rows: [{ key: "id", value: "{{proactive.}}" }] },
    };
    await expect(
      runToolTest(ctx, { definition }, base, {
        fetchImpl: (async () => {
          calls++;
          return new Response("{}");
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ statusCode: 400, field: "body" });
    expect(calls).toBe(0);
  });

  test("the same for a code tool", async () => {
    const definition = { code: "return context.proactive.id;" };
    await expect(runCodeToolTest({ definition })).rejects.toMatchObject({
      statusCode: 400,
      field: "context",
    });
    const r = await runCodeToolTest({
      definition,
      context: { "proactive.id": "9" },
    });
    expect(r.text).toBe('Result: "9"');
  });
});

describe("the readers around the tool", () => {
  test("a webhook's look-up cannot run a tool that needs a message", () => {
    const tool = {
      enabled: true,
      method: "GET",
      urlTemplate: `https://${PUBLIC}/pay/{{payment_id}}/{{proactive.id}}`,
      headers: {},
      query: {},
      body: {},
      inputSchema: { payment_id: { type: "string", required: true } },
    };
    const problem = (urlTemplate: string) =>
      fetchBackToolProblem({ ...tool, urlTemplate } as never, "payment_id");
    expect(problem(tool.urlTemplate)).toContain("{{proactive.id}}");
    expect(
      String(problem(`https://${PUBLIC}/pay/{{payment_id}}`)),
    ).not.toContain("conversation");
    // The body a GET keeps from before is never sent.
    const body = { mode: "raw", raw: "{{proactive.id}}" };
    const withBody = (method: string) =>
      fetchBackToolProblem(
        {
          ...tool,
          urlTemplate: `https://${PUBLIC}/{{payment_id}}`,
          method,
          body,
        } as never,
        "payment_id",
      );
    expect(withBody("GET")).toBeNull();
    expect(withBody("POST")).toContain("{{proactive.id}}");
  });

  test("a URL that carries it still builds a request, so an unwired credential is reported", () => {
    const warn = (urlTemplate: string) =>
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate, headers: {}, inputSchema: {} },
      );
    expect(warn(`https://${PUBLIC}/{{proactive.id}}`)).toEqual(
      warn(`https://${PUBLIC}/1`),
    );
    expect(warn(`https://${PUBLIC}/1`)).toBeTruthy();
  });

  test("a query value from the message always takes the place of the credential's", () => {
    const warn = (value: string) =>
      unusedCredentialWarning(
        { kind: "query", paramName: "api_key", baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/x`,
          headers: {},
          query: { api_key: value },
          inputSchema: {},
        },
      );
    expect(warn("{{proactive.id}}")).toBeTruthy();
    expect(warn("{{proactive.id}}")).toEqual(warn("fixed"));
  });

  test("a token that names no field is caught, a good one is not", () => {
    for (const bad of [
      "{{proactive.}}",
      "a {{ proactive. }}",
      "{{proactive.order{id}}}",
      "{{proactive.id",
    ])
      expect(malformedProactiveToken(bad)).not.toBeNull();
    for (const ok of [
      "{{proactive.id}}",
      "{{ proactive.order id }}",
      "{{proactive}}",
    ])
      expect(malformedProactiveToken(ok)).toBeNull();
  });
});
