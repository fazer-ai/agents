import { describe, expect, test } from "bun:test";
import { buildHttpTool, type HttpToolDef } from "@/graph/tools/http";
import { runToolTest } from "@/modules/tool-definitions/test-run";

// A public IP literal, so the SSRF guard needs no DNS and nothing touches the network.
const PUBLIC = "8.8.8.8";
const field = { type: "string", required: true };

interface Run {
  // The body: written by hand, the rows of the key/value mode, or neither (made of the fields).
  raw?: string;
  rows?: Record<string, string>;
  // Query parameters, sent by a GET.
  query?: Record<string, string>;
  // What the model fills in, and what the conversation brings.
  input?: Record<string, unknown>;
  context?: Record<string, string>;
  fixed?: Record<string, string>;
  types?: Record<string, string>;
  headers?: Record<string, string>;
  secret?: string;
  secretFields?: Record<string, string>;
  // The response, given the body that was sent.
  answer?: (body: string) => string;
}

async function call(
  run: Run,
): Promise<{ body: string; out: string; url: URL }> {
  let body = "";
  let url = "";
  const inputSchema: Record<string, unknown> = {};
  for (const k of Object.keys(run.input ?? {}))
    inputSchema[k] = { ...field, type: run.types?.[k] ?? "string" };
  for (const [k, value] of Object.entries(run.fixed ?? {}))
    inputSchema[k] = { type: "string", source: "fixed", value };
  const def: HttpToolDef = {
    name: "partner",
    method: run.query ? "GET" : "POST",
    urlTemplate: `https://${PUBLIC}/v1/x`,
    allowedHosts: [PUBLIC],
    headers: run.headers ?? {},
    query: run.query,
    inputSchema,
    body: run.rows
      ? {
          mode: "kv",
          rows: Object.entries(run.rows).map(([key, value]) => ({
            key,
            value,
          })),
        }
      : run.raw === undefined
        ? undefined
        : { mode: "raw", raw: run.raw },
    credentialRef: run.secret || run.secretFields ? "vault:1" : null,
    credentialKind: run.secretFields ? "multi_field" : null,
  };
  const tool = buildHttpTool(def, {
    resolveCredential: async () => run.secret ?? null,
    resolveCredentialFields: async () => run.secretFields ?? null,
    context: run.context ?? {},
    fetchImpl: (async (to: string, init: RequestInit) => {
      url = to;
      body = init.body as string;
      return new Response(run.answer?.(body) ?? "{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  const out = String(await tool.invoke(run.input ?? {}));
  return { body, out, url: new URL(url) };
}

const sent = async (run: Run) => (await call(run)).body;

// Text a person may write, and text that looks like a piece of JSON.
const TEXTS = [
  'Ana "Teste"',
  "Ana\nTeste",
  "Ana\r\n\tTeste",
  "C:\\Users",
  "ends with \\",
  "\\",
  '"',
  "\\u00",
  "\\u12",
  "\u0001\u2028",
  'x","b":"2',
  'x\\","b":"2" ',
  '"}],"b":{"a":"',
];

// Formulas and other texts with quotes, which are neither JSON nor GraphQL.
const FORMULAS = [
  '{Email}="{{x}}"',
  '{Email}=LOWER("{{x}}")',
  '{Email} = LOWER("{{x}}")',
  '{Email}{Name}("{{x}}")',
  '{Email} query("{{x}}")',
  '{Email}=LOWER("{{x}}") & {Name}',
  '{Email} subscriptions("{{x}}") {Name}',
  'query=LOWER("{{x}}") & {Name}',
  'query ("{{x}}") AND {Name}',
  '{Email} AND f(n: "{{x}}") {Name}',
  '{Email} query(n: "{{x}}")',
  '{Email} subscriptions(n: "{{x}}") {Name}',
  'query (n: "{{x}}") {Name}',
  '{"{{x}}","vip"}',
  '{"vip", "{{x}}"}',
  '{"{{x}}"}',
  '{"a":1,"{{x}}"}',
  '{job="{{x}}"}',
  '{Name: "{{x}}"}',
  '{Name: ["{{x}}"]}',
  '{LOWER("{{x}}")}',
  '{find(name="{{x}}")}',
  '{find(a: 1, "{{x}}")}',
  'query Q { a = "{{x}}" }',
  '{Email}("{{x}}")',
  '{Email}{{x}}("{{x}}")',
  '{Email} & " " & IF({Queryx}, "{{x}}")',
  'AND({Email}="{{x}}", {Name}=LOWER("{{x}}"))',
  'FIND("{{x}}", {Email})',
];

describe("a raw JSON body: a value inside a string", () => {
  for (const text of TEXTS) {
    test(`stays the value of its key: ${JSON.stringify(text)}`, async () => {
      const raw =
        '{"p":{"name":"{{name}}","who":"Hi {{contact_name}}!"},"n":1}';
      const body = await sent({
        raw,
        input: { name: text },
        context: { contact_name: text },
      });
      expect(JSON.parse(body)).toEqual({
        p: { name: text, who: `Hi ${text}!` },
        n: 1,
      });
    });
  }

  test("text that already is the content of a string goes as it is", async () => {
    for (const text of [
      "",
      "Ana",
      "João, 25 🎉",
      "line\\nbreak",
      'say \\"hi\\"',
      "C:\\new",
      "\\u00e9",
    ]) {
      expect(await sent({ raw: '{"a":"{{t}}"}', input: { t: text } })).toBe(
        `{"a":"${text}"}`,
      );
    }
  });

  test("an absent value is an empty string", async () => {
    expect(await sent({ raw: '{"a":"{{contact_name}}"}' })).toBe('{"a":""}');
  });

  test("a template that is one string", async () => {
    const body = await sent({ raw: '"{{x}}"', input: { x: 'a "b"' } });
    expect(JSON.parse(body)).toBe('a "b"');
  });

  test("in a key", async () => {
    const body = await sent({ raw: '{"{{k}}":1}', input: { k: 'a":0,"b' } });
    expect(JSON.parse(body)).toEqual({ 'a":0,"b': 1 });
  });

  test("two placeholders in one string do not combine", async () => {
    const raw = '{"a":"{{x}}{{y}}","b":"{{y}}"}';
    for (const [x, y] of [
      ["\\", '","c":"'],
      ["\\", '"'],
      ["\\u00", "22"],
      ["\\u", "0022"],
    ] as const) {
      const body = await sent({ raw, input: { x, y } });
      expect(JSON.parse(body)).toEqual({ a: x + y, b: y });
    }
  });

  test("a backslash of the template right before the placeholder", async () => {
    // One backslash is the start of an escape, two are a backslash of the text.
    for (const slashes of ["\\", "\\\\"]) {
      const body = await sent({
        raw: `{"a":"${slashes}{{x}}","b":1}`,
        input: { x: 'q","c":"' },
      });
      expect(JSON.parse(body)).toEqual({ a: '\\q","c":"', b: 1 });
    }
    // What is valid as written stays: `\` and `n1` are a line break and a 1.
    expect(await sent({ raw: '{"a":"\\{{x}}"}', input: { x: "n1" } })).toBe(
      '{"a":"\\n1"}',
    );
  });

  test("a quote the template escapes does not close the string", async () => {
    const body = await sent({
      raw: '{"a":"he said \\"{{x}}\\" today"}',
      input: { x: 'a "b"' },
    });
    expect(JSON.parse(body)).toEqual({ a: 'he said "a "b"" today' });
  });
});

describe("a raw JSON body: a text with strings of its own inside a string", () => {
  for (const text of TEXTS) {
    test(`JSON inside JSON: ${JSON.stringify(text)}`, async () => {
      const raw = JSON.stringify({
        payload: JSON.stringify({ name: "{{x}}", list: ["{{x}}"] }),
      });
      const read = JSON.parse(await sent({ raw, input: { x: text } }));
      expect(JSON.parse(read.payload)).toEqual({ name: text, list: [text] });
    });

    test(`JSON inside JSON inside JSON: ${JSON.stringify(text)}`, async () => {
      const raw = JSON.stringify({
        a: JSON.stringify({ b: JSON.stringify({ c: "{{x}}" }) }),
      });
      const read = JSON.parse(await sent({ raw, input: { x: text } }));
      expect(JSON.parse(JSON.parse(read.a).b)).toEqual({ c: text });
    });
  }

  test("inner quotes the template writes as \\u0022", async () => {
    const raw = '{"p":"{\\u0022n\\u0022:\\u0022{{x}}\\u0022}"}';
    const x = 'a "b"';
    const read = JSON.parse(await sent({ raw, input: { x } }));
    expect(JSON.parse(read.p)).toEqual({ n: x });
  });

  test("one JSON value per line inside a string", async () => {
    const line = JSON.stringify({ n: "{{x}}" });
    const raw = JSON.stringify({ content: `${line}\n${line}` });
    const x = 'a","r":"1';
    const read = JSON.parse(await sent({ raw, input: { x } }));
    expect(read.content.split("\n").map((l: string) => JSON.parse(l))).toEqual([
      { n: x },
      { n: x },
    ]);
  });

  test("a value outside the inner strings is text of the outer one", async () => {
    const body = await sent({
      raw: '{"payload":"{\\"list\\":{{x}}}"}',
      input: { x: '["a"]' },
    });
    expect(JSON.parse(JSON.parse(body).payload)).toEqual({ list: ["a"] });
  });

  test("a value escaped for both strings goes as it is, for one it does not", async () => {
    const raw = '{"payload":"{\\"n\\":\\"{{x}}\\"}"}';
    const both = 'a \\\\\\"b';
    expect(await sent({ raw, input: { x: both } })).toBe(
      raw.replace("{{x}}", () => both),
    );
    const once = await sent({ raw, input: { x: '\\",\\"r\\":\\"1' } });
    expect(Object.keys(JSON.parse(JSON.parse(once).payload))).toEqual(["n"]);
  });

  test("backslashes of the template right before the placeholder", async () => {
    const x = 'q","c":"';
    for (const n of [1, 2, 3, 4]) {
      const raw = `{"p":"{\\"n\\":\\"${"\\".repeat(n)}{{x}}\\"}"}`;
      const inner = JSON.parse(JSON.parse(await sent({ raw, input: { x } })).p);
      expect(inner).toEqual({ n: `\\${x}` });
    }
  });

  test("a GraphQL document keeps the value inside its string", async () => {
    for (const doc of [
      'mutation { create(name: "{{x}}", n: 1) { id } }',
      '{ user(name: "{{x}}") { id } }',
      'mutation Add($i: Int) { add(i: $i, name: "{{x}}") { id } }',
      'query Q($n: String = "{{x}}") { user(name: $n) { id } }',
      '{ ...on Query { user(name: "{{x}}") { id } } }',
      '{ {{op}}(name: "{{x}}") { id } }',
      '{ a { ...F } } fragment F on A { b(name: "{{x}}") }',
      'mutation @live { b(name: "{{x}}") }',
      'mutation { b(in: { name: "{{x}}", n: 1 }) { id } }',
      'mutation { b(in: { list: ["a", "{{x}}"] }) { id } }',
      '{ b(name: "{{x}}" n: "c") }',
      'query Q($i: In = { list: ["{{x}}"] }) { b(in: $i) }',
    ]) {
      const raw = JSON.stringify({ query: doc });
      const x = 'a") { id } c(d: "e';
      const read = JSON.parse(await sent({ raw, input: { x, op: "user" } }));
      expect(read.query).toBe(
        doc.replace("{{op}}", "user").replace('"{{x}}"', JSON.stringify(x)),
      );
    }
  });

  test("a GraphQL document with a block string or a comment is one text", async () => {
    for (const doc of [
      'mutation { a(t: """{{x}}""") }',
      'mutation { a(t: ["""{{x}}"""]) }',
      '{ a(t: "{{x}}" # n: "b"\n) }',
      '{ a(t: "{{x}}") # it"s "\n}',
    ]) {
      const raw = JSON.stringify({ query: doc });
      const read = JSON.parse(await sent({ raw, input: { x: "a\nb" } }));
      expect(read.query).toBe(doc.replace("{{x}}", "a\nb"));
    }
  });

  test("a sentence with quotes is one text", async () => {
    const x = 'a "b"\n';
    for (const text of [
      ...FORMULAS,
      '[new] {{x}} said "{{x}}"',
      '[{{n}}] "{{x}}"',
      '{{{n}}} "{{x}}"',
      '{new} "{{x}}"',
    ]) {
      const raw = JSON.stringify({ text });
      const read = JSON.parse(await sent({ raw, input: { x, n: "12" } }));
      expect(read.text).toBe(
        text.replace("{{n}}", "12").replaceAll("{{x}}", () => x),
      );
    }
  });
});

describe("a raw body: what goes as it is", () => {
  const x = 'a "b"\n\\c';

  test("a value outside any string", async () => {
    const run = (raw: string, v: unknown, type = "string") =>
      sent({ raw, input: { v }, types: { v: type } });
    expect(await run('{"a":{{v}},"b":"c"}', 12.5, "number")).toBe(
      '{"a":12.5,"b":"c"}',
    );
    expect(await run('{"a":{{v}}}', '[{"k":"x"}]')).toBe('{"a":[{"k":"x"}]}');
    expect(await run('{"a":1{{v}}}', ',"b":"c"')).toBe('{"a":1,"b":"c"}');
    expect(await run("{{v}}", '{"a":"b"}')).toBe('{"a":"b"}');
  });

  test("a string beside a value outside any string is still a string", async () => {
    for (const [slot, v, a] of [
      ["{{v}}", '{"k":"y"}', { k: "y" }],
      ["-1{{v}}.5", "2", -12.5],
      ["-{{v}}", "2", -2],
      ["{{v}}0", "2", 20],
      ["true{{v}}", "", true],
      ["null{{v}}", ',"c":1', null],
    ] as const) {
      const body = await sent({
        raw: `{"a":${slot},"b":"{{x}}"}`,
        input: { v, x },
      });
      expect(JSON.parse(body)).toMatchObject({ a, b: x });
    }
  });

  test("one JSON value per line, and a fixed field that closes the template", async () => {
    const lines = await sent({ raw: '{"a":"{{x}}"}\n{"b":1}', input: { x } });
    expect(lines.split("\n").map((l) => JSON.parse(l))).toEqual([
      { a: x },
      { b: 1 },
    ]);
    const closed = await sent({
      raw: '{"a":"{{x}}",{{f}}',
      input: { x },
      fixed: { f: '"b":1}' },
    });
    expect(JSON.parse(closed)).toEqual({ a: x, b: 1 });
    const number = await sent({
      raw: '{"a":"{{x}}","b":12{{f}}}',
      input: { x },
      fixed: { f: ".50" },
    });
    expect(JSON.parse(number)).toEqual({ a: x, b: 12.5 });
  });

  test("a template that is not JSON", async () => {
    for (const raw of [
      '<a name="{{x}}">{{x}}</a>',
      'name={{x}}&b="{{x}}"',
      'Hello "{{x}}"',
      '"a", "{{x}}"',
      '"{{x}}',
      '{"a":"{{x}}',
      '{"a":"{{x}}"]',
      '{"a":"{{x}}"',
      '{a:"{{x}}"}',
    ]) {
      expect(await sent({ raw, input: { x } })).toBe(
        raw.replaceAll("{{x}}", () => x),
      );
    }
  });

  test("a Content-Type of the tool that is not JSON", async () => {
    const raw = '{"a":"{{x}}"}';
    const as = (type: string) =>
      sent({ raw, input: { x }, headers: { "content-type": type } });
    for (const type of ["text/plain", "application/x-www-form-urlencoded"])
      expect(await as(type)).toBe(raw.replace("{{x}}", () => x));
    for (const type of [
      "application/json; charset=utf-8",
      "Application/JSON",
      "application/vnd.api+json",
    ])
      expect(JSON.parse(await as(type))).toEqual({ a: x });
  });
});

describe("a raw JSON body: fixed fields and credentials", () => {
  const context = { contact_name: 'Ana "T","r":"1' };

  test("a fixed field inside a string is one value", async () => {
    const body = await sent({
      raw: '{"a":"{{f}}"}',
      fixed: { f: "Hi {{contact_name}}" },
      context,
    });
    expect(JSON.parse(body)).toEqual({ a: `Hi ${context.contact_name}` });
  });

  test("the text of a fixed field inside a string is part of the template", async () => {
    const name = context.contact_name;
    const read = async (raw: string, f: string) =>
      JSON.parse(await sent({ raw, fixed: { f }, context }));
    // Text the operator wrote plain, and text already escaped for the string.
    expect(await read('{"a":"{{f}}"}', 'Say "hi" to {{contact_name}}')).toEqual(
      { a: `Say "hi" to ${name}` },
    );
    expect(await read('{"a":"{{f}}"}', 'Hi\\n\\"{{contact_name}}\\"')).toEqual({
      a: `Hi\n"${name}"`,
    });
    // A backslash of the body right before a field whose text has a quote.
    expect(await read('{"a":"\\{{f}}"}', 'x"{{contact_name}}')).toEqual({
      a: `\\x"${name}`,
    });
  });

  test("a fixed field that brings JSON or GraphQL to a string keeps each value in its own", async () => {
    const name = context.contact_name;
    const read = async (raw: string, f: string) =>
      JSON.parse(await sent({ raw, fixed: { f }, context }));
    for (const f of [
      '{"n":"{{contact_name}}"}',
      '{\\"n\\":\\"{{contact_name}}\\"}',
    ]) {
      const { p } = await read('{"p":"{{f}}"}', f);
      expect(JSON.parse(p)).toEqual({ n: name });
    }
    const nested = await read(
      '{"p":"{\\"o\\":{{f}}}"}',
      '{"n":"{{contact_name}}"}',
    );
    expect(JSON.parse(nested.p)).toEqual({ o: { n: name } });
    const doc = await read(
      '{"query":"mutation { add({{f}}) { id } }"}',
      'name: "{{contact_name}}"',
    );
    expect(doc.query).toBe(
      `mutation { add(name: ${JSON.stringify(name)}) { id } }`,
    );
  });

  test("a fixed field outside a string is a piece of the template", async () => {
    const body = await sent({
      raw: '{"o":{{f}},"b":{{f}}}',
      fixed: { f: '{"n":"{{contact_name}}"}' },
      context,
    });
    const o = { n: context.contact_name };
    expect(JSON.parse(body)).toEqual({ o, b: o });
  });

  test("a credential with quotes reaches the API whole", async () => {
    const token = 'fake"token\\1';
    const body = await sent({ raw: '{"t":"{{secret}}"}', secret: token });
    expect(JSON.parse(body)).toEqual({ t: token });
  });

  test("the echo of a credential field is redacted at any depth", async () => {
    const one = { t: "{{secret.token}}" };
    const two = { p: JSON.stringify(one) };
    const three = { a: JSON.stringify(two) };
    for (const template of [one, two, three]) {
      const { body, out } = await call({
        raw: JSON.stringify(template),
        secretFields: { token: 'fake"token\\1' },
        // From the value on, so no string around it is unescaped before the search.
        answer: (b) => `received ${b.slice(b.indexOf("fake"))}`,
      });
      expect(body).toContain("fake");
      expect(out).toContain("received");
      expect(out).not.toContain("fake");
    }
  });
});

describe("the value of a key of a key/value body", () => {
  const key = async (run: Run) => JSON.parse(await sent(run)).p;

  for (const text of TEXTS) {
    test(`a JSON text keeps the value in its string: ${JSON.stringify(text)}`, async () => {
      const context = { contact_name: text };
      const n = '{"n":"{{contact_name}}","m":[{"o":"{{contact_name}}"}]}';
      const read = { n: text, m: [{ o: text }] };
      expect(JSON.parse(await key({ rows: { p: n }, context }))).toEqual(read);
      // The same text in a fixed field, alone in the row and with no rows at all.
      const fixed = { p: n };
      expect(
        JSON.parse(await key({ rows: { p: "{{p}}" }, fixed, context })),
      ).toEqual(read);
      expect(JSON.parse(await key({ fixed, context }))).toEqual(read);
      const twice = JSON.stringify({ q: JSON.stringify({ n: "{{x}}" }) });
      const outer = JSON.parse(
        await key({ rows: { p: twice }, input: { x: text } }),
      );
      expect(JSON.parse(outer.q)).toEqual({ n: text });
    });
  }

  test("a value that already is the content of the string goes as it is", async () => {
    const x = 'say \\"hi\\"\\n';
    expect(await key({ rows: { p: '{"n":"{{x}}"}' }, input: { x } })).toBe(
      `{"n":"${x}"}`,
    );
  });

  test("a GraphQL document keeps the value in its string", async () => {
    const x = 'a") { id } b(n: "c';
    const p = 'mutation { a(n: "{{x}}") { id } }';
    expect(await key({ rows: { p }, input: { x } })).toBe(
      p.replace('"{{x}}"', JSON.stringify(x)),
    );
    const doc = await key({
      rows: { p: "mutation { a({{f}}) { id } }" },
      fixed: { f: 'n: "{{contact_name}}"' },
      context: { contact_name: x },
    });
    expect(doc).toBe(`mutation { a(n: ${JSON.stringify(x)}) { id } }`);
    // The field closes what the row opens.
    const closed = await key({
      rows: { p: 'mutation { a(m: "{{x}}", {{f}}' },
      input: { x },
      fixed: { f: "n: 1) { id } }" },
    });
    expect(closed).toBe(`mutation { a(m: ${JSON.stringify(x)}, n: 1) { id } }`);
  });

  test("a common text gets the value as it is", async () => {
    const x = 'a "b"\n\\c';
    for (const p of [
      ...FORMULAS,
      "Hi {{x}}!",
      '"{{x}}"',
      '[new] {{x}} said "{{x}}"',
      '{new} "{{x}}"',
      '{"a":{{x}}}',
      "{{x}} {{x}}",
    ]) {
      expect(await key({ rows: { p }, input: { x } })).toBe(
        p.replaceAll("{{x}}", () => x),
      );
    }
    const fixed = { f: 'Say "{{contact_name}}"' };
    expect(
      await key({ rows: { p: "{{f}}" }, fixed, context: { contact_name: x } }),
    ).toBe(`Say "${x}"`);
  });

  test("a field alone in its row keeps its type", async () => {
    expect(
      await key({
        rows: { p: "{{x}}" },
        input: { x: 5 },
        types: { x: "number" },
      }),
    ).toBe(5);
  });
});

describe("the value of a query parameter", () => {
  const param = async (run: Run) => (await call(run)).url.searchParams.get("q");

  for (const text of TEXTS) {
    test(`a JSON text keeps the value in its string: ${JSON.stringify(text)}`, async () => {
      const context = { contact_name: text };
      const q = '{"n":"{{contact_name}}","m":["{{contact_name}}"]}';
      const read = { n: text, m: [text] };
      expect(JSON.parse(`${await param({ query: { q }, context })}`)).toEqual(
        read,
      );
      const fixed = { f: q };
      expect(
        JSON.parse(`${await param({ query: { q: "{{f}}" }, fixed, context })}`),
      ).toEqual(read);
    });
  }

  test("a list and a GraphQL document keep the value in its string", async () => {
    const x = 'a","b';
    const lone = await param({ query: { q: '["{{x}}"]' }, input: { x } });
    expect(JSON.parse(`${lone}`)).toEqual([x]);
    const q = '{ user(name: "{{x}}") { id } }';
    expect(await param({ query: { q }, input: { x } })).toBe(
      q.replace('"{{x}}"', JSON.stringify(x)),
    );
  });

  test("a key, or what stands for one, before the value of an object", async () => {
    const x = 'a","b":"c';
    for (const q of [
      '{ "k" : "{{x}}" , "l":{"m":"{{x}}"}}',
      '{"{{x}}":1}',
      '{"k\\"":"{{x}}"}',
      '{"k":["{{x}}"]}',
      '{"k":1{{more}},"l":"{{x}}"}',
      '{"k"{{colon}}"{{x}}"}',
    ])
      expect(
        await param({
          query: { q },
          input: { x, colon: ":", more: "" },
        }),
      ).toBe(
        q
          .replace("{{colon}}", ":")
          .replace("{{more}}", "")
          .replaceAll('"{{x}}"', () => JSON.stringify(x)),
      );
  });

  test("a text that is not JSON gets the value as it is", async () => {
    const x = 'a "b"\n\\c&d=1';
    for (const q of [...FORMULAS, "{{x}}", "name:{{x}}", '"{{x}}"'])
      expect(await param({ query: { q }, input: { x } })).toBe(
        q.replaceAll("{{x}}", () => x),
      );
  });

  test("the echo of the address redacts a credential in a JSON text", async () => {
    const run = {
      query: { q: '{"t":"{{secret.token}}"}' },
      secretFields: { token: 'fake"to\\ken' },
    };
    const { url } = await call(run);
    expect(JSON.parse(`${url.searchParams.get("q")}`)).toEqual({
      t: 'fake"to\\ken',
    });
    const { out } = await call({ ...run, answer: () => `no route ${url}` });
    expect(out).toContain("no route");
    expect(out).not.toContain("fake");
  });

  test("an empty value is left out", async () => {
    expect(await param({ query: { q: "{{contact_name}}" } })).toBeNull();
  });

  test("a fixed field sent as a parameter of its own", async () => {
    let url = "";
    const n = 'a","b":"2';
    const tool = buildHttpTool(
      {
        name: "partner",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        allowedHosts: [PUBLIC],
        headers: {},
        inputSchema: {
          q: {
            type: "string",
            source: "fixed",
            value: '{"n":"{{contact_name}}"}',
          },
        },
        credentialRef: null,
      },
      {
        resolveCredential: async () => null,
        context: { contact_name: n },
        fetchImpl: (async (to: string) => {
          url = to;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    await tool.invoke({});
    expect(JSON.parse(`${new URL(url).searchParams.get("q")}`)).toEqual({ n });
  });
});

describe("a form body", () => {
  const type = "application/x-www-form-urlencoded";
  const form = (run: Run, contentType = type) =>
    sent({ ...run, headers: { "content-type": contentType } });
  const pairs = (body: string) => [...new URLSearchParams(body)];

  test("a value after its = stays in its pair", async () => {
    const x = "a&b=2;c=3&";
    for (const contentType of [type, `${type.toUpperCase()}; charset=UTF-8`]) {
      const body = await form(
        { raw: "n={{x}}&k=1&m=x{{x}}-{{x}}", input: { x } },
        contentType,
      );
      expect(body).not.toContain(";");
      expect(pairs(body)).toEqual([
        ["n", x],
        ["k", "1"],
        ["m", `x${x}-${x}`],
      ]);
    }
  });

  test("two placeholders in one value do not combine", async () => {
    const run = (x: string, y: string) =>
      form({ raw: "n={{x}}{{y}}&k=1", input: { x, y } });
    expect(pairs(await run("a&", "b=2"))).toEqual([
      ["n", "a&b=2"],
      ["k", "1"],
    ]);
    expect(pairs(await run("a%", "26b=2"))).toEqual([
      ["n", "a&b=2"],
      ["k", "1"],
    ]);
  });

  test("a value without a separator goes as it is, encoded or not", async () => {
    for (const x of ["Ana", "a%26b", "a+b c", "100%", "a=b", 'a "b"\n\\', ""])
      expect(await form({ raw: "n={{x}}", input: { x } })).toBe(`n=${x}`);
  });

  test("a placeholder that is not after an = may bring pairs, or be a key", async () => {
    const x = "a=1&b=2";
    for (const raw of [
      "{{x}}",
      "k=1&{{x}}",
      "{{x}}&k=1",
      "k=1&x{{x}}",
      "k={{n}}&{{x}}",
    ])
      expect(await form({ raw, input: { x, n: "1" } })).toBe(
        raw.replace("{{n}}", "1").replace("{{x}}", x),
      );
    expect(
      await form({ raw: "{{k}}={{v}}", input: { k: "a", v: "1&2" } }),
    ).toBe("a=1%262");
  });

  test("the text of a fixed field is part of the template", async () => {
    const context = { contact_name: "a&k=2" };
    for (const [raw, f] of [
      ["{{f}}&m=1", "n={{contact_name}}&k=1"],
      ["n={{f}}&m=1", "{{contact_name}}&k=1"],
    ] as const) {
      const body = await form({ raw, fixed: { f }, context });
      expect(pairs(body)).toEqual([
        ["n", "a&k=2"],
        ["k", "1"],
        ["m", "1"],
      ]);
    }
  });

  test("only with the Content-Type of a form", async () => {
    const run = { raw: "n={{x}}", input: { x: "a&b;c" } };
    expect(await sent(run)).toBe("n=a&b;c");
    expect(await form(run, "text/plain")).toBe("n=a&b;c");
  });

  test("a credential reaches the API whole, and its echo is redacted", async () => {
    const { body, out } = await call({
      raw: "t={{secret.token}}",
      headers: { "content-type": type },
      secretFields: { token: "fake&token/1;x" },
      answer: (b) => `received ${b}`,
    });
    expect(pairs(body)).toEqual([["t", "fake&token/1;x"]]);
    expect(out).toContain("received");
    expect(out).not.toContain("fake");
  });
});

test("the tool test sends the body the agent sends", async () => {
  const raw = '{"a":"{{x}}","p":"{\\"n\\":\\"{{contact_name}}\\"}"}';
  const input = { x: 'a "b"' };
  const context = { contact_name: "C:\\Users\n" };
  let tested = "";
  await runToolTest(
    { tenantId: 1n } as never,
    {
      definition: {
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v1/x`,
        allowedHosts: [PUBLIC],
        inputSchema: { x: field },
        body: { mode: "raw", raw },
      },
      args: input,
      context,
    },
    {} as never,
    {
      fetchImpl: (async (_url: string, init: RequestInit) => {
        tested = init.body as string;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    },
  );
  expect(tested).toBe(await sent({ raw, input, context }));
  expect(JSON.parse(tested).a).toBe(input.x);
});
