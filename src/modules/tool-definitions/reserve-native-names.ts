import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { customToolFor, loadToolIdentities } from "@/graph/tools/name-owners";
import { normalizeToolName } from "@/graph/tools/toolName";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import {
  isNativeDecisionTool,
  readDecisionsConfig,
  ruleStateKey,
} from "@/modules/decisions/config";
import { readMonitoringConfig } from "@/modules/observe/settings";
import { lockToolNames } from "@/modules/tool-definitions/namespace";
import {
  type CustomToolKind,
  freeToolName,
  lockAgents,
  moveRuleActionsOffBuiltIns,
  renameCustomTool,
  rowsUnderModelName,
  type ToolRow,
} from "@/modules/tool-definitions/rename";

// A NATIVE NAME IS RESERVED: the assembly drops any other tool that claims it, the tool services
// refuse it and the import renames a bundled tool carrying it. None of those reaches a row written
// before the name became native, so at boot every tenant's custom tool under a native name moves to
// the first free `<name>_N` through `renameCustomTool`, marked per name in `tenant_boot_fixes`. The
// same pass re-keys, once per tenant, the Decisions trigger state written by name before a custom
// tool's rule was keyed by its row. One transaction per tenant, under the tool namespace lock and the
// agents' rows, re-reading the marks inside it, so two booting replicas apply each fix once.

const nativeMark = (name: string) => `native:${name}`;
export const RULE_STATE_REKEY = "rule-state-keys:tool-id";

const LABEL_MAX = 200;

function sysCtx(tenantId: bigint): TenantContext {
  return {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
    actorType: "system",
  };
}

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function movedLabel(label: string, name: string, n: string): string {
  if (normalizeToolName(label) !== name) return label;
  const suffix = n.slice(name.length + 1);
  const next = `${label} ${suffix}`;
  return next.length > LABEL_MAX ? n : next;
}

async function labelOf(db: ScopedDb, row: ToolRow): Promise<string> {
  const found =
    row.kind === "http"
      ? await db.toolDefinition.findUnique({
          where: { id: row.id },
          select: { label: true },
        })
      : await db.codeToolDefinition.findUnique({
          where: { id: row.id },
          select: { label: true },
        });
  return found?.label ?? row.name;
}

const target = (kind: CustomToolKind, id: bigint): string =>
  `${kind === "http" ? "tool" : "code_tool"}:${id}`;

