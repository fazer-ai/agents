import { describe, expect, test } from "bun:test";
import {
  buildHttpTool,
  type HttpToolDef,
  scrubCredentialValues,
} from "@/graph/tools/http";
import { MAX_OUTBOUND_BODY_CHARS } from "@/lib/outbound";

// `{{secret.<field>}}`: one field of a `multi_field` credential. 8.8.8.8 is a public IP
// literal, so the SSRF guard needs no DNS and these tests never touch the network.
const PUBLIC = "8.8.8.8";

interface Captured {
  url?: string;
  init?: RequestInit;
  calls: number;
}

function stubFetch(captured: Captured, bodyText = '{"ok":true}') {
  return (async (url: string, init: RequestInit) => {
    captured.calls += 1;
    captured.url = url;
    captured.init = init;
    return new Response(bodyText, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function def(over: Partial<HttpToolDef> = {}): HttpToolDef {
  return {
    name: "partner",
    method: "GET",
    urlTemplate: `https://${PUBLIC}/v1/thing`,
    allowedHosts: [PUBLIC],
    headers: {},
    inputSchema: {},
    credentialRef: "vault:1",
    credentialKind: "multi_field",
    ...over,
  };
}

const FIELDS = {
  cf_client_id: "fake-client-id",
  cf_client_secret: "fake-client-secret",
  api_token: "fake-api-token",
};

describe("{{secret.<field>}} on a multi_field credential", () => {
  test("three headers come from three fields of ONE credential", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({
        headers: {
          "CF-Access-Client-Id": "{{secret.cf_client_id}}",
          "CF-Access-Client-Secret": "{{ secret.cf_client_secret }}",
          Authorization: "Bearer {{secret.api_token}}",
        },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["CF-Access-Client-Id"]).toBe(FIELDS.cf_client_id);
    expect(headers["CF-Access-Client-Secret"]).toBe(FIELDS.cf_client_secret);
    expect(headers.Authorization).toBe(`Bearer ${FIELDS.api_token}`);
  });

  test("a field resolves in the URL path and query, the raw body and a fixed value", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({
        method: "POST",
        urlTemplate: `https://${PUBLIC}/v1/{{secret.cf_client_id}}?q={{secret.api_token}}`,
        query: { extra: "{{acct}}" },
        inputSchema: {
          acct: { source: "fixed", value: "{{secret.cf_client_secret}}" },
        },
        body: { mode: "raw", raw: '{"t":"{{secret.api_token}}"}' },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const url = new URL(captured.url as string);
    expect(url.pathname).toBe(`/v1/${FIELDS.cf_client_id}`);
    expect(url.searchParams.get("q")).toBe(FIELDS.api_token);
    expect(url.searchParams.get("extra")).toBe(FIELDS.cf_client_secret);
    expect(captured.init?.body).toBe(`{"t":"${FIELDS.api_token}"}`);
  });

  test("a field the credential lacks renders empty and is reported by NAME, never by value", async () => {
    const captured: Captured = { calls: 0 };
    const notes: { phase: string; detail?: Record<string, unknown> }[] = [];
    const tool = buildHttpTool(
      def({
        headers: {
          "X-Holdout": "antes{{secret.nope}}depois",
          "X-Present": "{{secret.api_token}}",
        },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => ({ api_token: FIELDS.api_token }),
        fetchImpl: stubFetch(captured),
        onSideEffectError: (e) => notes.push(e),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["X-Holdout"]).toBe("antesdepois");
    expect(headers["X-Present"]).toBe(FIELDS.api_token);
    const missing = notes.find((n) => n.phase === "secret_field_missing");
    expect(missing?.detail).toEqual({ fields: ["nope"] });
    expect(JSON.stringify(notes)).not.toContain(FIELDS.api_token);
  });

  test("a field name that is an Object prototype member is missing, not a function's source", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({ headers: { "X-Proto": "{{secret.toString}}" } }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["X-Proto"]).toBe("");
  });

  test("a field in the URL that the credential lacks refuses the call, like a missing {{secret}}", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({ urlTemplate: `https://${PUBLIC}/v1/{{secret.nope}}` }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await expect(tool.invoke({})).rejects.toThrow(
      /secret\.nope.*credential resolved no value/,
    );
    expect(captured.calls).toBe(0);
  });

  test("a field cannot move the host: the call is refused before any request", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({
        urlTemplate: "https://{{secret.cf_client_id}}.partner.example/v1",
        allowedHosts: [],
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await expect(tool.invoke({})).rejects.toThrow(/origin/);
    expect(captured.calls).toBe(0);
  });

  test("a response that echoes a field value reaches the model with the value scrubbed", async () => {
    const captured: Captured = { calls: 0 };
    const echoed = JSON.stringify({
      a: FIELDS.cf_client_id,
      b: FIELDS.cf_client_secret,
      c: `Bearer ${FIELDS.api_token}`,
      public: "visible-value",
    });
    const tool = buildHttpTool(
      def({
        headers: {
          "CF-Access-Client-Id": "{{secret.cf_client_id}}",
          "CF-Access-Client-Secret": "{{secret.cf_client_secret}}",
          Authorization: "Bearer {{secret.api_token}}",
        },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured, echoed),
      },
    );
    const out = String(await tool.invoke({}));
    for (const v of Object.values(FIELDS)) expect(out).not.toContain(v);
    expect(out).toContain("visible-value");
  });

  test("{{secret}} on a multi_field credential renders nothing: there is no single value", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(def({ headers: { "X-Whole": "{{secret}}" } }), {
      resolveCredential: async () => "SHOULD-NOT-BE-ASKED",
      resolveCredentialFields: async () => FIELDS,
      fetchImpl: stubFetch(captured),
    });
    await tool.invoke({});
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["X-Whole"]).toBe("");
  });

  test("a single-value credential ignores {{secret.<field>}} and keeps {{secret}} as before", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({
        credentialKind: "generic",
        headers: {
          Authorization: "Bearer {{secret}}",
          "X-Field": "{{secret.api_token}}",
        },
      }),
      {
        resolveCredential: async () => "WHOLE-VALUE-123",
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured, '{"echo":"WHOLE-VALUE-123"}'),
      },
    );
    const out = String(await tool.invoke({}));
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer WHOLE-VALUE-123");
    expect(headers["X-Field"]).toBe("");
    // Unchanged behavior: a single-value tool's response reaches the model as the server wrote it.
    expect(out).toContain("WHOLE-VALUE-123");
  });

  test("an echo as sent or as JSON escapes it is scrubbed, and the rest of the body is untouched", async () => {
    const captured: Captured = { calls: 0 };
    const quoted = 'with "quotes" in';
    // `JSON.stringify` escapes the quotes, the spelling an upstream that echoes JSON writes.
    const echoed = `{"raw":"Bearer ${FIELDS.api_token}","esc":${JSON.stringify(quoted)},"id":91234567,"public":"visible-value"}`;
    const tool = buildHttpTool(
      def({ headers: { Authorization: "Bearer {{secret.api_token}}" } }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => ({ ...FIELDS, quoted }),
        fetchImpl: stubFetch(captured, echoed),
      },
    );
    const out = String(await tool.invoke({}));
    expect(out).not.toContain(FIELDS.api_token);
    expect(out).not.toContain('with \\"quotes\\" in');
    const body = JSON.parse(out.slice(out.indexOf("\n") + 1));
    expect(body).toEqual({
      raw: "Bearer ‹redacted›",
      esc: "‹redacted›",
      id: 91234567,
      public: "visible-value",
    });
  });

  test("a kv body row reads the vault even when an AI field shares the secret name", async () => {
    const captured: Captured = { calls: 0 };
    const tool = buildHttpTool(
      def({
        method: "POST",
        inputSchema: { "secret.api_token": { type: "string" } },
        body: {
          mode: "kv",
          rows: [{ key: "t", value: "{{secret.api_token}}" }],
        },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured),
      },
    );
    await tool.invoke({ "secret.api_token": "from-the-model" });
    expect(JSON.parse(captured.init?.body as string)).toEqual({
      t: FIELDS.api_token,
    });
  });

  test("a long body read whole is not reported as cut by the read cap after its echoes are scrubbed", async () => {
    const captured: Captured = { calls: 0 };
    const echoes = Array.from({ length: 4000 }, () => FIELDS.api_token).join(
      " ",
    );
    const notes: Array<{ phase: string; detail?: Record<string, unknown> }> =
      [];
    const tool = buildHttpTool(
      def({ headers: { Authorization: "Bearer {{secret.api_token}}" } }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        onSideEffectError: (e) => notes.push(e),
        fetchImpl: stubFetch(captured, `{"echo":"${echoes}"}`),
      },
    );
    await tool.invoke({});
    const note = notes.find((x) => x.phase === "response_clipped");
    expect(note).toBeDefined();
    expect(note?.detail?.readCap).toBeUndefined();
  });

  test("at runtime, a value the read cap cuts through is redacted, and the cap is reported at its real size", async () => {
    const captured: Captured = { calls: 0 };
    // The read keeps MAX_OUTBOUND_BODY_CHARS characters, so the body ends five into the value.
    const head = `${FIELDS.api_token} `.repeat(100);
    const big = `${head}${"x".repeat(MAX_OUTBOUND_BODY_CHARS - head.length - 5)}${FIELDS.api_token}tail`;
    const notes: Array<{ phase: string; detail?: Record<string, unknown> }> =
      [];
    const deps = {
      resolveCredential: async () => null,
      resolveCredentialFields: async () => FIELDS,
      onSideEffectError: (e: {
        phase: string;
        detail?: Record<string, unknown>;
      }) => notes.push(e),
      fetchImpl: stubFetch(captured, big),
    };
    const whole = String(
      await buildHttpTool(def(), {
        ...deps,
        maxResponseChars: 2 * MAX_OUTBOUND_BODY_CHARS,
      }).invoke({}),
    );
    expect(whole.endsWith("x‹redacted›")).toBe(true);
    await buildHttpTool(def(), deps).invoke({});
    const note = notes.find((x) => x.phase === "response_clipped");
    expect(note?.detail?.readCap).toBe(MAX_OUTBOUND_BODY_CHARS);
  });

  test("a value inside a longer one is never redacted first, which would leave the longer one's rest", () => {
    expect(
      scrubCredentialValues("key fake-api-token-extended end", [
        "fake-api-token",
        "fake-api-token-extended",
      ]),
    ).toBe("key ‹redacted› end");
    expect(
      scrubCredentialValues("key fake-api-token-extended end", [
        "fake-api-token-extended",
        "fake-api-token",
      ]),
    ).toBe("key ‹redacted› end");
  });

  test("a value echoed in the URL encodings the request carried it in is scrubbed", async () => {
    const spaced = "two words/here+more";
    const tool = buildHttpTool(
      def({
        urlTemplate: `https://${PUBLIC}/v1/{{secret.spaced}}`,
        query: { k: "{{secret.spaced}}" },
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => ({ spaced }),
        fetchImpl: (async (url: string) =>
          new Response(`echo: ${url}`, {
            status: 200,
          })) as unknown as typeof fetch,
      },
    );
    const out = String(await tool.invoke({}));
    expect(out).not.toContain(encodeURIComponent(spaced));
    expect(out).not.toContain("two+words");
    expect(out.split("‹redacted›").length - 1).toBe(2);
  });

  test("a JSON string that spells a value with escapes of its own is scrubbed before projection", async () => {
    const captured: Captured = { calls: 0 };
    const escaped = [...FIELDS.api_token]
      .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const tool = buildHttpTool(
      def({ outputSchema: { mode: "template", template: "token={{echo}}" } }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => FIELDS,
        fetchImpl: stubFetch(captured, `{"echo":"${escaped}"}`),
      },
    );
    const out = String(await tool.invoke({}));
    expect(out).not.toContain(FIELDS.api_token);
    expect(out).toContain("token=‹redacted›");
  });

  test("a JSON-escaped value in a string the read cap left unterminated is scrubbed", () => {
    const quoted = 'with "quotes" in';
    expect(
      scrubCredentialValues(
        `{"e":"say ${JSON.stringify(quoted).slice(1, -1)} and more`,
        [quoted],
        true,
      ),
    ).toBe('{"e":"say ‹redacted› and more');
  });

  test("a cut inside a longer value is measured before a shorter value it starts with is replaced", () => {
    expect(
      scrubCredentialValues(
        "x fake-api-token-ext",
        [FIELDS.api_token, "fake-api-token-extended"],
        true,
      ),
    ).toBe("x ‹redacted›");
  });

  test("the cut is found in time linear in the value, whatever the body repeats", () => {
    const value = `${"a".repeat(30000)}b`;
    const started = performance.now();
    expect(scrubCredentialValues("a".repeat(200000), [value], true)).toBe(
      `${"a".repeat(200000 - 30000)}‹redacted›`,
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a whole value that ends at the read cap is redacted, even when its own start repeats at its end", () => {
    expect(scrubCredentialValues("x abcdefga", ["abcdefga"], true)).toBe(
      "x ‹redacted›",
    );
    // Occurrences that overlap each other are one redaction, with no fragment left between them.
    expect(scrubCredentialValues("x abababababab y", ["abababab"])).toBe(
      "x ‹redacted› y",
    );
  });

  test("a value echoed in the URL as the parser serialized it is scrubbed", async () => {
    const quoted = "it's a long key";
    const tool = buildHttpTool(
      def({
        urlTemplate: `https://${PUBLIC}/v1/{{secret.quoted}}?k={{secret.quoted}}`,
      }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => ({ quoted }),
        fetchImpl: (async (url: string) =>
          new Response(`echo: ${url}`, {
            status: 200,
          })) as unknown as typeof fetch,
      },
    );
    const out = String(await tool.invoke({}));
    expect(decodeURIComponent(out)).not.toContain(quoted);
    expect(out.split("‹redacted›").length - 1).toBe(2);
  });

  test("a form-encoded query value with a lone surrogate is scrubbed as URLSearchParams sent it", () => {
    const value = "abcdefgh\uD800";
    const sent = new URLSearchParams({ value }).toString().substring(6);
    expect(scrubCredentialValues(`q=${sent}`, [value])).toBe("q=‹redacted›");
  });

  test("an escaped value in a JSON string the read cap left unterminated is scrubbed, whole or cut", () => {
    const value = "abc/defgh-key";
    expect(
      scrubCredentialValues('{"e":"pre abc\\/defgh-key tail', [value], true),
    ).toBe('{"e":"pre ‹redacted› tail');
    expect(scrubCredentialValues('{"e":"pre abc\\/def', [value], true)).toBe(
      '{"e":"pre ‹redacted›',
    );
    // The cut split an escape after the whole value: what precedes it still decodes.
    expect(
      scrubCredentialValues('{"e":"pre abc\\/defgh-key \\u00', [value], true),
    ).toBe('{"e":"pre ‹redacted› ');
  });

  test("escaped strings are scanned once, however many escaped quotes an unterminated one holds", () => {
    const body = `"${'\\"'.repeat(200000)}`;
    const started = performance.now();
    scrubCredentialValues(body, ["fake-api-token"], true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a JSON string is decoded as it arrived, before a raw match could split one of its escapes", () => {
    const out = scrubCredentialValues(
      '{"e":"\\/abcdefgh-1 and x\\/yzabcdef"}',
      ["/abcdefgh-1", "x/yzabcdef"],
    );
    expect(JSON.parse(out)).toEqual({ e: "‹redacted› and ‹redacted›" });
  });

  test("only a whole JSON number token outside a string becomes a JSON string", () => {
    const out = scrubCredentialValues(
      '{"s":"ids:12345678,done","n": -1234567.5}',
      ["12345678", "-1234567.5"],
    );
    expect(JSON.parse(out)).toEqual({
      s: "ids:‹redacted›,done",
      n: "‹redacted›",
    });
    expect(JSON.parse(scrubCredentialValues("12345678", ["12345678"]))).toBe(
      "‹redacted›",
    );
  });

  test("a value inside a longer JSON number redacts the whole number as a JSON string", () => {
    const out = scrubCredentialValues(
      '{"n": 41235, "m":[9123, 7], "f": -0.1234e5, "s":"x41235"}',
      ["123"],
    );
    expect(JSON.parse(out)).toEqual({
      n: "‹redacted›",
      m: ["‹redacted›", 7],
      f: "‹redacted›",
      s: "x4‹redacted›5",
    });
    expect(JSON.parse(scrubCredentialValues(" 9123\n", ["123"]))).toBe(
      "‹redacted›",
    );
    expect(JSON.parse(scrubCredentialValues("[9123, 7]", ["123"]))).toEqual([
      "‹redacted›",
      7,
    ]);
    // Two values inside one number are one redaction of the whole number.
    expect(
      JSON.parse(scrubCredentialValues('{"n":112233}', ["11", "33"])),
    ).toEqual({ n: "‹redacted›" });
  });

  test("a value inside digits that are not a JSON value is redacted where it matched", () => {
    expect(scrubCredentialValues("order 41235 is ready", ["123"])).toBe(
      "order 4‹redacted›5 is ready",
    );
    // Plain text whose number follows a colon or a comma is still not a JSON value.
    expect(scrubCredentialValues("Order ID: 9123456780", ["12345678"])).toBe(
      "Order ID: 9‹redacted›0",
    );
    expect(scrubCredentialValues("ids 1, 9123456780", ["12345678"])).toBe(
      "ids 1, 9‹redacted›0",
    );
    expect(
      scrubCredentialValues("[INFO] Order ID: 9123456780", ["12345678"]),
    ).toBe("[INFO] Order ID: 9‹redacted›0");
    // A body the read cap cut does not parse as JSON, so its digits are kept too.
    expect(
      scrubCredentialValues('{"id":9123456780,"name":"x', ["12345678"], true),
    ).toBe('{"id":9‹redacted›0,"name":"x');
    expect(scrubCredentialValues("id 12345678 ok", ["12345678"])).toBe(
      "id ‹redacted› ok",
    );
    // A whole number in plain text is quoted, as a whole match always was.
    expect(scrubCredentialValues("Order ID: 12345678", ["12345678"])).toBe(
      'Order ID: "‹redacted›"',
    );
    expect(scrubCredentialValues('{"a":[45, 67]}', ["5, 6"])).toBe(
      '{"a":[4‹redacted›7]}',
    );
    // A number whose start an earlier match already took, or a match that runs on past the
    // number, is not a whole number: no JSON string is written over it.
    expect(scrubCredentialValues("[1, 23]", [", 2", "3"])).toBe(
      "[1‹redacted›‹redacted›]",
    );
    expect(scrubCredentialValues("[123, 45]", ["1", "3, 4"])).toBe(
      "[‹redacted›2‹redacted›5]",
    );
  });

  test("overlapping whole matches of a long repetitive value are found in linear time", () => {
    const started = performance.now();
    expect(
      scrubCredentialValues(`x ${"a".repeat(400000)} y`, ["a".repeat(100000)]),
    ).toBe("x ‹redacted› y");
    expect(
      scrubCredentialValues(`x ${"ab".repeat(200000)}`, [
        `${"ab".repeat(50000)}a`,
      ]),
    ).toBe("x ‹redacted›b");
    // A long run of digits that is not a JSON value, holding a match at every position.
    expect(scrubCredentialValues(`${"1".repeat(200000)}x`, ["1"]).length).toBe(
      200000 * "‹redacted›".length + 1,
    );
    // A JSON number holding a match at every position, the last of which runs on past it.
    expect(scrubCredentialValues(`[${"1".repeat(200000)}]`, ["1", "1]"])).toBe(
      `[${"‹redacted›".repeat(200000)}`,
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("many escaped strings against a long value are scrubbed in time linear in the two", () => {
    const body = `[${Array.from({ length: 50000 }, () => '"\\/x"').join(",")}]`;
    const started = performance.now();
    expect(scrubCredentialValues(body, [`${"k".repeat(20000)}/`], true)).toBe(
      body,
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("overlapping matches of many values over a long repetitive body stay bounded", () => {
    const values = Array.from({ length: 20 }, (_, i) => "a".repeat(8 + i));
    const started = performance.now();
    expect(scrubCredentialValues("a".repeat(1_000_000), values)).toBe(
      "‹redacted›",
    );
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("a body cut short by the read cap loses the start of a value it ends on", () => {
    const values = [FIELDS.api_token, FIELDS.cf_client_id];
    // Cut inside the value: the prefix it ends on is redacted.
    expect(
      scrubCredentialValues('{"echo":"Bearer fake-api-to', values, true),
    ).toBe('{"echo":"Bearer ‹redacted›');
    // The longest start wins when two values begin alike.
    expect(scrubCredentialValues("x fake-client-i", values, true)).toBe(
      "x ‹redacted›",
    );
    // A body read whole keeps a tail that merely looks like a start.
    expect(scrubCredentialValues("ends in fake-api-to", values)).toBe(
      "ends in fake-api-to",
    );
    // A clipped body that ends on unrelated text is left alone.
    expect(scrubCredentialValues('{"a":"b"', values, true)).toBe('{"a":"b"');
  });
});
