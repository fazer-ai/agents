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
// the first free `<name>_N` through `renameCustomTool`, marked per name in `tenant_boot_fixes`. One
// transaction per tenant, under the tool namespace lock and the
// agents' rows, re-reading the marks inside it, so two booting replicas apply each fix once.

const nativeMark = (name: string) => `native:${name}`;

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
// to the row its name resolved to (rename.ts). `repair` when the name was reserved already: the
// references under it were written while the native answered to it, and they stay the native's.
async function moveRows(
  db: ScopedDb,
  ctx: TenantContext,
  name: string,
  repair: boolean,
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
      repair,
    });
    await auditMutation(db, ctx, {
      action: "tool.renamed_by_upgrade",
      target: target(row.kind, row.id),
      before: { name: row.name, label },
      after: { name: to, label: nextLabel },
    });
    // A literal match: `contains` is LIKE, where each `_` of a tool name matches any character.
    const prompts = await db.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM "agents" WHERE strpos("system_prompt", ${name}) > 0 ORDER BY id`;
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

// A rule still calling a name after its tools moved names a tool the tenant no longer has. Under a
// native name that is not a rule action the reader refuses the whole block, stopping every other
// rule; on a free suffix it reports `not_granted` alone. One read of the agents for every name.
async function moveOrphanRules(
  db: ScopedDb,
  names: readonly string[],
): Promise<void> {
  const agents = await db.agent.findMany({
    select: { id: true, settings: true },
    orderBy: { id: "asc" },
  });
  for (const a of agents) {
    const next = await moveRuleActionsOffBuiltIns(db, a.settings, names);
    if (next === a.settings) continue;
    await db.agent.update({
      where: { id: a.id },
      data: { settings: next as Prisma.InputJsonValue },
    });
  }
}

// Applies the reserved names to one tenant: moves whatever custom tool or orphan rule still holds
// one (a restored backup can bring one back after the mark), and writes the marks the first time.
// The tool tables, the agents and the marks are read once for every name, so the work a tenant
// transaction does grows with what there is to move, not with the size of the catalog. Exported
// for the tests.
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
    const reserved = new Set(names);
    const held = new Set<string>();
    for (const r of [
      ...(await db.toolDefinition.findMany({ select: { name: true } })),
      ...(await db.codeToolDefinition.findMany({ select: { name: true } })),
    ]) {
      const n = normalizeToolName(r.name);
      if (reserved.has(n)) held.add(n);
    }
    for (const name of names)
      if (held.has(name))
        await moveRows(db, ctx, name, done.has(nativeMark(name)));
    await moveOrphanRules(db, names);
    const missing = names.filter((n) => !done.has(nativeMark(n)));
    if (missing.length > 0)
      await db.tenantBootFix.createMany({
        data: missing.map((n) => ({ tenantId, name: nativeMark(n) })),
      });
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
      return !names.map(nativeMark).every((n) => mine.has(n));
    });
}

// One pass over the tenants with work. One tenant failing does not stop the others. Answers whether
// every tenant was settled, so the caller knows to try again.
export async function reserveNativeToolNames(
  base: PrismaClient = basePrisma,
  names: readonly string[] = NATIVE_TOOL_NAMES,
): Promise<boolean> {
  let settled = true;
  for (const tenantId of await tenantsWithWork(base, names)) {
    try {
      await reserveTenantNativeNames(base, tenantId, names);
    } catch (err) {
      settled = false;
      logger.warn(
        { tenantId: String(tenantId), err },
        "native tool name reservation failed for tenant; retrying",
      );
    }
  }
  return settled;
}

// The waits between passes after one leaves a tenant unsettled: a lock timeout or a database that
// did not answer is transient, and the next boot can be days away.
export const RESERVATION_RETRY_MS = { first: 5_000, max: 300_000 };

// Boot. A first pass before the port is bound, then, while a tenant is left unsettled or the fleet
// scan itself failed, another pass after a wait that doubles up to the ceiling, until every tenant
// is marked. Never stops the boot: a tenant's other agents keep serving meanwhile. Returns a stop
// for shutdown and tests.
export async function keepReservingNativeToolNames(
  base: PrismaClient = basePrisma,
  names: readonly string[] = NATIVE_TOOL_NAMES,
  waits: { first: number; max: number } = RESERVATION_RETRY_MS,
): Promise<() => void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const pass = async (): Promise<boolean> => {
    try {
      return await reserveNativeToolNames(base, names);
    } catch (err) {
      logger.warn(
        { err },
        "native tool name reservation pass failed; retrying",
      );
      return false;
    }
  };
  const schedule = (wait: number) => {
    if (stopped) return;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped || (await pass())) return;
      schedule(Math.min(wait * 2, waits.max));
    }, wait);
    timer.unref?.();
  };
  if (!(await pass())) schedule(waits.first);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