// Moves the custom tools under `name`, oldest assembly winner first, so each agent's references go
// to the row its name resolved to (rename.ts, `targetOf`).
async function moveRows(
  db: ScopedDb,
  ctx: TenantContext,
  name: string,
): Promise<void> {
  for (;;) {
    const [row] = await rowsUnderModelName(db, name);
    if (!row) return;
    const to = await freeToolName(db, name);
    const label = await labelOf(db, row);
    const nextLabel = movedLabel(label, name, to);
    await renameCustomTool(db, {
      kind: row.kind,
      id: row.id,
      from: row.name,
      to,
      label: nextLabel,
      reason: "upgrade",
    });
    await auditMutation(db, ctx, {
      action: "tool.renamed_by_upgrade",
      target: target(row.kind, row.id),
      before: { name: row.name, label },
      after: { name: to, label: nextLabel },
    });
    const prompts = await db.agent.findMany({
      where: { systemPrompt: { contains: name } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    for (const a of prompts) {
      await auditMutation(db, ctx, {
        action: "agent.prompt_names_renamed_tool",
        target: `agent:${a.id}`,
        after: { tool: name, renamed: to },
      });
    }
    logger.info(
      {
        tenantId: String(ctx.tenantId),
        tool: target(row.kind, row.id),
        from: row.name,
        to,
      },
      "custom tool moved off a native name",
    );
  }
}

// A rule still calling the name after its tools moved names a tool the tenant no longer has. Under a
// native name that is not a rule action the reader refuses the whole block, stopping every other
// rule; on a free suffix it reports `not_granted` alone.
async function moveOrphanRules(db: ScopedDb, name: string): Promise<void> {
  const agents = await db.agent.findMany({
    select: { id: true, settings: true },
    orderBy: { id: "asc" },
  });
  for (const a of agents) {
    const next = await moveRuleActionsOffBuiltIns(db, a.settings, [name]);
    if (next === a.settings) continue;
    await db.agent.update({
      where: { id: a.id },
      data: { settings: next as Prisma.InputJsonValue },
    });
  }
}

// Moves one agent's trigger state from old rule keys to new ones, merging into a row the new key
// already has. Every claim of the agent takes a new generation first, so an observation that read
// the state under the old keys, in a process still running the previous release during a rolling
// deploy, cannot latch under them after this (trigger-state.ts, `owned`): its latch is refused and
// the tick withdrawn, and a latch it wrote before is moved with the rest.
async function moveStateKeys(
  db: ScopedDb,
  agentId: bigint,
  moves: Array<[string, string]>,
): Promise<void> {
  const real = moves.filter(([from, to]) => from !== to);
  if (real.length === 0) return;
  const held = await db.decisionRuleState.count({
    where: { agentId, ruleKey: { in: real.map(([from]) => from) } },
  });
  if (held === 0) return;
  await db.decisionRuleClaim.updateMany({
    where: { agentId },
    data: { generation: { increment: 1n } },
  });
  for (const [from, to] of real) {
    await db.$executeRaw`
      DELETE FROM "decision_rule_states" d
       WHERE d."agent_id" = ${agentId} AND d."rule_key" = ${from}
         AND EXISTS (
           SELECT 1 FROM "decision_rule_states" n
            WHERE n."agent_id" = d."agent_id" AND n."conversation_id" = d."conversation_id"
              AND n."rule_key" = ${to})`;
    await db.decisionRuleState.updateMany({
      where: { agentId, ruleKey: from },
      data: { ruleKey: to },
    });
  }
}

// The trigger state of every rule on a custom tool, from the keys it was written under (the tool's
// name then: its name now, or a name a recorded rename moved it off) to the key by the tool's row
// (`ruleStateKey` with `customToolIdentity`). A key one of the agent's rules has by its own name now
// stays that rule's. Idempotent: a key by row is never a key by name, so a second pass finds nothing.
async function rekeyRuleState(db: ScopedDb): Promise<void> {
  const agents = await db.agent.findMany({
    select: { id: true, settings: true },
    orderBy: { id: "asc" },
  });
  const renames = await db.toolRename.findMany({
    select: { kind: true, toolId: true, fromName: true },
    orderBy: { id: "asc" },
  });
  for (const agent of agents) {
    const read = readDecisionsConfig({
      decisions: readMonitoringConfig(agent.settings).decisions,
    });
    if (!read.ok || read.config.rules.length === 0) continue;
    const ids = await loadToolIdentities(db, agent.id);
    const own = new Set(read.config.rules.map((r) => ruleStateKey(r)));
    const moves: Array<[string, string]> = [];
    for (const rule of read.config.rules) {
      const row = customToolFor(ids, rule.action.tool);
      if (!row) continue;
      const to = ruleStateKey(rule, `${row.kind}:${row.id}`);
      const names = new Set([
        rule.action.tool,
        ...renames
          .filter((r) => r.kind === row.kind && r.toolId === row.id)
          .map((r) => normalizeToolName(r.fromName)),
      ]);
      for (const name of names) {
        const from = ruleStateKey({
          ...rule,
          action: { ...rule.action, tool: name },
        });
        if (name !== rule.action.tool && own.has(from)) continue;
        moves.push([from, to]);
      }
    }
    await moveStateKeys(db, agent.id, moves);
  }
}

// Applies the reserved names to one tenant: moves whatever custom tool or orphan rule still holds
// one (a restored backup can bring one back after the mark), and writes the mark the first time per
// name. Then, the first time, re-keys the trigger state by custom tool row. Exported for the tests.
export async function reserveTenantNativeNames(
  base: PrismaClient,
  tenantId: bigint,
  names: readonly string[],
): Promise<void> {
  const ctx = sysCtx(tenantId);
  await runScopedOn(base, ctx, async (db) => {
    await lockToolNames(db);
    await lockAgents(db);
    const done = new Set(
      (await db.tenantBootFix.findMany({ select: { name: true } })).map(
        (r) => r.name,
      ),
    );
    for (const name of names) {
      await moveRows(db, ctx, name);
      await moveOrphanRules(db, name);
      if (done.has(nativeMark(name))) continue;
      await db.tenantBootFix.create({
        data: { tenantId, name: nativeMark(name) },
      });
    }
    if (!done.has(RULE_STATE_REKEY)) {
      await rekeyRuleState(db);
      await db.tenantBootFix.create({
        data: { tenantId, name: RULE_STATE_REKEY },
      });
    }
  });
}

// The tenants with something to do: a fix not marked yet, a custom tool under a reserved name, or a
// rule calling one that is not a rule action. Read in one pass across tenants, so a boot with
// nothing to do opens no tenant transaction.
async function tenantsWithWork(
  base: PrismaClient,
  names: readonly string[],
): Promise<bigint[]> {
  const reserved = new Set(names);
  const [tenants, marks, http, code, agents] = await asSuperAdminOn(
    base,
    (db) =>
      Promise.all([
        db.tenant.findMany({ select: { id: true }, orderBy: { id: "asc" } }),
        db.tenantBootFix.findMany({
          select: { tenantId: true, name: true },
        }),
        db.toolDefinition.findMany({ select: { tenantId: true, name: true } }),
        db.codeToolDefinition.findMany({
          select: { tenantId: true, name: true },
        }),
        db.agent.findMany({ select: { tenantId: true, settings: true } }),
      ]),
  );
  const busy = new Set<bigint>();
  for (const r of [...http, ...code])
    if (reserved.has(normalizeToolName(r.name))) busy.add(r.tenantId);
  for (const a of agents) {
    const rules = record(
      record(record(a.settings)?.monitoring)?.decisions,
    )?.rules;
    if (!Array.isArray(rules)) continue;
    for (const r of rules) {
      const tool = record(record(r)?.action)?.tool;
      if (
        typeof tool === "string" &&
        reserved.has(tool) &&
        !isNativeDecisionTool(tool)
      )
        busy.add(a.tenantId);
    }
  }
  return tenants
    .map((t) => t.id)
    .filter((id) => {
      if (busy.has(id)) return true;
      const mine = new Set(
        marks.filter((m) => m.tenantId === id).map((m) => m.name),
      );
      return ![...names.map(nativeMark), RULE_STATE_REKEY].every((n) =>
        mine.has(n),
      );
    });
}

// Boot. One tenant failing does not stop the others; it is retried on the next boot.
export async function reserveNativeToolNames(
  base: PrismaClient = basePrisma,
  names: readonly string[] = NATIVE_TOOL_NAMES,
): Promise<void> {
  for (const tenantId of await tenantsWithWork(base, names)) {
    try {
      await reserveTenantNativeNames(base, tenantId, names);
    } catch (err) {
      logger.warn(
        { tenantId: String(tenantId), err },
        "native tool name reservation failed for tenant; retried on the next boot",
      );
    }
  }
}
