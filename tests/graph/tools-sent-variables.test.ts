import { describe, expect, test } from "bun:test";
import { sendsConversationRef } from "@/client/pages/resources/ToolEditModal";
import { buildHttpTool, type HttpToolDef } from "@/graph/tools/http";
import { fetchBackToolProblem } from "@/modules/integrations/fetch-back-run";
import { sentVariableNames } from "@/modules/tool-definitions/normalize";
import { carriedProactiveFields } from "@/modules/tool-definitions/proactive-placeholder";
import { runToolTest } from "@/modules/tool-definitions/test-run";

// A tool can hold a template its request drops. Only what the request carries may choose the proactive
// message, ask for one, or mint a conversation reference.

const HOST = "8.8.8.8";
const URL_BASE = `https://${HOST}/orders`;

function build(
  over: Partial<HttpToolDef>,
  deps: Partial<Parameters<typeof buildHttpTool>[1]> = {},
) {
  const sent: string[] = [];
  const tool = buildHttpTool(
    {
      name: "orders",
      method: "GET",
      urlTemplate: URL_BASE,
      allowedHosts: [HOST],
      headers: {},
      inputSchema: {},
      credentialRef: null,
      ...over,
    },
    {
      resolveCredential: async () => null,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        sent.push(
          [
            String(url),
            JSON.stringify([...new Headers(init?.headers)]),
            init?.body ? String(init.body) : "",
          ].join("\n"),
        );
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      ...deps,
    },
  );
  return { tool, sent };
}

const fixed = (value: string) => ({ type: "string", source: "fixed", value });
const kv = (...rows: [string, string][]) => ({
  mode: "kv",
  rows: rows.map(([key, value]) => ({ key, value })),
});

describe("the names a tool's request carries", () => {
  // The names are plain context variables, which the runtime fills whether or not this reader names
  // them, so the request itself says which ones left.
  test.each<[string, Partial<HttpToolDef>, string[]]>([
    [
      "a query value whose key the URL writes",
      { urlTemplate: `${URL_BASE}?a=1`, query: { a: "{{n1}}", b: "{{n2}}" } },
      ["n2"],
    ],
    [
      "a URL key that is itself a variable takes nothing out",
      { urlTemplate: `${URL_BASE}?{{n1}}=1`, query: { a: "{{n2}}" } },
      ["n1", "n2"],
    ],
    [
      "a URL key that is a fixed field",
      {
        urlTemplate: `${URL_BASE}?{{k}}=1`,
        query: { "a&b": "{{n1}}", b: "{{n2}}" },
        inputSchema: { k: fixed("a&b") },
      },
      ["n2"],
    ],
    [
      "a URL key that is a fixed field holding a variable",
      {
        urlTemplate: `${URL_BASE}?{{k}}=1`,
        query: { a: "{{n2}}" },
        inputSchema: { k: fixed("{{n1}}") },
      },
      ["n1", "n2"],
    ],
    [
      "a URL key the model writes, over a value kept from a fixed field",
      {
        urlTemplate: `${URL_BASE}?{{f}}=1`,
        query: { a: "{{n1}}" },
        inputSchema: { f: { type: "string", source: "ai", value: "a" } },
      },
      ["n1"],
    ],
    [
      "the fields of an older row that holds them as an array",
      {
        method: "POST",
        inputSchema: [fixed("{{n1}}")] as unknown as HttpToolDef["inputSchema"],
      },
      ["n1"],
    ],
    [
      "a body kept by a GET",
      { body: kv(["a", "{{n1}}"]), headers: { "x-a": "{{n2}}" } },
      ["n2"],
    ],
    [
      "a body row a required field of the model replaces",
      {
        method: "POST",
        inputSchema: { f: { type: "string", required: true } },
        body: kv(["a", "{{n1}}"], ["a", "{{f}}"], ["b", "{{n2}}"]),
      },
      ["n2"],
    ],
    [
      "a body row a field with no settings, left out by the model, does not replace",
      {
        method: "POST",
        inputSchema: { note: null } as unknown as HttpToolDef["inputSchema"],
        body: kv(["a", "{{n1}}"], ["a", "{{note}}"]),
      },
      ["n1"],
    ],
    [
      "a raw body kept by a DELETE",
      { method: "DELETE", body: { mode: "raw", raw: "{{n1}}" } },
      [],
    ],
    [
      "two body rows with one key",
      { method: "POST", body: kv(["a", "{{n1}}"], [" a ", "{{n2}}"]) },
      ["n2"],
    ],
    [
      "a later row the model left out replaces nothing",
      {
        method: "POST",
        inputSchema: { note: { type: "string" } },
        body: kv(["a", "{{n1}}"], ["a", "{{note}}"]),
      },
      ["n1"],
    ],
    [
      "a later row with a fixed field replaces the first",
      {
        method: "POST",
        inputSchema: { f: fixed("{{n2}}") },
        body: kv(["a", "{{n1}}"], ["a", "{{f}}"]),
      },
      ["n2"],
    ],
    [
      "a fixed field nothing reads",
      {
        method: "POST",
        inputSchema: { f: fixed("{{n1}}"), g: fixed("{{n2}}") },
        body: kv(["a", "{{g}}"]),
      },
      ["n2"],
    ],
    [
      "a fixed field read only by a dropped query value",
      {
        urlTemplate: `${URL_BASE}?a=1`,
        inputSchema: { f: fixed("{{n1}}") },
        query: { a: "{{f}}" },
        body: kv(),
      },
      [],
    ],
    [
      "the fields as the body",
      { method: "POST", inputSchema: { f: fixed("{{n1}}") } },
      ["n1"],
    ],
    [
      "a field of the body whose name the URL also writes",
      {
        method: "POST",
        urlTemplate: `${URL_BASE}?f=1`,
        inputSchema: { f: fixed("{{n1}}") },
      },
      ["n1"],
    ],
    [
      "the fields as the query, but one the URL writes",
      {
        urlTemplate: `${URL_BASE}?f=1`,
        inputSchema: { f: fixed("{{n1}}"), g: fixed("{{n2}}") },
      },
      ["n2"],
    ],
    [
      "the fields beside a query of the tool's own",
      { inputSchema: { f: fixed("{{n1}}") }, query: { a: "{{n2}}" } },
      ["n2"],
    ],
  ])("%s", async (_name, over, names) => {
    const context = { n1: "first-value", n2: "second-value" };
    const { tool, sent } = build(over, { context });
    await tool.invoke({ f: "x" });
    expect(
      Object.entries(context)
        .filter(([, v]) => sent[0]?.includes(v))
        .map(([n]) => n),
    ).toEqual(names);
    const read = sentVariableNames({
      urlTemplate: URL_BASE,
      method: "GET",
      ...over,
    });
    expect(Object.keys(context).filter((n) => read.has(n))).toEqual(names);
  });
});

