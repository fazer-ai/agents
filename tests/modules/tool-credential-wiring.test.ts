import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { buildHttpTool, type HttpToolDef } from "@/graph/tools/http";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { toolCreate, toolUpdate } from "@/modules/mcp/write-agents";
import { unusedCredentialWarning } from "@/modules/tool-definitions/credential-wiring";
import {
  renderedVariableNames,
  type ToolShapePatch,
} from "@/modules/tool-definitions/normalize";
import { SECRET_TYPE_IDS } from "@/modules/vault/secret-types";
import {
  createVaultEntry,
  readVaultRefId,
  updateVaultEntry,
} from "@/modules/vault/service";
import { dbProbeFailed } from "@/tests/db-gate";

// An HTTP tool may reference a `generic` credential no template interpolates (it may not be wired
// yet), but the request then goes out UNAUTHENTICATED and the 401/403 reads as a bad credential, so
// the write warns. THE FENCE IS EXECUTION, NOT A LIST: each row is built ONCE, run by the real
// executor against a captured fetch and read as the shapes a write stores, and the two must agree.
// Rows that reading templates gets wrong: a GET's body is assembled and discarded, a fixed field
// leaves only if something emitted names it, a typed credential's auto-injection is SKIPPED when the
// operator wrote its target header, and a stored single-brace `{secret}` is normalized and reaches.

const PUBLIC = "8.8.8.8";
const SECRET = "SECRET123";

interface Captured {
  url?: string;
  init?: RequestInit;
}

