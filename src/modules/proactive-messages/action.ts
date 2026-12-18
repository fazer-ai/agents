import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { sensitiveFailureCause } from "@/graph/tools/sensitive";
import { AppError } from "@/lib/errors";
import { isDraining } from "@/lib/shutdown";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { runCodeToolTest } from "@/modules/code-tools/test-run";
import { walkPath } from "@/modules/tool-definitions/json-path";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { readableVaultRef } from "@/modules/vault/service";
import {
  ACTION_REPLY_MAX,
  ACTION_RETRY_FIRST_PAUSE_MS,
  type ActionRetry,
  type ActionToolKind,
  type ProactiveActionBehavior,
} from "./definition";

// The tool a fixed action runs (docs/proactive-messages.md), through the console's own one-shot runs
// (`runToolTest` for an HTTP tool, `runCodeToolTest` for a code tool), so every runtime guard applies
// and none is copied here: the origin pin, the allowed hosts, the SSRF guard, the timeout, the
// response cap, the vault credential, the sandbox.

export interface ActionRun {
  ok: boolean;
  // The tool's name as the operator saw it, or the reference when it is gone.
  toolName: string;
  // What the tool answered: parsed JSON when it is JSON, the text otherwise. Null on a failure.
  response: unknown;
  // A short line about the run: the status a failure answered with and why. Null on a plain success.
  // For a sensitive tool, only what `sensitiveFailureCause` keeps (a status line, an error class).
  detail: string | null;
  // The tool's `sensitive` switch (docs/logs.md, "Sensitive tools win over the switch"): its answer
  // reaches the customer's reply and nothing else, never a stored row, a listing or an unmarked record.
  sensitive: boolean;
  // Whether a later call may answer otherwise: a timeout, a connection that broke, HTTP 408, 429 or a
  // 5xx, a code sandbox that was not available. For a tool that changes data (any method but GET,
  // HEAD and OPTIONS), only a request that never left. False (or absent) for every other failure, and
  // on a success.
  transient?: boolean;
  // How long the system asked to be left alone (`Retry-After`), in ms. Null or absent when it did not
  // say.
  retryAfterMs?: number | null;
  // The tool definition's revision the run read (its `updatedAt`). A retry hands it back, and a tool
  // changed since is not called again (`TOOL_CHANGED`).
  revision?: string;
}

export const TOOL_CHANGED = "the tool changed during the retries";

export type ActionToolRunner = (p: {
  tenantId: bigint;
  tool: { kind: ActionToolKind; id: string };
  args: Record<string, unknown>;
  timezone: string;
  base: PrismaClient;
  // The revision of an earlier call of the same tap: a definition changed since is not run.
  revision?: string;
}) => Promise<ActionRun>;

const DETAIL_MAX = 500;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errText(err: unknown): string {
  return clipText(err instanceof Error ? err.message : String(err), DETAIL_MAX);
}

// Never throws: a step that fails before the tool runs (its definition could not be read) is a failed
// run, so the tap that claimed the option ends with the failure text instead of staying `running`.
export const runActionTool: ActionToolRunner = async (p) => {
  try {
    return await runActionToolUnguarded(p);
  } catch (err) {
    return {
      ok: false,
      toolName: `${p.tool.kind}:${p.tool.id}`,
      response: null,
      // NOTE: whether the tool is sensitive is unknown here, so the error is recorded as one would be.
      detail: sensitiveFailureCause(err),
      sensitive: false,
      transient: false,
      retryAfterMs: null,
    };
  }
};

