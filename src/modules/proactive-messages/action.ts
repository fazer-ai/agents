import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { sensitiveFailureCause } from "@/graph/tools/sensitive";
import { AppError } from "@/lib/errors";
import { readRetryAfter, transientStatus } from "@/lib/http-retry";
import { isDraining } from "@/lib/shutdown";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText, makeStorable } from "@/lib/text";
import { runCodeToolTest } from "@/modules/code-tools/test-run";
import { walkPath } from "@/modules/tool-definitions/json-path";
import { readResponseTemplate } from "@/modules/tool-definitions/response-template";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { readableVaultRef, vaultEntryRevision } from "@/modules/vault/service";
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
  // The answer as the agent reads it when it calls the tool itself: for an HTTP tool, through its
  // response template. Only the customer's reply reads `response`; every record and
  // listing reads this. Absent on a failure.
  view?: string;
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
  // What the run read of the tool: its definition's `updatedAt` and, for an HTTP tool, a fingerprint of
  // its credential. A retry hands it back, and a tool or a credential changed since is not called again
  // (`TOOL_CHANGED`).
  revision?: string;
}

export const TOOL_CHANGED =
  "the tool or its credential changed during the retries";

export type ActionToolRunner = (p: {
  tenantId: bigint;
  tool: { kind: ActionToolKind; id: string };
  args: Record<string, unknown>;
  // The tapped message's own `data`, which `{{proactive.<field>}}` and `context.proactive` read in a tool
  // a button runs: not the latest message's, as in a tool the agent calls.
  data: Record<string, unknown>;
  timezone: string;
  base: PrismaClient;
  // The revision of an earlier call of the same tap: a tool changed since is not run.
  revision?: string;
  // Sent as `Idempotency-Key` on an HTTP tool's request, the same on every call of one tap, so the
  // business system can take the retries as one request.
  idempotencyKey?: string;
}) => Promise<ActionRun>;

export const IDEMPOTENCY_HEADER = "Idempotency-Key";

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

// The text a record keeps of an answer: a JSON object or list on one line, so indentation does not spend
// the length cut, a JSON string without its quotes, nothing for null, any other text as it is.
function viewText(text: string): string {
  const value = parsed(text);
  if (value === null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return typeof value === "string" ? value : text;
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
        proactiveData: p.data,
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
        view: viewText(run.outcome.value),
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
  // The canonical spelling the run's checks take, as the consult-back hands it.
  const credentialRef =
    tool.credentialRef === null
      ? null
      : (readableVaultRef(tool.credentialRef) ?? tool.credentialRef);
  const credential =
    credentialRef === null
      ? null
      : await runScopedOn(base, sysCtx(p.tenantId), (db) =>
          vaultEntryRevision(db, credentialRef),
        );
  const revision = `${tool.updatedAt.toISOString()} ${credential}`;
  if (p.revision !== undefined && p.revision !== revision)
    return changed(toolName, sensitive);
  // The provider's `Retry-After`, read off the exchange as it passes. The global `fetch`, looked up
  // per call, is what the run would use without this wrapper, which also sets the tap's key.
  let retryAfter: string | null = null;
  // A shutdown aborts a call still waiting for its answer: the drain lasts seconds, the call's timeout
  // tens of them, and the tap has to answer its failure and run its escape before the process exits.
  const stop = new AbortController();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, stop.signal])
      : stop.signal;
    // The tap's key wins over one the definition sets: a fixed value would make every tap the
    // same request to a system that deduplicates.
    const headers = new Headers(init?.headers);
    if (p.idempotencyKey) headers.set(IDEMPOTENCY_HEADER, p.idempotencyKey);
    const res = await fetch(url, { ...init, headers, signal });
    retryAfter = res.headers.get("retry-after");
    return res;
  }) as unknown as typeof fetch;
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
          credentialRef,
          expectedStatuses: tool.expectedStatuses,
          outputSchema: tool.outputSchema as Record<string, unknown>,
          maxResponseChars: tool.maxResponseChars,
        },
        args: p.args,
      },
      base,
      { fetchImpl, proactiveData: p.data },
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
        // For any method: a tool that changes data must be idempotent to have retry on, and it gets the
        // tap's `Idempotency-Key` to make that possible.
        transient: transientStatus(result.status),
        retryAfterMs: readRetryAfter(retryAfter, Date.now()),
        revision,
      };
    return {
      ok: true,
      toolName,
      response: parsed(result.raw),
      // The rendered template as it is: read as JSON again, a long id would lose its last digits. With
      // no template the agent reads the whole answer, taken before the model's limit cuts it, since a
      // cut JSON no longer goes on one line.
      view: readResponseTemplate(tool.outputSchema)
        ? result.modelText.replace(/^HTTP \d+\n/, "")
        : viewText(result.raw),
      detail: null,
      sensitive,
      transient: false,
      retryAfterMs: null,
      revision,
    };
  } catch (err) {
    // The run sorts what stopped the call to a status: 504 a timeout, 502 a connection or a body that
    // broke. Anything else it throws is the definition's or ours (400, 422, 500), the same next time.
    // A tool that changes data is called again too: its route has to take the same request, or the
    // same key, as one (docs/proactive-messages.md), and an option whose system cannot turns retry off.
    const run = { ...failed(toolName, err, sensitive), revision };
    return err instanceof AppError &&
      (err.statusCode === 502 || err.statusCode === 504)
      ? { ...run, transient: true }
      : run;
  } finally {
    watch.end();
  }
};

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
// how many calls there were, or no run when the first was refused. `call` never throws (the tap's own wrapper sees to it).
export async function runActionWithRetry(p: {
  // Null when the call was refused before it was made: the retries end with what there is.
  call: () => Promise<ActionRun | null>;
  retry: ActionRetry;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  // True once the process is shutting down: no pause starts, and one under way ends the retries.
  stopping?: () => boolean;
  // Waits for the call's turn among every tap's (./action-limit.ts), for each call after the first. False:
  // the process began to stop meanwhile.
  turn?: () => Promise<boolean>;
}): Promise<{ run: ActionRun | null; attempts: number }> {
  let deadline = p.now().getTime() + p.retry.windowSeconds * 1000;
  let pause = ACTION_RETRY_FIRST_PAUSE_MS;
  let last: ActionRun | null = null;
  for (let attempts = 1; ; attempts++) {
    const run = await p.call();
    if (run === null) return { run: last, attempts: attempts - 1 };
    last = run;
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
    // The wait for a turn is this process being busy, not the system's time to answer: it moves the
    // window, or a crowd of taps would take each other's retries.
    const asked = p.now().getTime();
    if (p.turn && !(await p.turn())) return { run, attempts };
    deadline += p.now().getTime() - asked;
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
        ? // A NUL is refused by Postgres, and the tap's outcome could not be written.
          makeStorable(v).trim()
        : typeof v === "number" && Number.isFinite(v)
          ? String(v)
          : typeof v === "boolean"
            ? String(v)
            : "";
    if (text !== "") return clipText(text, ACTION_REPLY_MAX);
  }
  return reply.success;
}
