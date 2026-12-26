// Run an unsaved HTTP tool definition ONCE, from the editor, and hand the operator back both what
// the provider answered and what the model would have been given (docs/graph.md). It adds no
// capability: the request goes out through `buildHttpTool`, so every guard is the runtime's own.
// It registers nothing: no appointment closures (testing the tool that books must not book) and no
// ack (no customer is on the other end, and it would require `__wait_message`).

import { ToolInputParsingException } from "@langchain/core/tools";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import {
  buildHttpTool,
  CONVERSATION_REF_VAR,
  DEFAULT_HTTP_TOOL_TIMEOUT_MS,
  type HttpToolDef,
  scrubCredentialValues,
} from "@/graph/tools/http";
import {
  isExpectedResult,
  normalizeExpectedStatuses,
} from "@/graph/tools/http-status";
import { AppError } from "@/lib/errors";
import {
  type OutboundBody,
  OutboundTimeoutError,
  readCappedBody,
} from "@/lib/outbound";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { TokenRequestError } from "@/modules/vault/access-token";
import {
  renewInjectableCredential,
  resolveCredentialFields,
  resolveInjectableCredential,
} from "@/modules/vault/injectable";
import { secretTypeGrant } from "@/modules/vault/secret-types";
import {
  dialableBaseUrl,
  formatVaultRef,
  readVaultRefId,
  requireVaultRef,
} from "@/modules/vault/service";
import { storedTokenPrefix } from "@/modules/vault/token-config";
import { unsupportedBodyShape } from "./body-shape";
import {
  CONTEXT_VAR_NAMES,
  normalizeToolShapes,
  sentVariableNames,
} from "./normalize";
import {
  carriedProactiveFields,
  proactiveFieldOf,
  proactiveToken,
} from "./proactive-placeholder";
import { readResponseTemplateResult } from "./response-template";
import {
  assertMaxResponseChars,
  assertNoSecretFieldsUnattached,
  assertProactiveNames,
  assertSecretPlaceholdersFit,
  DEFAULT_HTTP_METHOD,
  readHttpMethod,
} from "./service";

// A DISPLAY bound on the RAW response the operator picks paths from (not the model's clipped view).
// Tighter than the runtime's MAX_OUTBOUND_BODY_CHARS on purpose: `modelText` comes from the runtime
// itself, so this number never changes what the screen says the model gets.
const MAX_RAW_CHARS = 100_000;

// The timeout is the RUNTIME'S (`DEFAULT_HTTP_TOOL_TIMEOUT_MS`): a more patient test would report a
// clean 200 for an endpoint that aborts on every real call.

export interface ToolTestInput {
  // The definition being edited, unsaved. Same field names the write body uses.
  definition: {
    name?: string;
    method?: string;
    urlTemplate: string;
    allowedHosts?: string[];
    headers?: Record<string, unknown>;
    inputSchema?: Record<string, unknown>;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    credentialRef?: string | null;
    expectedStatuses?: number[];
    outputSchema?: Record<string, unknown>;
    maxResponseChars?: number | null;
  };
  // Values for the AI-filled fields, as the model would have supplied them.
  args?: Record<string, unknown>;
  // Values for the conversation/contact placeholders, which no model supplies and no test has.
  // Filtered to the names the runtime actually interpolates, so this cannot become a second way to
  // introduce a variable the editor does not know about.
  // `proactive.<field>` names a data field of a proactive message the same way.
  context?: Record<string, string>;
}

