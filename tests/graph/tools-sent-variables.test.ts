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
      "a URL key that is a fixed field with a variable inside",
      {
        urlTemplate: `${URL_BASE}?{{k}}=1`,
        query: { a: "{{n2}}" },
        inputSchema: { k: fixed("{{n1}}a") },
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

  // An optional field of the model over an older row: what the call supplies decides which one goes.
  test("a row the model replaces on this call chooses no message", async () => {
    const def: Partial<HttpToolDef> = {
      method: "POST",
      urlTemplate: `${URL_BASE}/{{proactive.id}}`,
      inputSchema: { note: { type: "string" } },
      body: kv(["note", "{{proactive.note}}"], ["note", "{{note}}"]),
    };
    const { tool, sent } = build(def, {
      proactiveData: newestWith({ id: 2 }, { id: 1, note: "older" }),
    });
    await tool.invoke({ note: "mine" });
    await tool.invoke({});
    expect(sent.map((s) => s.split("\n").toSpliced(1, 1))).toEqual([
      [`${URL_BASE}/2`, '{"note":"mine"}'],
      [`${URL_BASE}/1`, '{"note":"older"}'],
    ]);
  });

  test("a query key the model writes on this call chooses no message", async () => {
    const def: Partial<HttpToolDef> = {
      urlTemplate: `${URL_BASE}/{{proactive.id}}?{{key}}=1`,
      inputSchema: { key: { type: "string", required: true } },
      query: { source: "{{proactive.source}}" },
    };
    const { tool, sent } = build(def, {
      proactiveData: newestWith({ id: 2 }, { id: 1, source: "email" }),
    });
    await tool.invoke({ key: "source" });
    await tool.invoke({ key: "other" });
    expect(sent.map((s) => s.split("\n")[0])).toEqual([
      `${URL_BASE}/2?source=1`,
      `${URL_BASE}/1?other=1&source=email`,
    ]);
  });

  test("a message that cannot be read tells the model nothing of why, and sends nothing", async () => {
    const counted: string[] = [];
    const { tool, sent } = build(confirm, {
      proactiveData: async () => {
        throw new Error("role app at db.internal");
      },
      onNoEffect: (name) => counted.push(name),
    });
    const out = (await tool.invoke({
      type: "tool_call",
      id: "c1",
      name: "orders",
      args: {},
    })) as { content: unknown; status?: string };
    expect(String(out.content)).toContain("Nothing was sent");
    expect(String(out.content)).not.toContain("db.internal");
    expect([out.status, sent.length, counted]).toEqual([
      "error",
      0,
      ["orders"],
    ]);
  });

  // An older row may declare a field with the reference's name. The value sent is still the minted one.
  test("a field named like the reference decides nothing", async () => {
    const old: Partial<HttpToolDef> = {
      inputSchema: { conversation_ref: { type: "string" } },
      conversationRefIntegrationId: 1n,
    };
    const conversationRef = async () => ({ ok: true as const, ref: "cr_x" });
    const key = build(
      {
        ...old,
        urlTemplate: `${URL_BASE}?{{conversation_ref}}=1`,
        query: { source: "{{proactive.source}}" },
      },
      { conversationRef, proactiveData: newestWith({ source: "email" }) },
    );
    await key.tool.invoke({ conversation_ref: "source" });
    expect(key.sent[0]?.split("\n")[0]).toBe(`${URL_BASE}?cr_x=1&source=email`);
    const row = build(
      {
        ...old,
        method: "POST",
        body: kv(["ref", "{{proactive.id}}"], ["ref", "{{conversation_ref}}"]),
      },
      { conversationRef },
    );
    await row.tool.invoke({});
    expect(row.sent[0]?.split("\n")[2]).toBe('{"ref":"cr_x"}');
  });

  test("a field only the credential's base URL reads is sent", async () => {
    const def: Partial<HttpToolDef> = {
      urlTemplate: "/status",
      inputSchema: { job: fixed("{{conversation_ref}}") },
      body: kv(),
      credentialBaseUrl: `${URL_BASE}/{{job}}`,
      conversationRefIntegrationId: 1n,
    };
    let minted = 0;
    const conversationRef = async () => {
      minted++;
      return { ok: true as const, ref: "cr_x" };
    };
    const { tool, sent } = build(def, { conversationRef });
    await tool.invoke({});
    expect(sent[0]?.split("\n")[0]).toBe(`${URL_BASE}/cr_x/status`);
    // The save cannot see that base, so it asks for the integration.
    expect(sendsConversationRef(def)).toBe(true);
    // With a base that reads nothing, the call itself mints nothing.
    const other = build(
      { ...def, credentialBaseUrl: URL_BASE },
      { conversationRef },
    );
    await other.tool.invoke({});
    expect([other.sent.length, minted]).toEqual([1, 1]);
  });

  // The base may hold a query of its own, so the "?" of the tool's URL starts nothing.
  test("a query value the credential's base URL brings back is sent", async () => {
    const def = {
      enabled: true,
      method: "GET",
      urlTemplate: "/payments/{{order_id}}?ref=chat",
      headers: {},
      query: { ref: "{{conversation_ref}}" },
      body: kv(),
      inputSchema: { order_id: { type: "string", required: true } },
    };
    const call = (credentialBaseUrl: string) => {
      const built = build(
        { ...def, credentialBaseUrl, conversationRefIntegrationId: 1n },
        { conversationRef: async () => ({ ok: true as const, ref: "cr_x" }) },
      );
      return built.tool.invoke({ order_id: "7" }).then(() => built.sent[0]);
    };
    expect(await call(`${URL_BASE}?route=`)).toContain("ref=cr_x");
    expect(await call(URL_BASE)).not.toContain("cr_x");
    // Neither the save nor the look-up sees the base, so both keep the value.
    expect(sendsConversationRef(def)).toBe(true);
    expect(fetchBackToolProblem(def, "order_id")).toContain("conversation_ref");
  });

  test("a fixed field named like the credential reads no message", async () => {
    const { tool, sent } = build(
      {
        method: "POST",
        urlTemplate: `${URL_BASE}/{{proactive.id}}`,
        headers: { "x-key": "{{secret}}" },
        inputSchema: { secret: fixed("{{proactive.source}}") },
        body: kv(),
        credentialRef: "vault:1",
      },
      {
        resolveCredential: async () => "k",
        proactiveData: newestWith({ id: 2 }, { id: 1, source: "email" }),
      },
    );
    await tool.invoke({});
    expect(sent[0]?.split("\n")[0]).toBe(`${URL_BASE}/2`);
  });

  test("no key of a query is taken for a name the URL does not know", () => {
    for (const key of ["__placeholder__", "__unknown_a__", "__unknown_b__"]) {
      expect(
        sentVariableNames({
          method: "GET",
          urlTemplate: `${URL_BASE}?{{k}}=1`,
          query: { [key]: "{{proactive.id}}" },
        }),
      ).toContain("proactive.id");
    }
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
    // Nor one of a row the typed value replaces.
    const typed = (args: Record<string, unknown>) =>
      runToolTest(
        { tenantId: 1n } as never,
        {
          definition: {
            name: "t",
            method: "POST",
            urlTemplate: `${URL_BASE}/{{proactive.id}}`,
            inputSchema: { note: { type: "string" } },
            body: kv(["note", "{{proactive.note}}"], ["note", "{{note}}"]),
            allowedHosts: [HOST],
          },
          args,
          context: { "proactive.id": "2" },
        } as never,
        {} as never,
        {
          fetchImpl: (async () =>
            new Response("{}")) as unknown as typeof fetch,
        } as never,
      );
    await typed({ note: "mine" });
    await expect(typed({})).rejects.toThrow("proactive.note");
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