const stubFetch = (captured: Captured) =>
  (async (url: string, init: RequestInit) => {
    captured.url = url;
    captured.init = init;
    return new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

// One row, and the two projections of it. Written once so the executor and the scanner cannot be
// given different tools by accident, which is the only way a fence like this lies.
interface Wiring {
  label: string;
  reaches: boolean;
  method?: string;
  kind?: string;
  paramName?: string | null;
  credentialBaseUrl?: string;
  ackMessage?: string;
  allowedHosts?: string[];
  urlTemplate?: string;
  headers?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  inputSchema?: unknown;
}

const asDef = (w: Wiring): HttpToolDef => ({
  name: "thing",
  method: w.method ?? "GET",
  urlTemplate: w.urlTemplate ?? `https://${PUBLIC}/v1/thing`,
  allowedHosts: w.allowedHosts ?? [PUBLIC],
  headers: (w.headers ?? {}) as Record<string, string>,
  query: w.query,
  body: w.body,
  inputSchema: w.inputSchema ?? {},
  credentialRef: "vault:1",
  credentialKind: w.kind ?? "generic",
  credentialParamName: w.paramName ?? null,
  credentialBaseUrl: w.credentialBaseUrl ?? null,
  ackMessage: w.ackMessage ?? null,
});

const asShapes = (w: Wiring): ToolShapePatch => ({
  urlTemplate: w.urlTemplate ?? `https://${PUBLIC}/v1/thing`,
  headers: w.headers ?? {},
  query: w.query,
  body: w.body,
  inputSchema: w.inputSchema ?? {},
});

// Invoked with NO model input, which is the reading the warning has to take: a credential that
// leaves on some invocations is a credential that leaves. One row below depends on exactly that —
// the runtime skips a lone AI placeholder the model omits, and the earlier row's `{{secret}}` stays.
async function secretLeft(w: Wiring): Promise<boolean> {
  const captured: Captured = {};
  const tool = buildHttpTool(asDef(w), {
    resolveCredential: async () => SECRET,
    fetchImpl: stubFetch(captured),
  });
  // A REQUIRED ai field is supplied, because zod refuses the call without it — which is the
  // very reason its row always overwrites. Everything optional is left out, so the runtime takes the
  // omission branch the table is reading.
  const input: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(
    (w.inputSchema ?? {}) as Record<
      string,
      { required?: unknown; enumValues?: unknown; type?: unknown }
    >,
  )) {
    // TRUTHY, like `parseFields`' own `!!s.required` — a spec may carry anything there. The VALUE
    // follows the declared type, because that is what zod enforces: an enum takes one of its own
    // values, a number a number, and a `string` carrying an `enumValues` decoration takes anything,
    // which is the whole point of one of the rows below.
    if (!spec?.required) continue;
    const values = spec.enumValues;
    if (spec.type === "enum" && Array.isArray(values)) {
      input[name] = values[0];
    } else if (spec.type === "integer" || spec.type === "number") {
      input[name] = 7;
    } else if (spec.type === "boolean") {
      input[name] = true;
    } else {
      input[name] = "model-value";
    }
  }
  // NOTE: the runtime declares this one for itself when the tool has an ack, and zod rejects the
  // call without it — so a row with an ack has to supply it, exactly like a required field.
  if (w.ackMessage) input.__wait_message = "one moment";
  (await tool.invoke(input)) as unknown as ToolMessage;
  const headers = captured.init?.headers as Record<string, string> | undefined;
  return [
    // The URL as far as it is TRANSMITTED. A stub fetch is handed the whole string, fragment and
    // all, and the wire is not — the test below measures that against a real socket, and without
    // this cut a credential written into a fragment would read here as sent.
    (captured.url ?? "").split("#")[0] ?? "",
    ...Object.values(headers ?? {}),
    String(captured.init?.body ?? ""),
  ]
    .join(" | ")
    .includes(SECRET);
}

const scannerSaysReaches = (w: Wiring): boolean =>
  unusedCredentialWarning(
    {
      kind: w.kind ?? "generic",
      paramName: w.paramName ?? null,
      baseUrl: w.credentialBaseUrl ?? null,
    },
    w.method ?? "GET",
    asShapes(w),
    {
      ackMessage: w.ackMessage ?? null,
      allowedHosts: w.allowedHosts ?? [PUBLIC],
    },
  ) === null;

const CASES: Wiring[] = [
  // ── the five interpolation sites ──
  {
    label: "{{secret}} in url_template",
    reaches: true,
    urlTemplate: `https://${PUBLIC}/v1/{{secret}}`,
  },
  {
    label: "{{secret}} in a header",
    reaches: true,
    headers: { "X-Auth": "{{secret}}" },
  },
  {
    label: "{{secret}} in a query value",
    reaches: true,
    query: { token: "{{secret}}" },
  },
  {
    label: "{{secret}} in a raw body, on a POST",
    reaches: true,
    method: "POST",
    body: { mode: "raw", raw: '{"t":"{{secret}}"}' },
  },
  {
    label: "{{secret}} in a kv body row, on a POST",
    reaches: true,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "t", value: "{{secret}}" }] },
  },
  {
    label: "{{secret}} in a fixed field the URL names",
    reaches: true,
    urlTemplate: `https://${PUBLIC}/v1/{{tok}}`,
    inputSchema: {
      tok: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },

  // ── a template that is assembled and discarded ──
  {
    label: "a raw body on a GET is never sent",
    reaches: false,
    method: "GET",
    body: { mode: "raw", raw: '{"t":"{{secret}}"}' },
  },
  {
    label: "a raw body on a DELETE is never sent either",
    reaches: false,
    method: "DELETE",
    body: { mode: "raw", raw: '{"t":"{{secret}}"}' },
  },
  {
    label: "a fixed field nothing references, with a kv body",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    inputSchema: {
      tok: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label: "the same fixed field, with a legacy fields body that assembles it",
    reaches: true,
    method: "POST",
    inputSchema: {
      tok: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label: "{{secret}} in an AI field's value is not interpolated",
    reaches: false,
    inputSchema: { tok: { type: "string", value: "{{secret}}" } },
  },

  // ── auto-injection, and the operator's value winning over it ──
  {
    label: "bearer_token injects on its own",
    reaches: true,
    kind: "bearer_token",
  },
  {
    label: "bearer_token whose Authorization header the operator already wrote",
    reaches: false,
    kind: "bearer_token",
    headers: { Authorization: "constant" },
  },
  {
    label: "…unless what they wrote is {{secret}}",
    reaches: true,
    kind: "bearer_token",
    headers: { Authorization: "Bearer {{secret}}" },
  },
  {
    label: "a header kind injects into its own param name",
    reaches: true,
    kind: "header",
    paramName: "X-Api-Key",
  },
  {
    label: "…and is shadowed by that header in any casing",
    reaches: false,
    kind: "header",
    paramName: "X-Api-Key",
    headers: { "x-api-key": "constant" },
  },
  {
    label: "a query kind injects its param",
    reaches: true,
    kind: "query",
    paramName: "token",
  },
  {
    label: "…and is shadowed by an explicit query value",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "constant" },
  },
  {
    label: "…and by one hand-written into the URL",
    reaches: false,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?token=constant`,
  },

  // ── the query map, which the runtime reads on its own terms ──
  {
    label: "a query value the URL template already spells is discarded",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/thing?token=fixed`,
    query: { token: "{{secret}}" },
  },
  {
    label:
      "a query kind shadowed by a NON-string literal the runtime stringifies",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: 123 },
  },
  {
    label: "…and not shadowed by an empty one, which the runtime skips",
    reaches: true,
    kind: "query",
    paramName: "token",
    query: { token: "" },
  },
  {
    label: "a fixed field whose NAME cannot be a placeholder reaches nothing",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    inputSchema: {
      "a[b": { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },

  {
    label: "a query key the URL spells past a value that carries its own '?'",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/thing?redirect=https://a.test/?x=1&token=fixed`,
    query: { token: "{{secret}}" },
  },
  {
    label: "a query kind shadowed by a value that cannot interpolate empty",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "prefix-{{contact_name}}" },
  },
  {
    label: "…and not shadowed by one that can",
    reaches: true,
    kind: "query",
    paramName: "token",
    query: { token: "{{contact_name}}" },
  },
  {
    label: "{{secret}} in a URL fragment is written and never transmitted",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/thing#token={{secret}}`,
  },

  {
    label: "a kv row a later row overwrites is assembled and discarded",
    reaches: false,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: "fixed" },
      ],
    },
  },
  {
    label: "…and the row that wins is the one that counts",
    reaches: true,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "fixed" },
        { key: "auth", value: "{{secret}}" },
      ],
    },
  },
  {
    label: "a kv row with a blank key emits nothing",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "  ", value: "{{secret}}" }] },
  },
  {
    label: "a query kind shadowed through a fixed field that is always set",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "{{configured}}" },
    inputSchema: {
      configured: { type: "string", source: "fixed", value: "abc" },
    },
  },
  {
    label: "…and not shadowed through one that may resolve empty",
    reaches: true,
    kind: "query",
    paramName: "token",
    query: { token: "{{configured}}" },
    inputSchema: {
      configured: {
        type: "string",
        source: "fixed",
        value: "{{contact_name}}",
      },
    },
  },

  {
    label:
      "a query kind shadowed by the legacy query derivation, on a non-body method",
    reaches: false,
    method: "GET",
    kind: "query",
    paramName: "token",
    inputSchema: { token: { type: "string", source: "fixed", value: "xyz" } },
  },
  {
    label: "…not when that field is spent on the path instead",
    reaches: true,
    method: "GET",
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/{{token}}`,
    inputSchema: { token: { type: "string", source: "fixed", value: "xyz" } },
  },
  {
    label: "…and not on a POST, which assembles a body instead of a query",
    reaches: true,
    method: "POST",
    kind: "query",
    paramName: "token",
    inputSchema: { token: { type: "string", source: "fixed", value: "xyz" } },
  },
  {
    label:
      "a URL query KEY that is a fixed placeholder still takes the parameter",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/thing?{{auth_param}}=constant`,
    query: { token: "{{secret}}" },
    inputSchema: {
      auth_param: { type: "string", source: "fixed", value: "token" },
    },
  },

  {
    label: "a kv row a later LONE AI placeholder may not overwrite",
    reaches: true,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: "{{override}}" },
      ],
    },
    inputSchema: { override: { type: "string" } },
  },
  {
    label:
      "…but a lone FIXED placeholder always resolves, so it always overwrites",
    reaches: false,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: "{{override}}" },
      ],
    },
    inputSchema: {
      override: { type: "string", source: "fixed", value: "constant" },
    },
  },
  {
    label:
      "a fixed query key holding a URL metacharacter is ONE parameter, not two",
    reaches: true,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{auth_param}}=constant`,
    inputSchema: {
      auth_param: { type: "string", source: "fixed", value: "token&x" },
    },
  },

  {
    label:
      "{{secret}} stored in the credential's own base, under a relative template",
    reaches: true,
    urlTemplate: "/v1/thing",
    credentialBaseUrl: `https://${PUBLIC}/{{secret}}`,
  },
  {
    label: "…and an absolute template ignores that base entirely",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/thing`,
    credentialBaseUrl: `https://${PUBLIC}/{{secret}}`,
  },
  {
    label:
      "a lone {{secret}} row on a tool that DECLARES an ai field called secret",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "auth", value: "{{secret}}" }] },
    inputSchema: { secret: { type: "string" } },
  },
  {
    label: "a later lone AI row that is REQUIRED always overwrites",
    reaches: false,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: "{{override}}" },
      ],
    },
    inputSchema: { override: { type: "string", required: true } },
  },

  {
    label: "a query key nothing here can resolve is unknown, not a literal `_`",
    reaches: true,
    kind: "query",
    paramName: "_",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{field}}=constant`,
    inputSchema: { field: { type: "string", required: true } },
  },

  {
    label: "a header value the runtime String()s before interpolating",
    reaches: true,
    headers: { "X-Auth": ["Bearer {{secret}}"] },
  },

  {
    label: "a header kind aimed at the Content-Type the runtime writes itself",
    reaches: false,
    method: "POST",
    kind: "header",
    paramName: "Content-Type",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
  },
  {
    label: "…which a GET does not write, so there it injects",
    reaches: true,
    method: "GET",
    kind: "header",
    paramName: "Content-Type",
  },
  {
    label: "a fixed field with no value still takes its query parameter",
    reaches: false,
    method: "GET",
    kind: "query",
    paramName: "token",
    inputSchema: { token: { type: "string", source: "fixed" } },
  },

  {
    label: "a legacy headers ARRAY, which the runtime still walks",
    reaches: true,
    headers: ["{{secret}}"] as unknown as Record<string, unknown>,
  },

  {
    label:
      "a query kind shadowed by a REQUIRED ai field in the legacy derivation",
    reaches: false,
    method: "GET",
    kind: "query",
    paramName: "token",
    inputSchema: { token: { type: "string", required: true } },
  },
  {
    label: "…and not by an optional one, which the model may omit",
    reaches: true,
    method: "GET",
    kind: "query",
    paramName: "token",
    inputSchema: { token: { type: "string" } },
  },
  {
    label: "a legacy query ARRAY, which the runtime still walks",
    reaches: true,
    query: ["{{secret}}"] as unknown as Record<string, unknown>,
  },
  {
    label:
      "an explicit query key that happens to look like the unresolved marker",
    reaches: true,
    urlTemplate: `https://${PUBLIC}/v1/thing?{{field}}=x`,
    query: { "((unresolved-a))": "{{secret}}" },
    inputSchema: { field: { type: "string", required: true } },
  },

  {
    label:
      "a fixed field named like an Object member does not resolve a URL key",
    reaches: true,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{toString}}=x`,
    inputSchema: {
      toString: { type: "string", source: "fixed", value: "token" },
    },
  },

  {
    label:
      "a query value naming an Object member is never empty, so it shadows",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "{{toString}}" },
    inputSchema: {
      toString: { type: "string", source: "fixed", value: "abc" },
    },
  },
  {
    label: "a legacy inputSchema ARRAY, whose fields are named 0, 1, 2",
    reaches: true,
    method: "POST",
    inputSchema: [
      { type: "string", source: "fixed", value: "{{secret}}" },
    ] as unknown as Record<string, unknown>,
  },

  {
    label:
      "a header credential aimed at __proto__, which no assignment can create",
    reaches: false,
    kind: "header",
    paramName: "__proto__",
  },
  {
    label:
      "…and {{secret}} written into a header of that name is lost the same way",
    reaches: false,
    headers: JSON.parse('{"__proto__":"{{secret}}"}'),
  },

  {
    label:
      "a fixed field named toString does not carry its value into a header",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    headers: { "X-Auth": "{{toString}}" },
    inputSchema: {
      toString: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label: "…though the legacy body assembles it directly, with no `in` check",
    reaches: true,
    method: "POST",
    headers: { "X-Auth": "{{toString}}" },
    inputSchema: {
      toString: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label: "…and an ordinary field name carries it either way",
    reaches: true,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    headers: { "X-Auth": "{{tok}}" },
    inputSchema: {
      tok: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label:
      "a lone AI row whose `required` is merely truthy still always overwrites",
    reaches: false,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: "{{ov}}" },
      ],
    },
    inputSchema: { ov: { type: "string", required: "yes" } },
  },
  {
    label:
      "a kv row whose value is not a string is coerced to empty, and overwrites",
    reaches: false,
    method: "POST",
    body: {
      mode: "kv",
      rows: [
        { key: "auth", value: "{{secret}}" },
        { key: "auth", value: 42 },
      ],
    },
  },

  {
    label:
      "a URL placeholder naming a declared field still runs, and is judged",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/{{order_id}}`,
    inputSchema: { order_id: { type: "string", required: true } },
  },

  {
    label: "an undeclared URL placeholder that IS a prototype name still runs",
    reaches: false,
    urlTemplate: `https://${PUBLIC}/v1/{{toString}}`,
  },

  {
    label: "a query kind shadowed by the ack argument the runtime declares",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "{{__wait_message}}" },
    ackMessage: "one moment",
  },
  {
    label: "…and not shadowed by it when the tool has no ack",
    reaches: true,
    kind: "query",
    paramName: "token",
    query: { token: "{{__wait_message}}" },
  },

  {
    label:
      "the ack argument in the URL is declared by the runtime, so the tool runs",
    reaches: false,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?token={{__wait_message}}`,
    ackMessage: "one moment",
  },

  {
    label:
      "an ack tool's fixed __wait_message loses to the model's own argument",
    reaches: false,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    headers: { "X-Auth": "{{__wait_message}}" },
    inputSchema: {
      __wait_message: { type: "string", source: "fixed", value: "{{secret}}" },
    },
    ackMessage: "hold on",
  },
  {
    label:
      "…though the legacy body still assembles that fixed value into the query",
    reaches: true,
    headers: { "X-Auth": "{{__wait_message}}" },
    inputSchema: {
      __wait_message: { type: "string", source: "fixed", value: "{{secret}}" },
    },
    ackMessage: "hold on",
  },
  {
    label:
      "…and with no ack, that same fixed field is the only source there is",
    reaches: true,
    method: "POST",
    body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
    headers: { "X-Auth": "{{__wait_message}}" },
    inputSchema: {
      __wait_message: { type: "string", source: "fixed", value: "{{secret}}" },
    },
  },
  {
    label:
      "a required singleton-enum field resolves its query key on every call",
    reaches: false,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{authParam}}=fixed`,
    query: { token: "{{secret}}" },
    inputSchema: {
      authParam: { type: "enum", required: true, enumValues: ["token"] },
    },
  },
  {
    label:
      "a fixed value that is itself a prototype name is never empty either",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "{{f}}" },
    inputSchema: {
      f: { type: "string", source: "fixed", value: "{{toString}}" },
    },
  },

  {
    label:
      "enumValues on a plain string field binds nothing, so the key is unknown",
    reaches: true,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{authParam}}=fixed`,
    query: { token: "{{secret}}" },
    inputSchema: {
      authParam: { type: "string", required: true, enumValues: ["token"] },
    },
  },
  {
    label:
      "a required integer in a query value can never be empty, so it shadows",
    reaches: false,
    kind: "query",
    paramName: "token",
    query: { token: "{{count}}" },
    inputSchema: { count: { type: "integer", required: true } },
  },
  {
    label:
      "a fixed field named __proto__ is swallowed by the runtime's own map",
    reaches: false,
    method: "POST",
    inputSchema: JSON.parse(
      '{"__proto__":{"type":"string","source":"fixed","value":"{{secret}}"}}',
    ),
  },

  {
    label:
      "a RELATIVE tool is exempt from its own allowlist at the credential host",
    reaches: false,
    urlTemplate: "/v1/thing",
    credentialBaseUrl: "https://1.1.1.1/api",
    allowedHosts: [PUBLIC],
  },

  {
    label:
      "an ack replaces a declared __wait_message, so its enum binds no key",
    reaches: true,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{__wait_message}}=fixed`,
    query: { token: "{{secret}}" },
    inputSchema: {
      __wait_message: {
        type: "enum",
        required: true,
        enumValues: ["token"],
      },
    },
    ackMessage: "one moment",
  },

  {
    label: "…and an ack replaces a FIXED __wait_message the same way",
    reaches: true,
    kind: "query",
    paramName: "token",
    urlTemplate: `https://${PUBLIC}/v1/thing?{{__wait_message}}=fixed`,
    query: { token: "{{secret}}" },
    inputSchema: {
      __wait_message: { type: "string", source: "fixed", value: "token" },
    },
    ackMessage: "one moment",
  },

  // ── spelling ──
  {
    label:
      "a stored single-brace {secret} is normalized at build time and does reach",
    reaches: true,
    headers: { "X-Auth": "{secret}" },
  },
  {
    label: "the spacing the runtime accepts",
    reaches: true,
    headers: { "X-Auth": "{{ secret }}" },
  },

  // ── the control every row above needs ──
  {
    label: "a generic credential and no wiring at all",
    reaches: false,
    headers: { "X-Other": "constant" },
    query: { page: "1" },
    inputSchema: { note: { type: "string" } },
  },
];