export interface ToolTestNote {
  phase: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface ToolTestResult {
  status: number;
  durationMs: number;
  // The provider's response, whole (up to the wire cap). Never the REQUEST: those headers carry the
  // credential, and echoing them back is how a write-only secret stops being write-only.
  raw: string;
  rawChars: number;
  rawClipped: boolean;
  // What the model would receive, verbatim: the same string the tool returns mid-turn, template
  // rendered and clipped exactly as it would be. This is the answer the operator came for, and
  // deriving it a second time here would be a second reader of the same question.
  modelText: string;
  // True when the tool call was marked an integration failure rather than a result.
  failed: boolean;
  // What the runtime would have written on the `tool` stage: an unresolved template path, a body
  // that is not JSON, a response clipped with no template. On screen instead of in the Logs page,
  // because the operator is standing right here.
  notes: ToolTestNote[];
}

const CONTEXT_NAMES = new Set<string>(CONTEXT_VAR_NAMES);

export interface ToolTestDeps {
  // Test seams; production passes none. A provider that never answers and a credential store that
  // fails cannot otherwise be produced without waiting or breaking a database.
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  // The caller's deadline (an inbound lookup's delivery window): aborting it cancels the request,
  // not only the wait for it.
  signal?: AbortSignal;
  // The data `{{proactive.<field>}}` reads, for a run with a message behind it (a button's action). A
  // test has none, and takes the values from `context`.
  proactiveData?: Record<string, unknown>;
  resolveCredentialImpl?: (ref: string) => Promise<string | null>;
  renewCredentialImpl?: (
    ref: string,
    rejected: string,
  ) => Promise<string | null>;
  resolveCredentialFieldsImpl?: (
    ref: string,
  ) => Promise<Record<string, string> | null>;
}

export async function runToolTest(
  ctx: TenantContext,
  input: ToolTestInput,
  base: PrismaClient = basePrisma,
  deps: ToolTestDeps = {},
): Promise<ToolTestResult> {
  const tenantId = ctx.tenantId;
  if (tenantId === null) throw new AppError("tenant required", 400);
  const d = input.definition;
  // The SAME five methods the write schema accepts, or this endpoint would let a TENANT_ADMIN
  // make the server issue a `PURGE` or `CONNECT`, which saving the definition does not allow.
  const method = readHttpMethod(d.method ?? DEFAULT_HTTP_METHOD);
  if (method === null) {
    throw new AppError(
      `method must be one of GET, POST, PUT, PATCH, DELETE (got ${String(d.method)})`,
      400,
    );
  }
  // The WRITE path's other two gates, before anything goes out, so a shape the save refuses
  // is never previewed. The body first: `parseBody` ignores unknown keys, so an unsupported shape
  // would silently send a DIFFERENT payload.
  const badBody = unsupportedBodyShape(d.body);
  if (badBody) throw new AppError(badBody, 400);
  // Then the response template, judged by the reader the write schema refines with, so an
  // undeclared shape (a legacy JSON Schema written through MCP) still passes.
  const tpl = readResponseTemplateResult(d.outputSchema);
  if (tpl.declared && !tpl.ok) throw new AppError(tpl.problem, 400);
  assertMaxResponseChars(d.maxResponseChars);

  // A test run has no conversation for `{{conversation_ref}}`. Refused up front because the
  // runtime's own refusal would read as a problem with a definition that may be fine.
  const { shapes } = normalizeToolShapes({
    urlTemplate: d.urlTemplate,
    headers: d.headers,
    query: d.query,
    body: d.body,
    inputSchema: d.inputSchema,
  });
  const sent = sentVariableNames(
    { ...shapes, method },
    { input: input.args ?? {}, context: input.context ?? {} },
  );
  if (sent.has(CONVERSATION_REF_VAR)) {
    throw new AppError(
      "this tool sends {{conversation_ref}}, which only exists inside a conversation: a test run has none to hand. Try it from a test conversation instead.",
      400,
    );
  }

  // The save's rule for these names, or a token it refuses would go out as text.
  assertProactiveNames(shapes);
  // The same for `{{proactive.<field>}}`: with no message behind the run, the operator types the values.
  const proactiveData = deps.proactiveData ?? testProactiveData(input.context);
  if (!deps.proactiveData) assertProactiveFilled(sent, proactiveData);

  // A reference no reader parses is refused without echoing it: a stored column can hold arbitrary
  // text, and the request would otherwise go out with empty fields. A parsed one is checked by the
  // save's own rule, so the editor cannot send what the save refuses, and from then on the run uses
  // the canonical reference that rule returns, the one the save would store (`vault:007` is
  // `vault:7`); a stored tool's older spelling is made canonical by its caller (`runFetchBack`).
  const givenRef = d.credentialRef || null;
  if (givenRef && readVaultRefId(givenRef) === null) {
    throw new AppError(
      "credentialRef is not a vault reference (expected vault:<id>)",
      400,
    );
  }
  let credentialRef: string | null = null;
  if (givenRef) {
    // NOTE: a reference that no longer resolves (deleted while the editor was open) is the save's
    // 400; a store failure is ours, like the metadata read below.
    try {
      credentialRef = await runScopedOn(base, ctx, (db) =>
        requireVaultRef(db, givenRef, "credentialRef"),
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        `the credential could not be read: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }
  // The credential's metadata, read where the turn reads it, so a typed credential
  // auto-injects as in production. Wrapped because it runs before the try around `invoke`, and a
  // store failure must still carry its reason.
  let meta: Awaited<ReturnType<typeof readCredentialMeta>> = null;
  if (credentialRef) {
    try {
      meta = await readCredentialMeta(base, ctx, credentialRef);
    } catch (err) {
      throw new AppError(
        `the credential could not be read: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }

  // The save's rule for `{{secret}}` / `{{secret.<field>}}` against the credential's kind, asked
  // before anything goes out: a placeholder the save refuses renders empty, and a test run would
  // send that request to the real endpoint.
  const testShapes = {
    ...normalizeToolShapes({
      urlTemplate: d.urlTemplate,
      headers: d.headers,
      query: d.query,
      body: d.body,
      inputSchema: d.inputSchema,
    }).shapes,
    method,
  };
  if (credentialRef) {
    // The save's own check, on the stored entry: a multi-field value that cannot be read would send
    // the request with empty fields to the real endpoint. A store failure is ours, like the
    // metadata read above.
    const ref = credentialRef;
    try {
      await runScopedOn(base, ctx, (db) =>
        assertSecretPlaceholdersFit(db, testShapes, ref),
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        `the credential could not be read: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  } else {
    assertNoSecretFieldsUnattached(testShapes);
  }

  const def: HttpToolDef = {
    name: d.name || "tool_test",
    method,
    urlTemplate: d.urlTemplate,
    allowedHosts: d.allowedHosts ?? [],
    headers: (d.headers ?? {}) as Record<string, string>,
    inputSchema: d.inputSchema ?? {},
    query: d.query,
    body: d.body,
    expectedStatuses: d.expectedStatuses ?? [],
    credentialRef,
    credentialKind: meta?.kind ?? null,
    credentialParamName: meta?.paramName ?? null,
    credentialTokenPrefix: meta?.tokenPrefix ?? null,
    credentialBaseUrl: meta?.baseUrl ?? null,
    ackMessage: null,
    outputSchema: d.outputSchema,
    maxResponseChars: d.maxResponseChars ?? null,
  };

  const context: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.context ?? {})) {
    if (CONTEXT_NAMES.has(k) && typeof v === "string") context[k] = v;
  }

  const notes: ToolTestNote[] = [];
  // The values of a multi-field credential this run sent, or the tokens its credential obtained. The
  // raw body below is scrubbed of them like the model's view is: an upstream that echoes the request
  // back must not turn the editor's test into a way to read a write-only secret.
  let fieldValues: string[] = [];
  const obtainsToken = secretTypeGrant(meta?.kind) !== null;
  let seen: { status: number; body: Promise<OutboundBody> } | null = null;
  const doFetch = deps.fetchImpl ?? fetch;
  const tool = buildHttpTool(def, {
    // NOTE: a failure to READ the credential is ours, not the definition's, so it carries 500
    // through the `AppError` passthrough below.
    resolveCredential: async (ref) => {
      try {
        const value = await (deps.resolveCredentialImpl
          ? deps.resolveCredentialImpl(ref)
          : resolveInjectableCredential(base, tenantId, ref));
        if (value && obtainsToken) fieldValues.push(value);
        return value;
      } catch (err) {
        // The token endpoint said no, which is the operator's to fix and says so by itself.
        if (err instanceof TokenRequestError) throw err;
        throw new AppError(
          `the credential could not be read: ${err instanceof Error ? err.message : String(err)}`,
          500,
        );
      }
    },
    renewCredential: async (ref, rejected) => {
      const value = await (deps.renewCredentialImpl
        ? deps.renewCredentialImpl(ref, rejected)
        : renewInjectableCredential(base, tenantId, ref, rejected));
      if (value) fieldValues.push(value);
      return value;
    },
    resolveCredentialFields: async (ref) => {
      try {
        const fields = await (deps.resolveCredentialFieldsImpl
          ? deps.resolveCredentialFieldsImpl(ref)
          : resolveCredentialFields(base, tenantId, ref));
        if (fields) fieldValues = Object.values(fields);
        return fields;
      } catch (err) {
        throw new AppError(
          `the credential could not be read: ${err instanceof Error ? err.message : String(err)}`,
          500,
        );
      }
    },
    timeoutMs: deps.timeoutMs ?? DEFAULT_HTTP_TOOL_TIMEOUT_MS,
    context,
    proactiveData: async (fields) =>
      carriedProactiveFields(proactiveData, fields),
    onSideEffectError: (e) =>
      notes.push({
        phase: e.phase,
        message: e.err instanceof Error ? e.err.message : String(e.err),
        ...(e.detail ? { detail: e.detail } : {}),
      }),
    // NOTE: the raw body is taken here, before the model's view (rendered, clipped) exists. From a
    // CLONE, not awaited, so the runtime's read is not held and `res` stays untouched. No deadline
    // of its own: `fetchBounded` bounds the whole exchange and the clone errors under that abort.
    fetchImpl: (async (url: string, init: RequestInit) => {
      const res = await doFetch(url, init);
      // `.catch` rather than a bare promise: when the runtime's bound cuts the exchange this
      // rejects too, and an unobserved rejection would be a crash rather than a refusal. The value
      // is read only on the path where the call succeeded.
      seen = {
        status: res.status,
        body: readCappedBody(res.clone(), MAX_RAW_CHARS).catch(() => ({
          text: "",
          chars: 0,
        })),
      };
      return res;
    }) as unknown as typeof fetch,
  });

  const startedAt = Date.now();
  // `invoke` THROWS whatever stops a call (mid-turn LangGraph catches it; here nothing would),
  // so each throw is sorted to a status. AppError is kept as sent (the definition's own refusals are
  // 400, SsrfError included; the credential read is 500). A timeout is 504. Anything else (DNS, TLS,
  // a body the provider broke) is 502, not 400: the definition may be fine.
  // An HTTP tool, no model: there is no usage to record, so only the caller's deadline rides along
  // (biome-plugins/require-usage-sink.grit guards model calls).
  const callConfig = deps.signal ? { signal: deps.signal } : undefined;
  let out: unknown;
  try {
    out = await tool.invoke(input.args ?? {}, callConfig);
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof ToolInputParsingException) {
      // The declared schema refused the operator's own values, and its message names the field.
      throw new AppError(err.message, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    // A body cut mid-read by the runtime's bound surfaces as `EncodingError`, like a broken
    // stream, so only `OutboundTimeoutError` says the bound did it. Its message names the real
    // bound, so it travels as written.
    const timedOut =
      err instanceof OutboundTimeoutError ||
      (err instanceof Error && err.name === "AbortError");
    throw new AppError(
      err instanceof OutboundTimeoutError
        ? message
        : timedOut
          ? `the provider did not answer within ${DEFAULT_HTTP_TOOL_TIMEOUT_MS / 1000}s: ${message}`
          : message,
      timedOut ? 504 : 502,
    );
  }
  const durationMs = Date.now() - startedAt;
  const captured = seen as {
    status: number;
    body: Promise<OutboundBody>;
  } | null;

  const message = out as { content?: unknown; status?: unknown };
  const modelText = String(message?.content ?? out);
  if (!captured) {
    // Nothing went out and nothing threw: a refusal `buildHttpTool` chose to RETURN. It already put
    // the reason in what it returned, so hand that over rather than inventing a second sentence.
    throw new AppError(modelText, 400);
  }

  const rawBody = await captured.body;

  return {
    status: captured.status,
    durationMs,
    raw: scrubCredentialValues(
      rawBody.text,
      fieldValues,
      rawBody.chars > rawBody.text.length,
    ),
    rawChars: rawBody.chars,
    rawClipped: rawBody.chars > MAX_RAW_CHARS,
    modelText,
    // The tool marks an integration failure by returning a ToolMessage with status "error"; without
    // a tool_call in scope (which is this call) that degrades to the plain string, so the status is
    // read where it exists and the fallback is the rule the runtime used to decide it.
    failed:
      message?.status === "error" ||
      !isExpectedResult(
        captured.status,
        normalizeExpectedStatuses(def.expectedStatuses),
      ),
    notes,
  };
}

// What a test run types for the data of a proactive message, by field.
export function testProactiveData(
  context: Record<string, string> | undefined,
): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(context ?? {})) {
    const field = proactiveFieldOf(k);
    if (field !== null && typeof v === "string") data[field] = v;
  }
  return data;
}

export function assertProactiveFilled(
  names: Iterable<string>,
  data: Record<string, unknown>,
): void {
  const missing = [...names].flatMap((n) => {
    const field = proactiveFieldOf(n);
    return field !== null && !carriedProactiveFields(data, [field])
      ? [field]
      : [];
  });
  if (missing.length === 0) return;
  throw new AppError(
    `this tool uses the data of a proactive message, and a test run has none: fill in ${missing.map(proactiveToken).join(", ")}`,
    400,
    "errors.toolTestProactiveMissing",
    { fields: missing.join(", ") },
    "context",
  );
}

async function readCredentialMeta(
  base: PrismaClient,
  ctx: TenantContext,
  ref: string,
): Promise<{
  kind: string | null;
  paramName: string | null;
  baseUrl: string | null;
  tokenPrefix: string | null;
} | null> {
  const id = readVaultRefId(ref);
  if (id === null) return null;
  return runScopedOn(base, ctx, async (db) => {
    const entry = await db.vaultEntry.findUnique({
      where: { id },
      select: {
        id: true,
        kind: true,
        paramName: true,
        baseUrl: true,
        oauth: true,
      },
    });
    if (!entry || formatVaultRef(entry.id) !== ref) return null;
    return {
      kind: entry.kind,
      paramName: entry.paramName,
      baseUrl: dialableBaseUrl(entry.kind, entry.baseUrl),
      tokenPrefix: storedTokenPrefix(entry.oauth),
    };
  });
}
