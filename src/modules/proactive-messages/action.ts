import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { sensitiveFailureCause } from "@/graph/tools/sensitive";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { runCodeToolTest } from "@/modules/code-tools/test-run";
import { walkPath } from "@/modules/tool-definitions/json-path";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { readableVaultRef } from "@/modules/vault/service";
import {
  ACTION_REPLY_MAX,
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
}

export type ActionToolRunner = (p: {
  tenantId: bigint;
  tool: { kind: ActionToolKind; id: string };
  args: Record<string, unknown>;
  timezone: string;
  base: PrismaClient;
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
        },
      }),
    );
    if (!tool) return gone(ref);
    const toolName = tool.label || tool.name;
    const sensitive = tool.sensitive;
    if (!tool.enabled)
      return {
        ok: false,
        toolName,
        response: null,
        detail: "the tool is off",
        sensitive,
      };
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
        };
      return {
        ok: true,
        toolName,
        response: parsed(run.outcome.value),
        detail: null,
        sensitive,
      };
    } catch (err) {
      return failed(toolName, err, sensitive);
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
      },
    }),
  );
  if (!tool) return gone(ref);
  const toolName = tool.label || tool.name;
  const sensitive = tool.sensitive;
  if (!tool.enabled)
    return {
      ok: false,
      toolName,
      response: null,
      detail: "the tool is off",
      sensitive,
    };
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
      };
    return {
      ok: true,
      toolName,
      response: parsed(result.raw),
      detail: null,
      sensitive,
    };
  } catch (err) {
    return failed(toolName, err, sensitive);
  }
};

function gone(ref: string): ActionRun {
  return {
    ok: false,
    toolName: ref,
    response: null,
    detail: "the tool no longer exists",
    sensitive: false,
  };
}

function failed(toolName: string, err: unknown, sensitive: boolean): ActionRun {
  return {
    ok: false,
    toolName,
    response: null,
    detail: sensitive ? sensitiveFailureCause(err) : errText(err),
    sensitive,
  };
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