const runActionToolUnguarded: ActionToolRunner = async (p) => {
  const base = p.base ?? basePrisma;
  const ref = `${p.tool.kind}:${p.tool.id}`;
  // biome-ignore lint/plugin/no-bigint-cast: the definition schema admits only digits.
  const id = BigInt(p.tool.id);
  if (p.tool.kind === "code") {
    const tool = await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.codeToolDefinition.findUnique({
        where: { id },
        select: {
          name: true,
          label: true,
          inputSchema: true,
          code: true,
          enabled: true,
          sensitive: true,
          updatedAt: true,
        },
      }),
    );
    if (!tool) return gone(ref);
    const toolName = tool.label || tool.name;
    const sensitive = tool.sensitive;
    if (!tool.enabled) return off(toolName, sensitive);
    const revision = tool.updatedAt.toISOString();
    if (p.revision !== undefined && p.revision !== revision)
      return changed(toolName, sensitive);
    try {
      const run = await runCodeToolTest({
        definition: {
          name: tool.name,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          code: tool.code,
        },
        args: p.args,
        timezone: p.timezone,
      });
      if (run.failed || run.outcome.kind !== "value")
        return {
          ok: false,
          toolName,
          response: null,
          detail: sensitive
            ? sensitiveFailureCause(run.text)
            : clipText(run.text, DETAIL_MAX),
          sensitive,
          // A code tool has no network: the same input fails the same way, except when the sandbox
          // itself could not run it.
          transient: run.outcome.kind === "unavailable",
          retryAfterMs: null,
          revision,
        };
      return {
        ok: true,
        toolName,
        response: parsed(run.outcome.value),
        detail: null,
        sensitive,
        transient: false,
        retryAfterMs: null,
        revision,
      };
    } catch (err) {
      return { ...failed(toolName, err, sensitive), revision };
    }
  }
  const tool = await runScopedOn(base, sysCtx(p.tenantId), (db) =>
    db.toolDefinition.findUnique({
      where: { id },
      select: {
        name: true,
        label: true,
        enabled: true,
        sensitive: true,
        method: true,
        urlTemplate: true,
        allowedHosts: true,
        headers: true,
        inputSchema: true,
        query: true,
        body: true,
        credentialRef: true,
        expectedStatuses: true,
        outputSchema: true,
        maxResponseChars: true,
        updatedAt: true,
      },
    }),
  );
  if (!tool) return gone(ref);
  const toolName = tool.label || tool.name;
  const sensitive = tool.sensitive;
  if (!tool.enabled) return off(toolName, sensitive);
  const revision = tool.updatedAt.toISOString();
  if (p.revision !== undefined && p.revision !== revision)
    return changed(toolName, sensitive);
  // The provider's `Retry-After`, read off the exchange as it passes, and whether the request was
  // refused before it was sent (a connection refused, a name that did not resolve). The global
  // `fetch`, looked up per call, is what the run would use without this wrapper.
  let retryAfter: string | null = null;
  let notSent = false;
  // A shutdown aborts a call still waiting for its answer: the drain lasts seconds, the call's timeout
  // tens of them, and the tap has to answer its failure and run its escape before the process exits.
  const stop = new AbortController();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    try {
      const signal = init?.signal
        ? AbortSignal.any([init.signal, stop.signal])
        : stop.signal;
      const res = await fetch(url, { ...init, signal });
      retryAfter = res.headers.get("retry-after");
      return res;
    } catch (err) {
      notSent = refusedBeforeSending(err);
      throw err;
    }
  }) as unknown as typeof fetch;
  const idempotent = SAFE_METHODS.has(tool.method.toUpperCase());
  const watch = abortOnDrain(stop);
  try {
    const result = await runToolTest(
      sysCtx(p.tenantId),
      {
        definition: {
          name: tool.name,
          method: tool.method,
          urlTemplate: tool.urlTemplate,
          allowedHosts: tool.allowedHosts,
          headers: tool.headers as Record<string, unknown>,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          query: tool.query as Record<string, unknown>,
          body: tool.body as Record<string, unknown>,
          // NOTE: the canonical spelling the run's checks take, as the consult-back hands it.
          credentialRef:
            tool.credentialRef === null
              ? null
              : (readableVaultRef(tool.credentialRef) ?? tool.credentialRef),
          expectedStatuses: tool.expectedStatuses,
          outputSchema: tool.outputSchema as Record<string, unknown>,
          maxResponseChars: tool.maxResponseChars,
        },
        args: p.args,
      },
      base,
      { fetchImpl },
    );
    const ok = !result.failed && result.status >= 200 && result.status < 300;
    if (!ok)
      return {
        ok: false,
        toolName,
        response: null,
        detail: sensitive
          ? result.status > 0
            ? `HTTP ${result.status}`
            : sensitiveFailureCause(result.modelText)
          : clipText(
              `HTTP ${result.status}: ${result.raw.trim() || result.modelText}`,
              DETAIL_MAX,
            ),
        sensitive,
        transient: transientStatus(result.status, idempotent),
        retryAfterMs: readRetryAfter(retryAfter, Date.now()),
        revision,
      };
    return {
      ok: true,
      toolName,
      response: parsed(result.raw),
      detail: null,
      sensitive,
      transient: false,
      retryAfterMs: null,
      revision,
    };
  } catch (err) {
    // The run sorts what stopped the call to a status: 504 a timeout, 502 a connection or a body that
    // broke. Anything else it throws is the definition's or ours (400, 422, 500), the same next time.
    // A tool that changes data may have been done by the provider before a timeout or a broken
    // connection, so only one refused before it was sent is called again.
    const run = { ...failed(toolName, err, sensitive), revision };
    return err instanceof AppError &&
      (err.statusCode === 502 || err.statusCode === 504) &&
      (idempotent || notSent)
      ? { ...run, transient: true }
      : run;
  } finally {
    watch.end();
  }
};

