import type { Prisma } from "@/../generated/prisma/client";
import {
  isNativeToolName,
  NATIVE_TOOL_NAMES,
  RAG_TOOL_NAMES,
} from "@/graph/tools/catalog";
import { normalizeToolName } from "@/graph/tools/toolName";
import type { ScopedDb } from "@/lib/tenancy";
import {
  isNativeDecisionTool,
  readDecisionsConfig,
  ruleStateKey,
} from "@/modules/decisions/config";
import { documentToolName } from "@/modules/documents/slug";
import { getToolpackToolNames } from "@/modules/integrations/toolpacks/types";
import {
  isRagToolName,
  lockToolNames,
} from "@/modules/tool-definitions/namespace";

// THE ONE PLACE A CUSTOM TOOL'S NAME MOVES, and every reference an agent keeps by that name moves
// with it: a Decisions rule's action, the trigger state keyed by that rule, the factual grounding
// sources, and the `toolPreconditions` and `toolGuidance` keys. The console rename, the import and
// the boot's native reservation all go through here, so a reference added later is added once.
// `biome-plugins/no-tool-rename-outside-owner.grit` refuses a tool row's name written anywhere else.

export type CustomToolKind = "http" | "code";
export type ToolRenameReason = "console" | "upgrade" | "import";

// A tool row's patch without its name, the only shape the services may write.
export type ToolRowPatch = Omit<Prisma.ToolDefinitionUpdateInput, "name">;
export type CodeToolRowPatch = Omit<
  Prisma.CodeToolDefinitionUpdateInput,
  "name"
>;

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function modelNames(renames: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [from, to] of renames) {
    const f = normalizeToolName(from);
    const t = normalizeToolName(to);
    if (f !== t) out.set(f, t);
  }
  return out;
}

// A settings map keyed by tool name, with every renamed key moved at once. A key already carrying
// the destination, and not moving itself, keeps its own value: it is the operator's most recent
// word about that name.
function moveKeys(
  map: Record<string, unknown>,
  renames: ReadonlyMap<string, string>,
): Record<string, unknown> | null {
  let touched = false;
  // Null-prototype: `__proto__` as a key on a plain object mutates the prototype instead of storing.
  const next = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(map)) {
    const to = renames.get(name);
    if (to === undefined) {
      next[name] = value;
      continue;
    }
    touched = true;
    if (!Object.hasOwn(map, to) || renames.has(to)) next[to] = value;
  }
  return touched ? next : null;
}

// The settings bag with every reference to a renamed tool following it. Names are compared as the
// model sees them (normalizeToolName). A rule whose action is one of the watcher's own writes never
// follows: that name is the native, not a custom tool that shared it.
export function carryToolRenames(
  settings: unknown,
  renames: ReadonlyMap<string, string>,
): unknown {
  const bag = record(settings);
  const moves = modelNames(renames);
  if (!bag || moves.size === 0) return settings;
  let out = bag;

  for (const key of ["toolPreconditions", "toolGuidance"] as const) {
    const map = record(out[key]);
    const moved = map ? moveKeys(map, moves) : null;
    if (moved) out = { ...out, [key]: moved };
  }

  const guardrails = record(out.guardrails);
  const grounding = record(guardrails?.factualGrounding);
  const sources = grounding?.sourceTools;
  if (guardrails && grounding && Array.isArray(sources)) {
    let touched = false;
    const next: unknown[] = [];
    for (const name of sources) {
      const to = typeof name === "string" ? moves.get(name) : undefined;
      if (to !== undefined) touched = true;
      const value = to ?? name;
      if (!next.includes(value)) next.push(value);
    }
    if (touched) {
      out = {
        ...out,
        guardrails: {
          ...guardrails,
          factualGrounding: { ...grounding, sourceTools: next },
        },
      };
    }
  }

  const monitoring = record(out.monitoring);
  const decisions = record(monitoring?.decisions);
  const rules = decisions?.rules;
  if (monitoring && decisions && Array.isArray(rules)) {
    let touched = false;
    const next = rules.map((rule) => {
      const r = record(rule);
      const action = record(r?.action);
      const tool = action?.tool;
      if (typeof tool !== "string" || isNativeDecisionTool(tool)) return rule;
      const to = moves.get(tool);
      if (to === undefined) return rule;
      touched = true;
      return { ...r, action: { ...action, tool: to } };
    });
    if (touched) {
      out = {
        ...out,
        monitoring: { ...monitoring, decisions: { ...decisions, rules: next } },
      };
    }
  }

  return out === bag ? settings : out;
}

