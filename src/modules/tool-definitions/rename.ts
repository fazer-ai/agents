import type { Prisma } from "@/../generated/prisma/client";
import { broadcastAgentConfigEvent } from "@/api/features/realtime/realtime.service";
import {
  isNativeToolName,
  NATIVE_TOOL_NAMES,
  RAG_TOOL_NAMES,
} from "@/graph/tools/catalog";
import {
  customToolFor,
  loadTenantTools,
  loadToolIdentities,
  resolveNameForAgent,
  type TenantTools,
  type ToolIdentities,
  type ToolOwner,
} from "@/graph/tools/name-owners";
import { normalizeToolName } from "@/graph/tools/toolName";
import { AppError, phrase, type TranslatedParam } from "@/lib/errors";
import type { ScopedDb, TenantContext } from "@/lib/tenancy";
import {
  isNativeDecisionTool,
  readDecisionsConfig,
  ruleStateKey,
} from "@/modules/decisions/config";
import { documentToolName } from "@/modules/documents/slug";
import { isTurnRuleExcusingTool } from "@/modules/guardrails/settings";
import { readMonitoringConfig } from "@/modules/observe/settings";
import {
  isRagToolName,
  lockToolNames,
} from "@/modules/tool-definitions/namespace";

// THE ONE PLACE A CUSTOM TOOL'S NAME MOVES, and every reference an agent keeps by that name moves
// with it: a Decisions rule's action, the factual grounding sources, and the `toolPreconditions` and
// `toolGuidance` keys, and the key by name a rule's trigger state also carries next to the
// one by the tool's row (docs/decisions.md). The console rename, the import and
// the boot's native reservation all go through here, so a reference added later is added once.
// `biome-plugins/no-tool-rename-outside-owner.grit` refuses a tool row's name written anywhere else.

export type CustomToolKind = "http" | "code";

