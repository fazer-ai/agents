import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { normalizeToolName } from "@/graph/tools/toolName";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { isNativeDecisionTool } from "@/modules/decisions/config";
import { lockToolNames } from "@/modules/tool-definitions/namespace";
import {
  type CustomToolKind,
  carryToolRenamesInRules,
  freeToolName,
  lockAgents,
  moveRuleActionsOffBuiltIns,
  moveRuleState,
  renameCustomTool,
  rowsUnderModelName,
  ruleStateKeyMoves,
  type ToolRow,
} from "@/modules/tool-definitions/rename";

// A NATIVE NAME IS RESERVED: the assembly drops any other tool that claims it, the tool services
// refuse it and the import renames a bundled tool carrying it. None of those reaches a row a tenant
// wrote before the name became native, so at boot, before the port is bound, every tenant's custom
// tools under a native name move to the first free `<name>_N` through `renameCustomTool`, and the
// tenant is marked for that name (`native_tool_name_reservations`). The catalog is the registry:
// adding a native to NATIVE_TOOL_NAMES is the whole change. Per tenant, one transaction, under the
// tool namespace lock, re-reading the marks inside it, so two replicas booting together apply each
// name once.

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

// The native names whose rename migration moved every Decisions rule onto the first row it renamed
// (20261207160000). The earlier ones predate rules naming custom tools.
const RULES_MOVED_BY_MIGRATION: ReadonlySet<string> = new Set([
  "set_conversation_priority",
]);

// What a rename made by an earlier migration left behind, for the renames it recorded off `name`:
// each agent's rules on the row it grants (the migration put every rule on the first row, so only a
// rule still on that row's name is its doing; one on another row was chosen since), and the
// trigger state of the moved rules under their new keys. Runs once per tenant and name, with the
// reservation; a deployment that has observed a conversation since that migration has already
// dropped the old keys, and finds nothing to move.
async function repairEarlierRenames(
  db: ScopedDb,
  name: string,
  recorded: Array<{ kind: string; toolId: bigint }>,
): Promise<void> {
  if (recorded.length === 0) return;
  const retargets = RULES_MOVED_BY_MIGRATION.has(name);
  const rows: ToolRow[] = [];
  for (const r of recorded) {
    const row =
      r.kind === "http"
        ? await db.toolDefinition.findUnique({
            where: { id: r.toolId },
            select: { id: true, name: true },
          })
        : await db.codeToolDefinition.findUnique({
            where: { id: r.toolId },
            select: { id: true, name: true },
          });
    if (row) rows.push({ kind: r.kind as CustomToolKind, ...row });
  }
  rows.sort((a, b) =>
    a.kind === b.kind ? Number(a.id - b.id) : a.kind === "http" ? -1 : 1,
  );
  if (rows.length === 0) return;
  const current = rows.map((r) => normalizeToolName(r.name));
  const agents = await db.agent.findMany({
    select: { id: true, settings: true },
    orderBy: { id: "asc" },
  });
  const grants = await db.agentToolSelection.findMany({
    select: {
      agentId: true,
      toolDefinitionId: true,
      codeToolDefinitionId: true,
    },
  });
  for (const agent of agents) {
    const mine = grants.filter((g) => g.agentId === agent.id);
    const owner =
      rows.find((r) =>
        mine.some((g) =>
          r.kind === "http"
            ? g.toolDefinitionId === r.id
            : g.codeToolDefinitionId === r.id,
        ),
      ) ?? rows[0];
    if (!owner) continue;
    const ownerName = normalizeToolName(owner.name);
    const written = current[0];
    const retarget = new Map(
      retargets && written !== undefined && written !== ownerName
        ? [[written, ownerName]]
        : [],
    );
    const settled = carryToolRenamesInRules(agent.settings, retarget);
    const before = carryToolRenamesInRules(
      settled,
      new Map([[ownerName, name]]),
    );
    if (settled !== agent.settings) {
      await db.agent.update({
        where: { id: agent.id },
        data: { settings: settled as Prisma.InputJsonValue },
      });
    }
    await moveRuleState(db, agent.id, ruleStateKeyMoves(before, settled));
  }
}

// Applies the reserved names to one tenant: moves whatever custom tool or orphan rule still holds
// one (a restored backup can bring one back after the mark), and, the first time per name, repairs
// what an earlier rename migration left and writes the mark. Exported for the test that adds a name.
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
      (
        await db.nativeToolNameReservation.findMany({ select: { name: true } })
      ).map((r) => r.name),
    );
    for (const name of names) {
      const recorded = done.has(name)
        ? []
        : (
            await db.toolRename.findMany({
              where: { reason: "upgrade" },
              select: { kind: true, toolId: true, fromName: true },
              orderBy: { id: "asc" },
            })
          ).filter((r) => normalizeToolName(r.fromName) === name);
      await moveRows(db, ctx, name);
      await moveOrphanRules(db, name);
      if (done.has(name)) continue;
      await repairEarlierRenames(db, name, recorded);
      await db.nativeToolNameReservation.create({
        data: { tenantId, name },
      });
    }
  });
}

// The tenants with something to do: a name not marked yet, a custom tool under a reserved name, or
// a rule calling one that is not a rule action. Read in one pass across tenants, so a boot with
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
        db.nativeToolNameReservation.findMany({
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
      const mine = marks.filter((m) => m.tenantId === id);
      return !names.every((n) => mine.some((m) => m.name === n));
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