describe("the scanner answers what the runtime does", () => {
  for (const w of CASES) {
    test(`${w.reaches ? "reaches" : "never reaches"}: ${w.label}`, async () => {
      expect(await secretLeft(w)).toBe(w.reaches);
      expect(scannerSaysReaches(w)).toBe(w.reaches);
    });
  }

  test("a template that builds no request gets no warning", async () => {
    // NOTE: not a row of the table, because there is nothing to execute: `buildHttpTool` refuses the
    // pairing outright. A warning that the request goes out unauthenticated would diagnose a failure
    // that cannot happen and point away from the one that does.
    expect(() =>
      buildHttpTool(
        asDef({
          label: "",
          reaches: false,
          urlTemplate: "/v1/thing",
        }),
        { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
      ),
    ).toThrow("relative urlTemplate requires a credential with a base URL");

    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "/v1/thing",
          headers: {},
          inputSchema: {},
        },
      ),
    ).toBeNull();

    // The same reasoning, for the other template the executor refuses. The definition schema
    // accepts `not-a-url`; the throw comes at CALL time, where the origin is pinned — which is still
    // before any request, and is why this pairing gets no warning either.
    const broken = buildHttpTool(
      {
        name: "t",
        method: "GET",
        urlTemplate: "not-a-url",
        allowedHosts: ["x"],
        headers: {},
        inputSchema: {},
        credentialRef: "vault:1",
        credentialKind: "generic",
      },
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(broken.invoke({})).rejects.toThrow("invalid urlTemplate");
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "not-a-url", headers: {}, inputSchema: {} },
      ),
    ).toBeNull();

    // And the third shape the executor refuses: a URL placeholder naming no field, no fixed
    // value and no context variable. It throws on every call, for every model input.
    const orphan = buildHttpTool(
      asDef({
        label: "",
        reaches: false,
        urlTemplate: `https://${PUBLIC}/v1/{{order_id}}`,
      }),
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(orphan.invoke({})).rejects.toThrow(
      "no value available for URL placeholder",
    );
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/v1/{{order_id}}`,
          headers: {},
          inputSchema: {},
        },
      ),
    ).toBeNull();

    // And the fourth: a URL that names a FIXED field whose own value depends on something
    // unavailable. The field exists, so it looks resolvable, and the runtime still throws — it
    // records the dependency and refuses to fetch an incomplete segment.
    const orphanDep = buildHttpTool(
      asDef({
        label: "",
        reaches: false,
        urlTemplate: `https://${PUBLIC}/v1/{{path}}`,
        inputSchema: {
          path: { type: "string", source: "fixed", value: "{{missing}}" },
        },
      }),
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(orphanDep.invoke({})).rejects.toThrow(
      "no value available for URL placeholder",
    );
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/v1/{{path}}`,
          headers: {},
          inputSchema: {
            path: { type: "string", source: "fixed", value: "{{missing}}" },
          },
        },
      ),
    ).toBeNull();

    // And the fifth: a placeholder inside the ORIGIN. The runtime pins the origin from the
    // neutralized template and throws when the real one differs, so this template never fetches
    // however the field resolves.
    const moving = buildHttpTool(
      {
        name: "t",
        method: "GET",
        urlTemplate: "https://{{region}}.example.com/x",
        allowedHosts: ["us.example.com"],
        headers: {},
        inputSchema: { region: { type: "string", required: true } },
        credentialRef: "vault:1",
        credentialKind: "generic",
      },
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(moving.invoke({ region: "us" })).rejects.toThrow(
      "interpolation altered the origin",
    );
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "https://{{region}}.example.com/x",
          headers: {},
          inputSchema: { region: { type: "string", required: true } },
        },
      ),
    ).toBeNull();

    // And the ack argument is the runtime's ONLY when the tool has an ack. Without one it is
    // a name nothing declares, and the call throws like any other orphan.
    const noAck = buildHttpTool(
      asDef({
        label: "",
        reaches: false,
        urlTemplate: `https://${PUBLIC}/v1/thing?token={{__wait_message}}`,
      }),
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(noAck.invoke({})).rejects.toThrow(
      "no value available for URL placeholder",
    );
    expect(
      unusedCredentialWarning(
        { kind: "query", paramName: "token", baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/v1/thing?token={{__wait_message}}`,
          headers: {},
          inputSchema: {},
        },
      ),
    ).toBeNull();

    // And the sixth: a host the tool's own allowlist does not name. The check runs before the
    // fetch and throws, so no request leaves however the credential is wired.
    const blocked = buildHttpTool(
      asDef({
        label: "",
        reaches: false,
        urlTemplate: "https://other.example/x",
      }),
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(blocked.invoke({})).rejects.toThrow("not in allowlist");
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "https://other.example/x",
          headers: {},
          inputSchema: {},
        },
        { allowedHosts: [PUBLIC] },
      ),
    ).toBeNull();
    // NOTE: and an EMPTY allowlist blocks nothing, so that tool is judged.
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "https://other.example/x",
          headers: {},
          inputSchema: {},
        },
        { allowedHosts: [] },
      ),
    ).not.toBeNull();

    // And the seventh: a protocol the SSRF guard refuses. `ftp://` parses, the schema stores
    // it, and the guard runs on the final URL immediately before the fetch.
    const wrongScheme = buildHttpTool(
      {
        name: "t",
        method: "GET",
        urlTemplate: "ftp://example.com/x",
        allowedHosts: ["example.com"],
        headers: {},
        inputSchema: {},
        credentialRef: "vault:1",
        credentialKind: "generic",
      },
      { resolveCredential: async () => SECRET, fetchImpl: stubFetch({}) },
    );
    await expect(wrongScheme.invoke({})).rejects.toThrow("protocol ftp:");
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "ftp://example.com/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["example.com"] },
      ),
    ).toBeNull();

    // NOTE: and the eighth: a literal address the SSRF guard blocks. Decidable here because the
    // deployment's own `allowPrivateTargets` is the same value the guard reads — where it is ON,
    // every one of these checks is lifted and this boundary claims nothing.
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "https://127.0.0.1/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["127.0.0.1"] },
      ),
    ).toBeNull();

    // NOTE: and where the deployment ALLOWS private targets, the guard lifts both of those
    // refusals — so this boundary claims nothing about either, and judges the tool normally.
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "https://127.0.0.1/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["127.0.0.1"], privateAllowed: true },
      ),
    ).not.toBeNull();
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "http://example.com/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["example.com"], privateAllowed: true },
      ),
    ).not.toBeNull();

    // And a declared internal target lifts both refusals too, for that host and
    // port and only when the tool's allowedHosts names it, as the guard does. The wrong port is a
    // refusal of its own, so it claims nothing, and it is shown on an https name the older checks
    // would pass: on http or a blocked literal they would refuse it anyway.
    const internalTargets = [
      { host: "127.0.0.1", port: 8080 },
      { host: "sidecar", port: 8080 },
    ];
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "https://sidecar:9090/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["sidecar"], internalTargets },
      ),
    ).toBeNull();
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "https://sidecar:8080/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["sidecar"], internalTargets },
      ),
    ).not.toBeNull();
    // And a declared target on a scheme the guard refuses is still unrunnable.
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        { urlTemplate: "ftp://sidecar:8080/x", headers: {}, inputSchema: {} },
        { allowedHosts: ["sidecar"], internalTargets },
      ),
    ).toBeNull();
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "http://127.0.0.1:8080/x",
          headers: {},
          inputSchema: {},
        },
        { allowedHosts: ["127.0.0.1"], internalTargets },
      ),
    ).not.toBeNull();
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "http://127.0.0.1:9090/x",
          headers: {},
          inputSchema: {},
        },
        { allowedHosts: ["127.0.0.1"], internalTargets },
      ),
    ).toBeNull();
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: "http://127.0.0.1:8080/x",
          headers: {},
          inputSchema: {},
        },
        { internalTargets },
      ),
    ).toBeNull();

    // NOTE: the control — with a base, the same tool is judged normally.
    expect(
      unusedCredentialWarning(
        { kind: "generic", paramName: null, baseUrl: `https://${PUBLIC}` },
        "GET",
        { urlTemplate: "/v1/thing", headers: {}, inputSchema: {} },
      ),
    ).not.toBeNull();
  });

  test("a fragment does not reach the upstream, which is why the table cuts it", async () => {
    // The PREMISE behind the row above, checked on a real socket, because the stub fetch
    // the table runs on cannot show it: `fetchImpl` is handed the whole URL string. A real socket is
    // what says whether the bytes leave, and `req.url` on the server side is the request TARGET the
    // client put on the wire.
    //
    // node:http on both ends, not `fetch`/`Bun.serve`: this suite preloads happy-dom, and under it
    // that pair answers `Parse Error: Duplicate Content-Length`. The client still builds its own
    // request line from a real URL, which is the thing under measurement.
    let seen = "";
    const srv = createServer((req, res) => {
      seen = req.url ?? "";
      res.end("ok");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const req = request(
        `http://127.0.0.1:${port}/x?a=1#token=${SECRET}`,
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.end();
    });
    await new Promise<void>((r) => srv.close(() => r()));
    expect(seen).toBe("/x?a=1");
    expect(seen).not.toContain(SECRET);
  });
});

