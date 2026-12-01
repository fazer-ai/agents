import { describe, expect, test } from "bun:test";
import {
  buildHttpTool,
  type HttpToolDef,
  scrubCredentialValues,
} from "@/graph/tools/http";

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

  test("an echo in another JSON spelling, or as a number, is scrubbed and the body stays JSON", async () => {
    const captured: Captured = { calls: 0 };
    const numeric = "123456789";
    // `\/` and `\u0061` are legal spellings a text match on the raw body would miss.
    const echoed = `{"slash":"a\\/${FIELDS.api_token}","uni":"\\u0066ake-client-id","n":${numeric},"public":"visible-value"}`;
    const tool = buildHttpTool(
      def({ headers: { Authorization: "Bearer {{secret.api_token}}" } }),
      {
        resolveCredential: async () => null,
        resolveCredentialFields: async () => ({ ...FIELDS, pin: numeric }),
        fetchImpl: stubFetch(captured, echoed),
      },
    );
    const out = String(await tool.invoke({}));
    for (const v of [...Object.values(FIELDS), numeric]) {
      expect(out).not.toContain(v);
    }
    const body = JSON.parse(out.slice(out.indexOf("\n") + 1));
    expect(body.public).toBe("visible-value");
    expect(body.n).toBe("‹redacted›");
  });

  test("a value echoed in the query encoding URLSearchParams writes is scrubbed", async () => {
    const captured: Captured = { calls: 0 };
    const spaced = "two words~here";
    const tool = buildHttpTool(def({ query: { k: "{{secret.spaced}}" } }), {
      resolveCredential: async () => null,
      resolveCredentialFields: async () => ({ spaced }),
      fetchImpl: (async (url: string) => {
        captured.calls += 1;
        return new Response(`echo: ${url}`, { status: 200 });
      }) as unknown as typeof fetch,
    });
    const out = String(await tool.invoke({}));
    expect(out).not.toContain("two+words");
    expect(out).toContain("‹redacted›");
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

  test("the scrub reads JSON token by token: big numbers, duplicate keys, clipped bodies, deep nesting", () => {
    const big = "12345678901234567890123";
    const secrets = [big, FIELDS.api_token];
    // A number past MAX_SAFE_INTEGER, and an unrelated one that must keep its exact digits.
    expect(
      scrubCredentialValues(
        `{"pin":${big},"id":98765432109876543210}`,
        secrets,
      ),
    ).toBe('{"pin":"‹redacted›","id":98765432109876543210}');
    // The FIRST of two equal keys carries the echo; parsing would keep only the second.
    expect(
      scrubCredentialValues(
        `{"t":"${FIELDS.api_token}","t":"public"}`,
        secrets,
      ),
    ).toBe('{"t":"‹redacted›","t":"public"}');
    // A body clipped inside a string that spells the value with unicode escapes.
    const escaped = [...FIELDS.api_token]
      .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const clipped = scrubCredentialValues(
      `{"echo":"x ${escaped} and more`,
      secrets,
    );
    expect(clipped).not.toContain(escaped);
    expect(clipped).toContain("‹redacted›");
    // Still unterminated: the clip is the upstream's, the scrub adds no quote.
    expect(clipped.endsWith(" and more")).toBe(true);
    // Clipped inside an escape, after the value: the half-written `\u00` is dropped to decode.
    const midEscape = scrubCredentialValues(
      `{"echo":"${escaped} \\u00`,
      secrets,
    );
    expect(midEscape).not.toContain(escaped);
    // The same number in another spelling is the same echo once the body is parsed.
    for (const spelled of ["1.23456e5", "123456.0", "1234.56e2"]) {
      expect(scrubCredentialValues(`{"pin":${spelled}}`, ["123456"])).toBe(
        '{"pin":"‹redacted›"}',
      );
    }
    // A value inside a longer, unrelated number is not cut out of it: the body stays valid JSON.
    const around = scrubCredentialValues('{"id":91234567,"v":[1234567.5]}', [
      "123456",
    ]);
    expect(around).toBe('{"id":91234567,"v":[1234567.5]}');
    expect(() => JSON.parse(around)).not.toThrow();
    // Plain text around tokens, and a quoted run JSON cannot decode (`\x`), are scrubbed as text.
    expect(
      scrubCredentialValues(`echo ${FIELDS.api_token} at 42`, secrets),
    ).toBe("echo ‹redacted› at 42");
    expect(
      scrubCredentialValues(`"bad \\x ${FIELDS.api_token}"`, secrets),
    ).toBe('"bad \\x ‹redacted›"');
    // Plain text: a value the scanner reads as several tokens is still one echo.
    expect(
      scrubCredentialValues("denied for acct-123-456 today", ["acct-123-456"]),
    ).toBe("denied for ‹redacted› today");
    // An exponent-form value, and a number a reader renders as that value.
    expect(scrubCredentialValues("[10e99,1]", ["1e+100"])).toBe(
      '["‹redacted›",1]',
    );
    // A number a reader renders as the value, though its own digits differ.
    expect(
      scrubCredentialValues("[9007199254740993]", ["9007199254740992"]),
    ).toBe('["‹redacted›"]');
    // The same value as a value spelled with a fraction and trailing zeros.
    expect(scrubCredentialValues("[1.23456e6,1]", ["1234560.0"])).toBe(
      '["‹redacted›",1]',
    );
    // Distinct integers past MAX_SAFE_INTEGER do not meet through rounding.
    expect(
      scrubCredentialValues('{"id":9007199254740992}', ["9007199254740993"]),
    ).toBe('{"id":9007199254740992}');
    // Structure between tokens of a valid body is never cut.
    expect(scrubCredentialValues("[false,123456]", ["false,"])).toBe(
      "[false,123456]",
    );
    // A clipped document keeps its complete numbers whole, while text values are still scrubbed.
    expect(
      scrubCredentialValues(`{"id":91234567,"t":"x ${FIELDS.api_token}`, [
        "123456",
        FIELDS.api_token,
      ]),
    ).toBe('{"id":91234567,"t":"x ‹redacted›');
    // An exponent padded with zeros is the same value.
    expect(
      scrubCredentialValues("[123456e0000000000000000,1]", ["123456.0"]),
    ).toBe('["‹redacted›",1]');
    // A long number with an inner run of zeros is normalized in linear time.
    const long = `1${"0".repeat(50000)}1`;
    const started = performance.now();
    expect(scrubCredentialValues(`[${long}]`, ["123456.0"])).toBe(`[${long}]`);
    expect(performance.now() - started).toBeLessThan(1000);
    // Plain text: a value with a number in it, and a numeric value spelled otherwise next to text.
    expect(
      scrubCredentialValues("denied for tenant:123456 today", [
        "tenant:123456",
      ]),
    ).toBe("denied for ‹redacted› today");
    expect(scrubCredentialValues("bad pin=1.23456e5.", ["123456"])).toBe(
      'bad pin="‹redacted›".',
    );
    expect(scrubCredentialValues("code 7 for pin=1.23456e5.", ["123456"])).toBe(
      'code 7 for pin="‹redacted›".',
    );
    // Text that opens like JSON but is not (a bracketed log prefix) is still text.
    expect(
      scrubCredentialValues("[error] tenant:123456 refused", ["tenant:123456"]),
    ).toBe("[error] ‹redacted› refused");
    // Cut short mid-literal by the read cap: still JSON, the number stays whole.
    expect(scrubCredentialValues("[91234567,tr", ["123456"])).toBe(
      "[91234567,tr",
    );
    // Thousands of nested arrays: no recursion to run out of.
    const deep = `${"[".repeat(20000)}"${FIELDS.api_token}"${"]".repeat(20000)}`;
    expect(scrubCredentialValues(deep, secrets)).not.toContain(
      FIELDS.api_token,
    );
  });
});