// Moves one agent's trigger state from rule keys to others, in place. Where the conversation already
// holds the target the source goes, since both mean the rule acted there.
async function moveRuleStateKeys(
  db: ScopedDb,
  agentId: bigint,
  moves: ReadonlyArray<readonly [string, string, string]>,
): Promise<void> {
  for (const [from, to, row] of moves) {
    if (from === to) continue;
    // A latch the release before left by name alone gets the key by the row first, which no rename
    // changes: a tick that read the rules before this rename still finds the rule held under it.
    await db.$executeRaw`
      INSERT INTO "decision_rule_states" ("tenant_id", "agent_id", "conversation_id", "rule_key", "created_at", "job_id", "generation")
      SELECT d."tenant_id", d."agent_id", d."conversation_id", ${row}, d."created_at", d."job_id", d."generation"
        FROM "decision_rule_states" d
       WHERE d."agent_id" = ${agentId} AND d."rule_key" = ${from}
      ON CONFLICT DO NOTHING`;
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

// The key by name of each rule on `to`, from the one it had on `from`: what the rename moves, so the
// name a tool leaves holds no state another tool taking it would read.
function nameKeyMoves(
  settings: unknown,
  from: string,
  to: string,
  row: string,
): Array<[string, string, string]> {
  const read = readDecisionsConfig({
    decisions: readMonitoringConfig(settings).decisions,
  });
  if (!read.ok) return [];
  return read.config.rules
    .filter((r) => r.action.tool === to)
    .map((r) => [
      ruleStateKey({ ...r, action: { ...r.action, tool: from } }),
      ruleStateKey(r),
      ruleStateKey(r, row),
    ]);
}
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

  // A turn review rule's tools. A product tool's name never follows: a rule naming it means the
  // product's tool, not an operator's that carried the name (docs/turn-review.md).
  const review = record(record(out.guardrails)?.turnReview);
  const turnRules = review?.rules;
  if (review && Array.isArray(turnRules)) {
    const follow = (name: unknown) =>
      typeof name === "string" && !isTurnRuleExcusingTool(name)
        ? moves.get(name)
        : undefined;
    let touched = false;
    const next = turnRules.map((rule) => {
      const r = record(rule);
      if (!r) return rule;
      let moved: Record<string, unknown> | null = null;
      if (Array.isArray(r.unlessTools)) {
        const list: unknown[] = [];
        let any = false;
        for (const name of r.unlessTools) {
          const to = follow(name);
          if (to !== undefined) any = true;
          const value = to ?? name;
          if (!list.includes(value)) list.push(value);
        }
        if (any) moved = { ...r, unlessTools: list };
      }
      const single = follow(r.unlessTool);
      if (single !== undefined) moved = { ...(moved ?? r), unlessTool: single };
      if (!moved) return rule;
      touched = true;
      return moved;
    });
    if (touched) {
      const g = record(out.guardrails) ?? {};
      out = {
        ...out,
        guardrails: { ...g, turnReview: { ...review, rules: next } },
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

// Locks the tenant's agent rows, so a settings save cannot commit between a rename's read of an
// agent and its write: the save waits, and then answers its own optimistic-concurrency check
// (`expectedUpdatedAt`, which the rename's write moves). The lock a settings save takes itself, NO KEY
// UPDATE, so a foreign-key check from a row that references the agent (a trigger-state latch) is not
// held behind it.
export async function lockAgents(db: ScopedDb): Promise<void> {
  await db.$queryRaw`SELECT id FROM "agents" ORDER BY id FOR NO KEY UPDATE`;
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
  // The boot repairing a name it had already reserved (a restored row under it): the agents'
  // references under the name were written while the native answered to it, so they are the
  // native's and none follows the row.
  repair?: boolean;
}

export interface RenameToolResult {
  // The agents whose settings followed the tool, with the version each write gave them.
  agents: Array<{ id: bigint; updatedAt: Date }>;
}

// After the rename's transaction commits: each agent whose settings followed the tool gets the
// changed-elsewhere notice an editor shows for any other write, so an open editor offers a reload.
export function announceFollowedAgents(
  ctx: TenantContext,
  agents: RenameToolResult["agents"],
): void {
  if (ctx.tenantId === null) return;
  for (const a of agents) {
    broadcastAgentConfigEvent(ctx.tenantId, {
      agentId: a.id.toString(),
      updatedAt: a.updatedAt.toISOString(),
    });
  }
}

// The tool already answering to a name, as the refusal names it.
async function holderPhrase(
  db: ScopedDb,
  owner: ToolOwner,
  name: string,
): Promise<TranslatedParam> {
  switch (owner.source) {
    case "http":
    case "code": {
      const row = await renamedRow(db, owner.source, owner.id);
      const n = row?.name ?? name;
      return owner.source === "http"
        ? phrase("errors.toolHolderHttp", `the HTTP tool "${n}"`, { name: n })
        : phrase("errors.toolHolderCode", `the code tool "${n}"`, { name: n });
    }
    case "toolpack": {
      const n =
        (
          await db.integrationInstance.findUnique({
            where: { id: owner.instanceId },
            select: { name: true },
          })
        )?.name ?? name;
      return phrase(
        "errors.toolHolderIntegration",
        `an action of the integration "${n}"`,
        { name: n },
      );
    }
    case "mcp": {
      const n =
        (
          await db.mcpServerConnection.findUnique({
            where: { id: owner.connId },
            select: { name: true },
          })
        )?.name ?? name;
      return phrase(
        "errors.toolHolderMcp",
        `a tool of the MCP connection "${n}"`,
        { name: n },
      );
    }
    case "document": {
      const n =
        (
          await db.documentTemplate.findUnique({
            where: { id: owner.templateId },
            select: { name: true },
          })
        )?.name ?? name;
      return phrase(
        "errors.toolHolderDocument",
        `the document template "${n}"`,
        { name: n },
      );
    }
    default:
      return phrase("errors.toolHolderBuiltIn", "a built-in tool");
  }
}

// Renames a custom tool row and carries every reference the tenant's agents keep by its old
// model-facing name, for the agents whose old name resolves to THIS row (`customToolFor`, through
// `resolveNameForAgent`, so a name another source of the agent's toolset answers to stays that
// source's). For each of them, and for each agent granting the row, the new name is asked of the
// same function: when another tool of that agent answers to it, whatever the precedence, the rename
// is refused (409) naming the agent and the tool. Runs inside the caller's tenant transaction, under
// the tool namespace lock. A new spelling of the same model-facing name (`Foo` to `foo`) writes the row and
// moves nothing.
export async function renameCustomTool(
  db: ScopedDb,
  input: RenameToolInput,
): Promise<RenameToolResult> {
  await lockToolNames(db);
  const fromName = normalizeToolName(input.from);
  const toName = normalizeToolName(input.to);
  const moving = fromName !== toName;
  const followed: Array<{ id: bigint; updatedAt: Date }> = [];

  if (moving) {
    await lockAgents(db);
    const agents = await db.agent.findMany({
      select: { id: true, name: true, settings: true },
      orderBy: { id: "asc" },
    });
    const renames = new Map([[fromName, toName]]);
    // The boot's first reservation moves a row off a name that was not native when the agents'
    // references to it were written, so it asks who owned the name in the catalog before it was
    // reserved: the custom row. A repair asks with the native in place, which owns them.
    const natives =
      input.reason === "upgrade" && !input.repair
        ? NATIVE_TOOL_NAMES.filter((n) => n !== fromName)
        : undefined;
    // The agents whose toolset the rename changes: the row's name is theirs to claim.
    const granting = new Set(
      (
        await db.agentToolSelection.findMany({
          where:
            input.kind === "http"
              ? { toolDefinitionId: input.id }
              : { codeToolDefinitionId: input.id },
          select: { agentId: true },
        })
      ).map((g) => g.agentId),
    );
    // Read once for every agent below, and only once an agent has a reference to move or a grant.
    let tenant: TenantTools | undefined;
    for (const agent of agents) {
      const next = carryToolRenames(agent.settings, renames);
      const moves = next !== agent.settings;
      if (!moves && !granting.has(agent.id)) continue;
      tenant ??= await loadTenantTools(db);
      const ids = await loadToolIdentities(
        db,
        agent.id,
        undefined,
        natives,
        tenant,
      );
      const target = moves ? customToolFor(ids, fromName) : undefined;
      const follows = target?.kind === input.kind && target.id === input.id;
      // A rename never takes a name another tool of the agent has, whatever the precedence, and is
      // never taken by one: renaming only adds this row's claim, so after it the name is this row's
      // or still its present owner's. The row is under another name now, so any owner is another tool.
      // Asked only of the agents the rename changes: those that follow the row or grant it.
      const affected = follows || granting.has(agent.id);
      const holder = affected ? resolveNameForAgent(ids, toName) : undefined;
      if (holder) {
        const tool = await holderPhrase(db, holder, toName);
        throw Object.assign(
          new AppError(
            `For agent "${agent.name}", ${tool.message} already answers to "${toName}".`,
            409,
            "errors.toolNameTakenForAgent",
            { agent: agent.name, name: toName, holder: tool.message },
            "name",
          ),
          { translatedParams: { holder: tool } },
        );
      }
      if (!follows) continue;
      const saved = await db.agent.update({
        where: { id: agent.id },
        data: { settings: next as Prisma.InputJsonValue },
        select: { updatedAt: true },
      });
      await moveRuleStateKeys(
        db,
        agent.id,
        nameKeyMoves(next, fromName, toName, `${input.kind}:${input.id}`),
      );
      followed.push({ id: agent.id, updatedAt: saved.updatedAt });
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
  return { agents: followed };
}

async function tenantOf(db: ScopedDb): Promise<bigint> {
  const [row] = await db.$queryRaw<{ id: bigint }[]>`
    SELECT nullif(current_setting('app.tenant_id', true), '')::bigint AS id`;
  if (!row?.id) throw new Error("renameCustomTool needs a tenant scope");
  return row.id;
}

// The tool a name used to belong to, for a reader holding an old name (an exported bundle, a saved
// playground mock): a row a recorded rename moved off that model-facing name, under its CURRENT name.
// The last one to leave the name, when it still exists: a deleted row answers to nothing, and an
// older owner is not its stand-in. `pick` says what a name more than one live row was renamed off
// means. "only" (an import): nothing, since a bundle can come from any point of the name's history,
// and a deleted owner does not count as a second one. "latest" (a saved mock): the last of them,
// preferring the rows in `prefer` (the ones the mock's agent grants), since the mock under that name
// was the tool answering to it for that agent when it was saved.
export async function toolRenamedFrom(
  db: ScopedDb,
  name: string,
  kind?: CustomToolKind,
  pick: "only" | "latest" = "only",
  prefer?: ReadonlySet<string>,
): Promise<ToolRow | null> {
  const wanted = normalizeToolName(name);
  const renames = await db.toolRename.findMany({
    where: kind ? { kind } : {},
    select: { id: true, kind: true, toolId: true, fromName: true },
    orderBy: { id: "asc" },
  });
  const off = renames.filter((r) => normalizeToolName(r.fromName) === wanted);
  const preferred = prefer
    ? off.filter((r) => prefer.has(`${r.kind}:${r.toolId}`))
    : [];
  const last = (pick === "latest" ? preferred.at(-1) : undefined) ?? off.at(-1);
  if (!last) return null;
  const row = await renamedRow(db, last.kind as CustomToolKind, last.toolId);
  if (!row) return null;
  if (pick === "only") {
    const others = new Map<string, { kind: string; toolId: bigint }>();
    for (const r of off)
      if (r.kind !== last.kind || r.toolId !== last.toolId)
        others.set(`${r.kind}:${r.toolId}`, r);
    for (const r of others.values())
      if (await renamedRow(db, r.kind as CustomToolKind, r.toolId)) return null;
  }
  return row;
}

async function renamedRow(
  db: ScopedDb,
  kind: CustomToolKind,
  id: bigint,
): Promise<ToolRow | null> {
  const row =
    kind === "http"
      ? await db.toolDefinition.findUnique({
          where: { id },
          select: { id: true, name: true },
        })
      : await db.codeToolDefinition.findUnique({
          where: { id },
          select: { id: true, name: true },
        });
  return row ? { kind, ...row } : null;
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
  const turnRules = record(record(bag.guardrails)?.turnReview)?.rules;
  if (Array.isArray(turnRules))
    for (const r of turnRules) {
      const rule = record(r);
      if (!rule) continue;
      const names = Array.isArray(rule.unlessTools) ? rule.unlessTools : [];
      for (const n of [...names, rule.unlessTool])
        if (typeof n === "string") out.push(n);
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

// For each saved playground mock keyed by a name a tool was renamed off, that tool, for the agent of
// the turn: of the rows that left the name, the last one `granted` holds (the agent's grants), else
// the last one (`toolRenamedFrom`, "latest").
export async function renamedMockTargets(
  db: ScopedDb,
  mocks: Record<string, string>,
  granted: ReadonlySet<string>,
): Promise<Map<string, ToolRow>> {
  const out = new Map<string, ToolRow>();
  for (const name of Object.keys(mocks)) {
    const row = await toolRenamedFrom(db, name, undefined, "latest", granted);
    if (row) out.set(name, row);
  }
  return out;
}

// The saved mocks with each one keyed by an old name also keyed by the name its tool answers to now,
// when this agent's toolset binds that name to that tool (`customToolFor`). Not when a tool of THIS
// toolset (`answering`, the assembled names) still answers to the old name (the mock is that tool's),
// nor when the current name has its own mock.
export function mocksUnderCurrentNames(
  mocks: Record<string, string>,
  targets: ReadonlyMap<string, ToolRow>,
  ids: Pick<ToolIdentities, "owners" | "rows" | "granted">,
  answering: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = { ...mocks };
  for (const [name, value] of Object.entries(mocks)) {
    const row = targets.get(name);
    if (row === undefined || answering.has(name)) continue;
    const now = normalizeToolName(row.name);
    const bound = customToolFor(ids, now);
    if (bound?.kind !== row.kind || bound.id !== row.id) continue;
    if (!Object.hasOwn(out, now)) out[now] = value;
  }
  return out;
}