// The methods that change nothing (RFC 9110, 9.2.1). Any other may have been done before it failed:
// a POST called again can book twice, and a PUT or DELETE repeated after a pause can undo what the
// customer chose meanwhile on another option.
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// The statuses a later call may answer otherwise: a timeout the provider reports, too many calls, and
// the provider's own trouble. Never for a tool that changes data: any answer, a 503 from a gateway
// included, may come after the provider did it, so it is called again only when it was never sent.
export function transientStatus(status: number, idempotent = true): boolean {
  if (!idempotent) return false;
  return status === 408 || status === 429 || status >= 500;
}

const DRAIN_POLL_MS = 250;
function abortOnDrain(stop: AbortController): { end: () => void } {
  let watching = true;
  void (async () => {
    while (watching) {
      if (isDraining()) {
        stop.abort(new Error("shutdown: the call was cut by the drain"));
        return;
      }
      await new Promise((r) => setTimeout(r, DRAIN_POLL_MS));
    }
  })();
  return {
    end: () => {
      watching = false;
    },
  };
}

// A fetch error raised before the request left: the connection refused, or the host not found.
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
function refusedBeforeSending(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === "string" && NOT_SENT_CODES.has(code);
}

// `Retry-After` as a wait from `nowMs`: whole seconds, or an HTTP date. Null when absent or unreadable.
export function readRetryAfter(
  value: string | null,
  nowMs: number,
): number | null {
  const v = value?.trim() ?? "";
  if (v === "") return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

function off(toolName: string, sensitive: boolean): ActionRun {
  return {
    ok: false,
    toolName,
    response: null,
    detail: "the tool is off",
    sensitive,
    transient: false,
    retryAfterMs: null,
  };
}

function gone(ref: string): ActionRun {
  return {
    ok: false,
    toolName: ref,
    response: null,
    detail: "the tool no longer exists",
    sensitive: false,
    transient: false,
    retryAfterMs: null,
  };
}

function changed(toolName: string, sensitive: boolean): ActionRun {
  return {
    ok: false,
    toolName,
    response: null,
    detail: TOOL_CHANGED,
    sensitive,
    transient: false,
    retryAfterMs: null,
  };
}

function failed(toolName: string, err: unknown, sensitive: boolean): ActionRun {
  return {
    ok: false,
    toolName,
    response: null,
    detail: sensitive ? sensitiveFailureCause(err) : errText(err),
    sensitive,
    transient: false,
    retryAfterMs: null,
  };
}

// The tool's calls for one tap (docs/proactive-messages.md, "When the tool fails"): one, and while it
// fails in a way a later call may not, more within the option's retry, with the same arguments. The
// pause before each starts at `ACTION_RETRY_FIRST_PAUSE_MS` and doubles, stretched to a `Retry-After`;
// a call that would start past the window ends the retries instead. Answers the last call's run and
// how many calls there were. `call` never throws (the tap's own wrapper sees to it).
export async function runActionWithRetry(p: {
  call: () => Promise<ActionRun>;
  retry: ActionRetry;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  // True once the process is shutting down: no pause starts, and one under way ends the retries.
  stopping?: () => boolean;
}): Promise<{ run: ActionRun; attempts: number }> {
  const deadline = p.now().getTime() + p.retry.windowSeconds * 1000;
  let pause = ACTION_RETRY_FIRST_PAUSE_MS;
  for (let attempts = 1; ; attempts++) {
    const run = await p.call();
    if (
      run.ok ||
      !run.transient ||
      !p.retry.enabled ||
      attempts >= p.retry.attempts
    )
      return { run, attempts };
    const wait = Math.max(pause, run.retryAfterMs ?? 0);
    if (p.now().getTime() + wait > deadline || p.stopping?.())
      return { run, attempts };
    await p.sleep(wait);
    // A timer can fire late, and a shutdown can begin during the pause.
    if (p.now().getTime() > deadline || p.stopping?.())
      return { run, attempts };
    pause *= 2;
  }
}

// The text a fixed action answers the customer with: the failure text when the tool failed, the
// named field of its answer when it holds a value that reads as text, the success text otherwise.
export function actionReplyText(
  reply: ProactiveActionBehavior["reply"],
  run: Pick<ActionRun, "ok" | "response">,
): string {
  if (!run.ok) return reply.failure;
  if (reply.field) {
    const v = walkPath(run.response, reply.field);
    const text =
      typeof v === "string"
        ? v.trim()
        : typeof v === "number" && Number.isFinite(v)
          ? String(v)
          : typeof v === "boolean"
            ? String(v)
            : "";
    if (text !== "") return clipText(text, ACTION_REPLY_MAX);
  }
  return reply.success;
}