describe("which kinds the warning is about", () => {
  const bare: ToolShapePatch = { urlTemplate: `https://${PUBLIC}/v1/thing` };
  const warn = (kind: string | null) =>
    unusedCredentialWarning(
      { kind, paramName: "X-Probe", baseUrl: null },
      "GET",
      bare,
    );

  test("only the kinds that put nothing on the request by themselves", () => {
    const warned = SECRET_TYPE_IDS.filter((id) => warn(id) !== null);
    // NOTE: `generic` is the whole point — the escape hatch whose contract IS that the operator
    // writes {{secret}} by hand. `mcp_env` and `langfuse` also inject nothing and are deliberately
    // NOT warned about: their catalog entry says the value must never travel outbound, so "write
    // {{secret}} where the API expects it" would be advice to mail an stdio token to a third party.
    // That they can be attached to an HTTP tool at all is a separate defect, and a refusal rather
    // than a warning.
    // `multi_field` is the same contract one field at a time: nothing goes out unless a template
    // names a field, `{{secret.<field>}}`.
    expect(warned).toEqual(["generic", "multi_field"]);
  });

  test("a header name nothing can set gets a sentence of its own", () => {
    // Neither of the other two fits. The credential DOES inject, and nothing shadows it — the
    // assignment reaches an inherited setter and creates no header. Telling this operator to remove
    // a conflicting header names one that does not exist.
    const w =
      unusedCredentialWarning(
        { kind: "header", paramName: "__proto__", baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          headers: {},
          inputSchema: {},
        },
      ) ?? "";
    expect(w).toContain("cannot be set on a request");
    expect(w).not.toContain("keeps the value you wrote");
    expect(w).not.toContain("attach a credential whose type injects it");
  });

  test("a shadowed injection gets its OWN sentence, not the generic advice", () => {
    // The operator already did what the other sentence advises — picked an injecting type and
    // attached it. What stops the credential is the value the request carries at the target, and a
    // warning that names the credential instead of the header sends them to fix the wrong thing.
    const w =
      unusedCredentialWarning(
        { kind: "bearer_token", paramName: null, baseUrl: null },
        "GET",
        {
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          headers: { Authorization: "constant" },
          inputSchema: {},
        },
      ) ?? "";
    expect(w).toContain("Authorization");
    expect(w).toContain("keeps the value you wrote");
    // NOTE: and it must NOT recommend attaching an injecting type, which is the other sentence.
    expect(w).not.toContain("attach a credential whose type injects it");
  });

  test("the Content-Type a body method always carries is named as the runtime's, not the tool's", () => {
    const w =
      unusedCredentialWarning(
        { kind: "header", paramName: "Content-Type", baseUrl: null },
        "POST",
        {
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          headers: {},
          body: { mode: "kv", rows: [{ key: "a", value: "1" }] },
          inputSchema: {},
        },
      ) ?? "";
    expect(w).toContain("a request with a body always carries that header");
    expect(w).not.toContain("this tool sets");
  });

  test("a kind this build does not know is the legacy generic, and is warned about", () => {
    expect(warn(null)).not.toBeNull();
    expect(warn("kind_from_a_future_build")).not.toBeNull();
  });

  test("the sentence names a way out, and the ways out come from the catalog", () => {
    const w = warn("generic") ?? "";
    for (const id of ["bearer_token", "header", "basic_auth", "query"]) {
      expect(w).toContain(id);
    }
    // NOTE: a service kind is not an alternative for an arbitrary HTTP tool — it is a different API,
    // with a header name fixed to that vendor.
    expect(w).not.toContain("anthropic");
  });
});
// ── the write surface ──

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;