// The trigger state keys a rename moves, `[before, after]`, for the rules whose action changed
// between two bags of the same agent. Keyed by the rule as the engine reads it (ruleStateKey), so a
// rule that already acted keeps acting as it did rather than starting over.
export function ruleStateKeyMoves(
  before: unknown,
  after: unknown,
): Array<[string, string]> {
  const rawRules = (bag: unknown): unknown[] => {
    const rules = record(record(record(bag)?.monitoring)?.decisions)?.rules;
    return Array.isArray(rules) ? rules : [];
  };
  const toolOf = (rule: unknown): unknown => record(record(rule)?.action)?.tool;
  const was = rawRules(before);
  const now = rawRules(after);
  const read = readDecisionsConfig(record(after)?.monitoring);
  if (!read.ok) return [];
  const out: Array<[string, string]> = [];
  for (const [i, rule] of read.config.rules.entries()) {
    const from = toolOf(was[i]);
    if (
      typeof from !== "string" ||
      was.length !== now.length ||
      from === toolOf(now[i])
    )
      continue;
    const oldKey = ruleStateKey({
      ...rule,
      action: { ...rule.action, tool: from },
    });
    const newKey = ruleStateKey(rule);
    if (oldKey !== newKey) out.push([oldKey, newKey]);
  }
  return out;
}