test("a URL key that is the credential takes out no query of a field with its name", async () => {
  const def = {
    urlTemplate: `${URL_BASE}?{{secret}}=1`,
    query: { a: "{{n1}}" },
    inputSchema: { secret: fixed("a") },
    credentialRef: "vault:1",
  };
  const { tool, sent } = build(def, {
    context: { n1: "first-value" },
    resolveCredential: async () => "k",
  });
  await tool.invoke({});
  expect(sent[0]).toContain("a=first-value");
  expect(sentVariableNames({ ...def, method: "GET" })).toContain("n1");
});

describe("a value the request drops", () => {
  const confirm: Partial<HttpToolDef> = {
    method: "POST",
    urlTemplate: `${URL_BASE}/{{proactive.id}}/confirm?source=chat`,
    query: { source: "{{proactive.source}}" },
    body: kv(),
  };
  const newestWith =
    (...messages: Record<string, unknown>[]) =>
    async (fields: readonly string[]) =>
      messages.map((m) => carriedProactiveFields(m, fields)).find(Boolean) ??
      null;

  test("does not send the tool to an older message", async () => {
    const { tool, sent } = build(confirm, {
      proactiveData: newestWith({ id: 2 }, { id: 1, source: "email" }),
    });
    await tool.invoke({});
    expect(sent[0]?.split("\n")[0]).toBe(`${URL_BASE}/2/confirm?source=chat`);
    // Sent for real, the same value does choose the message that carries it.
    const other = build(
      { ...confirm, urlTemplate: `${URL_BASE}/{{proactive.id}}/confirm` },
      { proactiveData: newestWith({ id: 2 }, { id: 1, source: "email" }) },
    );
    await other.tool.invoke({});
    expect(other.sent[0]?.split("\n")[0]).toBe(
      `${URL_BASE}/1/confirm?source=email`,
    );
  });

  const lookup = {
    enabled: true,
    method: "GET",
    urlTemplate: `${URL_BASE}/{{order_id}}`,
    headers: {},
    query: {},
    body: kv(["ref", "{{conversation_ref}}"]),
    inputSchema: { order_id: { type: "string", required: true } },
  };

  test("a look-up that kept an old body is accepted, runs, and mints nothing", async () => {
    expect(fetchBackToolProblem(lookup, "order_id")).toBeNull();
    let minted = 0;
    const { tool, sent } = build(lookup, {
      conversationRef: async () => {
        minted++;
        return { ok: true, ref: "cr_x" };
      },
    });
    await tool.invoke({ order_id: "7" });
    expect([sent.length, minted]).toEqual([1, 0]);
    expect(
      fetchBackToolProblem({ ...lookup, method: "POST" }, "order_id"),
    ).toContain("conversation_ref");
  });

  test("the editor asks for the integration only when the body is sent", () => {
    expect(sendsConversationRef(lookup)).toBe(false);
    expect(sendsConversationRef({ ...lookup, method: "PUT" })).toBe(true);
  });

  test("a test run asks for no value the request drops", async () => {
    const run = (urlTemplate: string) =>
      runToolTest(
        { tenantId: 1n } as never,
        {
          definition: {
            name: "t",
            ...confirm,
            urlTemplate,
            allowedHosts: [HOST],
          },
          input: {},
          context: { "proactive.id": "2" },
        } as never,
        {} as never,
        {
          fetchImpl: (async () =>
            new Response("{}")) as unknown as typeof fetch,
        } as never,
      );
    await expect(run(`${URL_BASE}/{{proactive.id}}`)).rejects.toThrow(
      "proactive.source",
    );
    await run(`${URL_BASE}/{{proactive.id}}?source=chat`);
    // Nor refuses one that kept a body with the reference.
    await runToolTest(
      { tenantId: 1n } as never,
      {
        definition: { ...lookup, allowedHosts: [HOST] },
        args: { order_id: "7" },
      } as never,
      {} as never,
      {
        fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
      } as never,
    );
  });
});