let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;

if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}

afterAll(async () => {
  await su?.$disconnect();
  await app?.$disconnect();
});

const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

describe.skipIf(!dbUp)("tool_create / tool_update say so", () => {
  let tenantId = 0n;
  let genericRef = "";
  let bearerRef = "";
  let headerRef = "";
  let basedRef = "";
  let queryRef = "";
  let n = 0;

  const principal = (): VerifiedToken =>
    ({
      userId: null,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    }) as unknown as VerifiedToken;

  const warningsOf = (r: Awaited<ReturnType<typeof toolCreate>>): string[] =>
    r.ok ? ((r.data as { warnings?: string[] }).warnings ?? []) : [];
  const wiringWarning = (r: Awaited<ReturnType<typeof toolCreate>>): string[] =>
    warningsOf(r).filter((w) => w.includes("never sent"));

  beforeAll(async () => {
    if (!su) return;
    const t = await su.tenant.create({
      data: { name: "ToolWiring", slug: `toolwiring-${process.pid}` },
    });
    tenantId = t.id;
    const ctx = { tenantId, userId: null, role: "TENANT_ADMIN" as const };
    genericRef = (
      await createVaultEntry(
        ctx,
        { name: "wiring-generic", value: "abc123TOKEN", kind: "generic" },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    bearerRef = (
      await createVaultEntry(
        ctx,
        { name: "wiring-bearer", value: "abc123TOKEN", kind: "bearer_token" },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    headerRef = (
      await createVaultEntry(
        ctx,
        {
          name: "wiring-header",
          value: "abc123TOKEN",
          kind: "header",
          paramName: "X-Api-Key",
        },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    basedRef = (
      await createVaultEntry(
        ctx,
        {
          name: "wiring-based",
          value: "abc123TOKEN",
          kind: "generic",
          baseUrl: `https://${PUBLIC}/{{secret}}`,
        },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    queryRef = (
      await createVaultEntry(
        ctx,
        {
          name: "wiring-query",
          value: "abc123TOKEN",
          kind: "query",
          paramName: "token",
        },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
  });

  afterAll(async () => {
    if (su && tenantId) {
      await su.$executeRawUnsafe(
        `DELETE FROM tool_definitions WHERE tenant_id = ${tenantId}`,
      );
      await su.$executeRawUnsafe(
        `DELETE FROM vault_entries WHERE tenant_id = ${tenantId}`,
      );
      await su.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    }
  });

  const create = (over: Record<string, unknown> = {}) => {
    n += 1;
    return toolCreate(
      principal(),
      {
        name: `wiring_${n}`,
        url_template: `https://${PUBLIC}/v1/thing`,
        allowed_hosts: [PUBLIC],
        ...over,
      } as Parameters<typeof toolCreate>[1],
      { base: appDb },
    );
  };

  test("a generic credential nothing sends is reported, in the preview AND in the apply", async () => {
    // NOTE: both halves, because the preview is what the caller reads before deciding. A warning the
    // apply adds and the dry run withholds is the preview promising a clean write.
    for (const dry_run of [undefined, false]) {
      const r = await create({ credential_ref: genericRef, dry_run });
      expect(r.ok).toBe(true);
      expect(wiringWarning(r)).toHaveLength(1);
      expect(wiringWarning(r)[0]).toContain("unauthenticated");
    }
  });

  test("the same tool with {{secret}} in a header is not warned about", async () => {
    const r = await create({
      credential_ref: genericRef,
      headers: { "X-Auth": "{{secret}}" },
    });
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("a single-brace {secret} is judged AFTER normalization, not before", async () => {
    // The write stores `{{secret}}` here — `normalizeToolShapes` rewrites the single brace
    // because "secret" is a name it knows. Scanning the raw argument would warn about a tool that
    // is wired the instant it is stored, and the operator would have nothing to fix.
    const r = await create({
      credential_ref: genericRef,
      headers: { "X-Auth": "{secret}" },
    });
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("a typed credential is auto-injected, so silence is right", async () => {
    const r = await create({ credential_ref: bearerRef });
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("where a header credential lands is read off the ENTRY, not guessed", async () => {
    // `header` is the one kind whose injection target is operator-supplied, so the answer to
    // "does this credential reach the request" is in the vault row and nowhere else. Without the
    // stored param name the writer cannot resolve an injection at all, and every tool holding one of
    // these credentials would be reported as unwired.
    const clean = await create({ credential_ref: headerRef });
    expect(clean.ok).toBe(true);
    expect(wiringWarning(clean)).toHaveLength(0);

    // And the other side of the same read — the operator wrote that header themselves, so the
    // runtime leaves their value alone and the credential never leaves. Different casing, because
    // the runtime compares case-insensitively and a warning that missed this would be a warning
    // about a header the operator can see.
    const shadowed = await create({
      credential_ref: headerRef,
      headers: { "x-api-key": "constant" },
    });
    expect(shadowed.ok).toBe(true);
    expect(wiringWarning(shadowed)).toHaveLength(1);
  });

  test("the credential's own base URL is part of the request, and is read off the entry", async () => {
    // A RELATIVE template gets that base prepended before anything is interpolated, so a
    // {{secret}} stored in the base is sent — and the tool row alone cannot say so. Without the base
    // in the facts the writer would report a working tool as unwired.
    const relative = await create({
      credential_ref: basedRef,
      url_template: "/v1/thing",
    });
    expect(relative.ok).toBe(true);
    expect(wiringWarning(relative)).toHaveLength(0);

    // The control — an ABSOLUTE template ignores the base entirely, so the same credential is
    // dead on this tool.
    const absolute = await create({ credential_ref: basedRef });
    expect(absolute.ok).toBe(true);
    expect(wiringWarning(absolute)).toHaveLength(1);
  });

  test("the apply's warning describes the row it WROTE, not the row it read", async () => {
    // The preview reads outside the write's transaction. A second administrator landing in
    // that window changes what the write lands on, and the response would otherwise report a diff of
    // the row that was written next to a warning about the row that was read.
    //
    // The window is opened deliberately: a Prisma extension fires ONCE, after `getToolDefinition`s
    // read returns and before `updateToolDefinition` runs, and unwires the tool from another
    // connection. The label-only update then has to come back warning.
    const created = await create({
      credential_ref: genericRef,
      headers: { "X-Auth": "{{secret}}" },
      dry_run: false,
    });
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    expect(wiringWarning(created)).toHaveLength(0);

    let fired = false;
    const racing = appDb.$extends({
      query: {
        toolDefinition: {
          async findUnique({ args, query }) {
            const result = await query(args);
            if (!fired) {
              fired = true;
              await toolUpdate(
                principal(),
                {
                  tool_id: id as string,
                  headers: { "X-Other": "constant" },
                  dry_run: false,
                },
                { base: appDb },
              );
            }
            return result;
          },
        },
      },
    }) as unknown as PrismaClient;

    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, label: "Renamed", dry_run: false },
      { base: racing },
    );
    expect(fired).toBe(true);
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(1);
  });

  test("the create's warning describes the credential as it was WRITTEN against", async () => {
    // The same window as the update above, on the other write. The preview resolves the
    // credential's facts before `createToolDefinition` runs, and a second administrator can rename
    // the param that decides whether this tool's own header shadows the injection. Opened
    // deliberately: the extension fires on the create itself, after the vault has been read.
    let fired = false;
    n += 1;
    const racing = appDb.$extends({
      query: {
        toolDefinition: {
          async create({ args, query }) {
            if (!fired) {
              fired = true;
              await updateVaultEntry(
                { tenantId, userId: null, role: "TENANT_ADMIN" },
                readVaultRefId(headerRef) as bigint,
                { paramName: "X-Other" },
                appDb,
              );
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    // Shadowed while the param name is `X-Api-Key`; not shadowed once it is `X-Other`.
    const r = await toolCreate(
      principal(),
      {
        name: `wiring_race_${n}`,
        url_template: `https://${PUBLIC}/v1/thing`,
        allowed_hosts: [PUBLIC],
        credential_ref: headerRef,
        headers: { "x-api-key": "constant" },
        dry_run: false,
      } as Parameters<typeof toolCreate>[1],
      { base: racing },
    );
    expect(fired).toBe(true);
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);

    // NOTE: put back, because the header credential is shared with the tests above.
    await updateVaultEntry(
      { tenantId, userId: null, role: "TENANT_ADMIN" },
      readVaultRefId(headerRef) as bigint,
      { paramName: "X-Api-Key" },
      appDb,
    );
  });

  test("a credential ref that names no row gets no wiring advice", async () => {
    // The entry was deleted after the tool was wired to it. Reading the miss as a legacy
    // `generic` would hand the operator remediation for the wrong problem: the credential is not
    // unwired, it is gone, and config-health is what reports that.
    const gone = (
      await createVaultEntry(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        { name: "wiring-gone", value: "abc123TOKEN", kind: "generic" },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    const created = await create({ credential_ref: gone, dry_run: false });
    expect(created.ok).toBe(true);
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    expect(wiringWarning(created)).toHaveLength(1);

    await suDb.$executeRawUnsafe(
      `DELETE FROM vault_entries WHERE id = ${readVaultRefId(gone)}`,
    );
    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, label: "Renamed" },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("a post-commit read that fails does not undo the write", async () => {
    // The warning is recomputed AFTER `createToolDefinition` commits, and that read is a
    // scoped vault transaction like any other — a pool timeout or a transient error there would
    // otherwise answer `ok: false` for a tool that exists, and the caller's retry would meet a name
    // conflict. docs/mcp.md states the rule for config-health, and it is the same rule.
    let created = false;
    const failing = appDb.$extends({
      query: {
        toolDefinition: {
          async create({ args, query }) {
            const r = await query(args);
            created = true;
            return r;
          },
        },
        vaultEntry: {
          async findFirst({ args, query }) {
            if (created) throw new Error("pool timeout");
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    n += 1;
    const name = `wiring_postcommit_${n}`;
    const r = await toolCreate(
      principal(),
      {
        name,
        url_template: `https://${PUBLIC}/v1/thing`,
        allowed_hosts: [PUBLIC],
        credential_ref: genericRef,
        dry_run: false,
      } as Parameters<typeof toolCreate>[1],
      { base: failing },
    );
    expect(created).toBe(true);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.data as { applied?: boolean }).applied).toBe(true);
    // NOTE: and the row is really there — which is the whole point of not raising.
    expect(await suDb.toolDefinition.count({ where: { tenantId, name } })).toBe(
      1,
    );
  });

  test("clearing the ack message is not the same as leaving it alone", async () => {
    // `ack_message: null` CLEARS it, and the applied row then declares no `__wait_message` at
    // all. Reading the cleared field as "unchanged" would restore an ack the write is removing, and
    // the preview would report a credential shadowed by an argument that will not exist.
    const created = await create({
      credential_ref: queryRef,
      query: { token: "{{__wait_message}}" },
      ack_enabled: true,
      ack_message: "one moment",
      dry_run: false,
    });
    expect(created.ok).toBe(true);
    expect(wiringWarning(created)).toHaveLength(1);
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";

    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, ack_message: null },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("a legacy base URL is not prepended, so the relative tool it fed is not judged", async () => {
    // The write cannot create this row, and an upgraded database has them. The gate makes the
    // resolve answer `null`, so a RELATIVE tool wired to one builds no request at all, and a warning
    // about an unauthenticated request would describe something that cannot happen. Reading the
    // STORED value would put the old host back and judge the tool against it.
    const legacy = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "wiring-legacy-base",
        secret: encryptJson("abc123TOKEN"),
        kind: "openai",
        baseUrl: `https://${PUBLIC}/api`,
      },
      select: { id: true },
    });
    // The tool sets its own `Authorization`, which is what makes an `openai` credential
    // reportable at all — it injects a bearer, and the operator's own header wins. Without that the
    // credential is wired whatever the base is, and the row proves nothing.
    //
    // Seeded straight through Prisma, because the write refuses this pair (a relative template whose
    // credential supplies no dialable base is a tool `buildHttpTool` will not build), and the rows an
    // upgraded database already holds are what this reader still has to answer about.
    const relative = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "wiring-legacy-relative",
        label: "Legacy",
        method: "GET",
        urlTemplate: "/v1/thing",
        allowedHosts: [PUBLIC],
        headers: { Authorization: "constant" },
        credentialRef: `vault:${legacy.id}`,
      },
      select: { id: true },
    });
    // A patch that names neither the template nor the credential, so the pairing rule above does not
    // apply and the wiring reader is what answers.
    const r = await toolUpdate(
      principal(),
      { tool_id: String(relative.id), label: "Legacy renamed" },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("no credential attached, no warning", async () => {
    // Most tools need none. A warning here would fire on nearly every write.
    const r = await create({});
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("attaching the credential to a stored tool judges the STORED templates", async () => {
    // The patch says nothing about the templates. Judging the patch alone would find no
    // {{secret}} in an empty object and warn about every tool, or find none to judge and warn about
    // nothing — which is the same bug read from either end.
    const created = await create({ dry_run: false });
    expect(created.ok).toBe(true);
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, credential_ref: genericRef },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(1);
  });

  test("rewriting a template away from {{secret}} judges the STORED credential", async () => {
    // The mirror of the case above, and the reason the effective row is patch-over-stored
    // rather than either one: here the patch carries the templates and the credential is the half
    // that only exists in the row.
    const created = await create({
      credential_ref: genericRef,
      headers: { "X-Auth": "{{secret}}" },
      dry_run: false,
    });
    expect(created.ok).toBe(true);
    expect(wiringWarning(created)).toHaveLength(0);
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, headers: { "X-Other": "constant" } },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(1);
  });

  test("a legacy single-brace {secret} in the stored row is not reported as unwired", async () => {
    // The write normalizes, so this row cannot be produced through the write — it is what a
    // build older than that normalization left behind. `buildHttpTool` normalizes at BUILD time, so
    // the secret IS sent; a warning here would tell the operator to fix a tool that works, on an
    // update that never touched the template.
    const created = await create({
      credential_ref: genericRef,
      dry_run: false,
    });
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    await suDb.$executeRawUnsafe(
      `UPDATE tool_definitions SET headers = '{"X-Auth":"{secret}"}'::jsonb WHERE id = ${id}`,
    );
    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, label: "Renamed" },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });

  test("a patch that touches neither still reads the row, and stays quiet on a wired tool", async () => {
    // The control for the two above. A rename must not start warning about a tool whose
    // wiring nobody touched.
    const created = await create({
      credential_ref: genericRef,
      headers: { "X-Auth": "{{secret}}" },
      dry_run: false,
    });
    const id = created.ok
      ? (created.data as { target: string }).target.split(":")[1]
      : "";
    const r = await toolUpdate(
      principal(),
      { tool_id: id as string, label: "Renamed" },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    expect(wiringWarning(r)).toHaveLength(0);
  });
});

describe("a lone {{secret.<field>}} kv row and an AI field of the same name", () => {
  test("the vault wins, as at runtime, so the multi-field credential is not reported unused", () => {
    expect(
      unusedCredentialWarning(
        { kind: "multi_field", paramName: null, baseUrl: null },
        "POST",
        {
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          headers: {},
          inputSchema: { "secret.api_token": { type: "string" } },
          body: {
            mode: "kv",
            rows: [{ key: "token", value: "{{secret.api_token}}" }],
          },
        },
      ),
    ).toBeNull();
  });
});

describe("what a tool renders, read the way the runtime reads it", () => {
  test("a value that cannot be stringified is skipped, not thrown", () => {
    const hostile = { toString: 5 };
    expect(() =>
      renderedVariableNames({
        headers: { "X-Bad": hostile, "X-Ok": "{{secret.api_token}}" },
      }),
    ).not.toThrow();
    expect([
      ...renderedVariableNames({
        headers: { "X-Bad": hostile, "X-Ok": "{{secret.api_token}}" },
      }),
    ]).toEqual(["secret.api_token"]);
  });

  test("a legacy array-shaped map is walked by its entries", () => {
    expect(
      renderedVariableNames({ headers: ["{{secret}}"] }).has("secret"),
    ).toBe(true);
    expect(
      renderedVariableNames({ query: ["{{secret.api_token}}"] }).has(
        "secret.api_token",
      ),
    ).toBe(true);
  });

  test("a body is read only for a method that sends one", () => {
    const body = { mode: "raw", raw: '{"t":"{{secret}}"}' };
    expect(renderedVariableNames({ method: "GET", body }).has("secret")).toBe(
      false,
    );
    expect(renderedVariableNames({ method: "post", body }).has("secret")).toBe(
      true,
    );
  });
});