// Moves one agent's trigger state from the old rule keys to the new ones. Every claim of the agent
// takes a new generation first, so an observation that read the old rules cannot write under the
// old keys after this (trigger-state.ts, `owned`).
export async function moveRuleState(
  db: ScopedDb,
  agentId: bigint,
  moves: Array<[string, string]>,
): Promise<void> {
  if (moves.length === 0) return;
  await db.decisionRuleClaim.updateMany({
    where: { agentId },
    data: { generation: { increment: 1n } },
  });
  for (const [from, to] of moves) {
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

export interface ToolRow {
  kind: CustomToolKind;
  id: bigint;
  name: string;
}

// The custom tool rows that answer to a model-facing name, in the order the assembly resolves a
// duplicate (HTTP before code, then by id).
export async function rowsUnderModelName(
  db: ScopedDb,
  name: string,
): Promise<ToolRow[]> {
  const wanted = normalizeToolName(name);
  const [http, code] = await Promise.all([
    db.toolDefinition.findMany({
      select: { id: true, name: true },
      orderBy: { id: "asc" },
    }),
    db.codeToolDefinition.findMany({
      select: { id: true, name: true },
      orderBy: { id: "asc" },
    }),
  ]);
  return [
    ...http.map((r) => ({ kind: "http" as const, ...r })),
    ...code.map((r) => ({ kind: "code" as const, ...r })),
  ].filter((r) => normalizeToolName(r.name) === wanted);
}

interface AgentGrant {
  agentId: bigint;
  toolDefinitionId: bigint | null;
  codeToolDefinitionId: bigint | null;
  documentTemplate: { slug: string } | null;
  integrationInstance: { catalogType: string } | null;
  enabledTools: string[];
}

const GRANT_SELECT = {
  agentId: true,
  toolDefinitionId: true,
  codeToolDefinitionId: true,
  enabledTools: true,
  documentTemplate: { select: { slug: true } },
  integrationInstance: { select: { catalogType: true } },
} as const;

// Whether a source other than the custom tool tables answers to `name` in an agent's toolset: a
// built-in, a granted document, or a tool of a granted toolpack. The assembly binds those names
// whatever custom row shares them, so a setting keyed by one is that source's.
function answeredElsewhere(name: string, grants: AgentGrant[]): boolean {
  if (isNativeToolName(name) || isRagToolName(name)) return true;
  return grants.some(
    (g) =>
      (g.documentTemplate !== null &&
        normalizeToolName(documentToolName(g.documentTemplate.slug)) ===
          name) ||
      (g.integrationInstance !== null &&
        g.enabledTools.includes(name) &&
        getToolpackToolNames(g.integrationInstance.catalogType).includes(name)),
  );
}

// Which of `rows` an agent means by their shared name: the first it grants. When it grants none of
// them, the first of all, unless another source of its toolset answers to the name (a rule may name
// a tool the agent does not grant, and reports `not_granted` against the row the name resolves to).
function targetOf(
  rows: ToolRow[],
  name: string,
  grants: AgentGrant[],
): ToolRow | undefined {
  const granted = rows.find((r) =>
    grants.some((g) =>
      r.kind === "http"
        ? g.toolDefinitionId === r.id
        : g.codeToolDefinitionId === r.id,
    ),
  );
  if (granted) return granted;
  return answeredElsewhere(name, grants) ? undefined : rows[0];
}

// Locks the tenant's agent rows, so a settings save cannot commit between a rename's read of an
// agent and its write: the save waits, and then answers its own optimistic-concurrency check.
export async function lockAgents(db: ScopedDb): Promise<void> {
  await db.$queryRaw`SELECT id FROM "agents" ORDER BY id FOR UPDATE`;
}

export interface RenameToolInput {
  kind: CustomToolKind;
  id: bigint;
  // The stored name now, and the one to store.
  from: string;
  to: string;
  // Written with the name when given (the boot moves the label with the name).
  label?: string;
  reason: ToolRenameReason;
}

export interface RenameToolResult {
  // The agents whose settings followed the tool.
  agentIds: bigint[];
}

// Renames a custom tool row and carries every reference the tenant's agents keep by its old
// model-facing name, for the agents whose old name resolved to THIS row. Runs inside the caller's
// tenant transaction, under the tool namespace lock. A new spelling of the same model-facing name
// (`Foo` to `foo`) writes the row and moves nothing.
export async function renameCustomTool(
  db: ScopedDb,
  input: RenameToolInput,
): Promise<RenameToolResult> {
  await lockToolNames(db);
  const fromName = normalizeToolName(input.from);
  const toName = normalizeToolName(input.to);
  const moving = fromName !== toName;
  const agentIds: bigint[] = [];

  if (moving) {
    await lockAgents(db);
    const rows = await rowsUnderModelName(db, fromName);
    const agents = await db.agent.findMany({
      select: { id: true, settings: true },
      orderBy: { id: "asc" },
    });
    const grants: AgentGrant[] = await db.agentToolSelection.findMany({
      select: GRANT_SELECT,
    });
    const renames = new Map([[fromName, toName]]);
    for (const agent of agents) {
      const target = targetOf(
        rows,
        fromName,
        grants.filter((g) => g.agentId === agent.id),
      );
      if (target?.kind !== input.kind || target.id !== input.id) continue;
      const next = carryToolRenames(agent.settings, renames);
      if (next === agent.settings) continue;
      await db.agent.update({
        where: { id: agent.id },
        data: { settings: next as Prisma.InputJsonValue },
      });
      await moveRuleState(
        db,
        agent.id,
        ruleStateKeyMoves(agent.settings, next),
      );
      agentIds.push(agent.id);
    }
  }

  const data = {
    name: input.to,
    ...(input.label !== undefined ? { label: input.label } : {}),
  };
  if (input.kind === "http") {
    await db.toolDefinition.update({ where: { id: input.id }, data });
  } else {
    await db.codeToolDefinition.update({ where: { id: input.id }, data });
  }

  if (moving) {
    await db.toolRename.create({
      data: {
        tenantId: await tenantOf(db),
        kind: input.kind,
        toolId: input.id,
        fromName,
        toName,
        reason: input.reason,
      },
    });
  }
  return { agentIds };
}

async function tenantOf(db: ScopedDb): Promise<bigint> {
  const [row] = await db.$queryRaw<{ id: bigint }[]>`
    SELECT nullif(current_setting('app.tenant_id', true), '')::bigint AS id`;
  if (!row?.id) throw new Error("renameCustomTool needs a tenant scope");
  return row.id;
}

// The tool a name used to belong to, for a reader holding an old name (an exported bundle, a saved
// playground mock): the row the latest recorded rename off that model-facing name moved, under its
// CURRENT name, or null when that row no longer exists. An older rename off the same name moved a
// tool that had stopped answering to it before, so it is never the answer.
export async function toolRenamedFrom(
  db: ScopedDb,
  name: string,
  kind?: CustomToolKind,
): Promise<ToolRow | null> {
  const wanted = normalizeToolName(name);
  const renames = await db.toolRename.findMany({
    where: kind ? { kind } : {},
    orderBy: { id: "desc" },
    select: { kind: true, toolId: true, fromName: true },
  });
  for (const r of renames) {
    if (normalizeToolName(r.fromName) !== wanted) continue;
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
    return row ? { kind: r.kind as CustomToolKind, ...row } : null;
  }
  return null;
}

// Every tool name an agent's settings refer to: rule actions, guarded and guided keys, grounding
// sources. A suffix one of them already names would hand that reference to the moved tool.
function namesReferenced(settings: unknown): string[] {
  const bag = record(settings);
  if (!bag) return [];
  const out: string[] = [];
  for (const key of ["toolPreconditions", "toolGuidance"] as const) {
    const map = record(bag[key]);
    if (map) out.push(...Object.keys(map));
  }
  const sources = record(record(bag.guardrails)?.factualGrounding)?.sourceTools;
  if (Array.isArray(sources))
    for (const s of sources) if (typeof s === "string") out.push(s);
  const rules = record(record(bag.monitoring)?.decisions)?.rules;
  if (Array.isArray(rules))
    for (const r of rules) {
      const tool = record(record(r)?.action)?.tool;
      if (typeof tool === "string") out.push(tool);
    }
  return out;
}

async function takenNames(db: ScopedDb): Promise<Set<string>> {
  const [http, code, agents, renames, templates] = await Promise.all([
    db.toolDefinition.findMany({ select: { name: true } }),
    db.codeToolDefinition.findMany({ select: { name: true } }),
    db.agent.findMany({ select: { settings: true } }),
    db.toolRename.findMany({ select: { fromName: true, toName: true } }),
    db.documentTemplate.findMany({ select: { slug: true } }),
  ]);
  return new Set(
    [
      ...http.map((r) => r.name),
      ...code.map((r) => r.name),
      ...agents.flatMap((a) => namesReferenced(a.settings)),
      ...renames.flatMap((r) => [r.fromName, r.toName]),
      ...templates.map((t) => documentToolName(t.slug)),
      ...NATIVE_TOOL_NAMES,
      ...RAG_TOOL_NAMES,
    ].map(normalizeToolName),
  );
}

// The first `<name>_N` nothing in the tenant answers to or refers to: no tool row of either kind,
// no document or built-in, no setting of any agent, no recorded rename.
export async function freeToolName(
  db: ScopedDb,
  name: string,
): Promise<string> {
  const taken = await takenNames(db);
  for (let n = 2; ; n++) {
    const candidate = `${name}_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// Records that the import stored a bundled tool under another name, so the next import of a bundle
// carrying the old name finds the same row (`toolRenamedFrom`) instead of another free name.
export async function recordImportedToolName(
  db: ScopedDb,
  row: { kind: CustomToolKind; id: bigint; from: string; to: string },
): Promise<void> {
  const fromName = normalizeToolName(row.from);
  const toName = normalizeToolName(row.to);
  if (fromName === toName) return;
  const known = await toolRenamedFrom(db, fromName, row.kind);
  if (known?.id === row.id) return;
  await db.toolRename.create({
    data: {
      tenantId: await tenantOf(db),
      kind: row.kind,
      toolId: row.id,
      fromName,
      toName,
      reason: "import",
    },
  });
}

// `carryToolRenames` over the rules alone: the migration moved the other references per granting
// agent already, onto the right row.
export function carryToolRenamesInRules(
  settings: unknown,
  renames: ReadonlyMap<string, string>,
): unknown {
  const bag = record(settings);
  const monitoring = record(bag?.monitoring);
  if (!bag || !monitoring) return settings;
  const moved = record(carryToolRenames({ monitoring }, renames));
  if (!moved || moved.monitoring === monitoring) return settings;
  return { ...bag, monitoring: moved.monitoring };
}

// A rule whose action names a built-in tool that is not a rule action (a native or a RAG tool) has
// no custom tool behind it: the reader would refuse the whole block over it, stopping every other
// rule. Each such action moves to a free name nothing answers to, where it reports `not_granted`
// alone. `only` limits the names considered.
export async function moveRuleActionsOffBuiltIns(
  db: ScopedDb,
  settings: unknown,
  only?: readonly string[],
): Promise<unknown> {
  const rules = record(record(record(settings)?.monitoring)?.decisions)?.rules;
  if (!Array.isArray(rules)) return settings;
  const builtIns = new Set<string>();
  for (const r of rules) {
    const tool = record(record(r)?.action)?.tool;
    if (
      typeof tool === "string" &&
      (only === undefined || only.includes(tool)) &&
      !isNativeDecisionTool(tool) &&
      (isNativeToolName(tool) || isRagToolName(tool))
    )
      builtIns.add(tool);
  }
  if (builtIns.size === 0) return settings;
  const moves = new Map<string, string>();
  for (const name of builtIns) moves.set(name, await freeToolName(db, name));
  return carryToolRenamesInRules(settings, moves);
}

// For each saved playground mock keyed by a name a tool was renamed off, the name that tool answers
// to now.
export async function renamedMockTargets(
  db: ScopedDb,
  mocks: Record<string, string>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of Object.keys(mocks)) {
    const row = await toolRenamedFrom(db, name);
    if (row) out.set(name, normalizeToolName(row.name));
  }
  return out;
}

// The saved mocks with each one keyed by an old name also keyed by the name its tool answers to
// now. Not when a tool of THIS toolset (`answering`) still answers to the old name (the mock is
// that tool's), nor when the current name has its own mock.
export function mocksUnderCurrentNames(
  mocks: Record<string, string>,
  targets: ReadonlyMap<string, string>,
  answering: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = { ...mocks };
  for (const [name, value] of Object.entries(mocks)) {
    const now = targets.get(name);
    if (now === undefined || answering.has(name)) continue;
    if (!Object.hasOwn(out, now)) out[now] = value;
  }
  return out;
}
