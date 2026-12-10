// WHO ANSWERS TO A TOOL NAME IN ONE AGENT'S TOOLSET. One rule decides it, `claimNames`: sources in
// `TOOL_SOURCE_PRECEDENCE`, the first claim wins, every native name reserved whether or not it is
// built, and the natives the agent's configuration builds (`configNativeNames`) claim with them.
// `buildToolset` keeps its built tools through it and `toolNameOwners` its loaded grants, so a reader
// asking `resolveNameForAgent` (a rename, a playground mock, a rule's trigger state, the boot's
// reservation) gets the assembly's answer. The inventory of readers is in docs/decisions.md.
// Disabled tools, connections and instances are already out of the selections (`selectionsFromRows`).

import type { ScopedDb } from "@/lib/tenancy";
import { documentToolName } from "@/modules/documents/slug";
import { getToolpackToolNames } from "@/modules/integrations/toolpacks/types";
import { readTtsConfig } from "@/modules/tts/settings";
import type { TtsConfig } from "@/modules/tts/settings-shared";
import { type AgentToolSelections, loadToolSelections } from "./assemble";
import { NATIVE_TOOL_NAMES, REPLY_AS_TEXT_TOOL } from "./catalog";
import { mcpServerSlug } from "./mcp";
import { ambiguousMcpNames, mcpRuntimeBase } from "./mcp-names";
import { normalizeToolName } from "./toolName";
import { firstClaims } from "./unique-names";

export const TOOL_SOURCE_PRECEDENCE = [
  "native",
  "document",
  "http",
  "code",
  "mcp",
  "toolpack",
  "rag",
] as const;
export type ToolSource = (typeof TOOL_SOURCE_PRECEDENCE)[number];

// The items of every source, in the order the assembly reads them.
export function inPrecedence<T>(
  bySource: Partial<Record<ToolSource, readonly T[]>>,
): T[] {
  return TOOL_SOURCE_PRECEDENCE.flatMap((s) => [...(bySource[s] ?? [])]);
}

// THE rule for which claim keeps a name: the assembly runs its built tools through it and
// `toolNameOwners` runs the grants through it. `reserved` names are kept by no claim.
export function claimNames<T>(
  bySource: Partial<Record<ToolSource, readonly T[]>>,
  nameOf: (claim: T) => string,
  reserved: readonly string[] = [],
): { kept: T[]; dropped: string[] } {
  return firstClaims(inPrecedence(bySource), nameOf, reserved);
}

// The natives an agent's own configuration builds beside the catalog, which claim with the natives:
// `reply_as_text` once text choice is on. The assembly builds it on the turns that deliver a reply
// that can be spoken, and a tool elsewhere under that name is the one dropped there.
export function configNativeNames(
  tts: Pick<TtsConfig, "mode" | "textChoice">,
): string[] {
  return tts.textChoice && tts.mode !== "never" ? [REPLY_AS_TEXT_TOOL] : [];
}

export type ToolOwner =
  | { source: "native" }
  | { source: "document"; templateId: bigint }
  | { source: "http"; id: bigint }
  | { source: "code"; id: bigint }
  | { source: "mcp"; connId: bigint }
  | { source: "toolpack"; instanceId: bigint }
  | { source: "rag" };

// The source each name of the agent's toolset belongs to. `natives` is the reserved catalog, which is
// NATIVE_TOOL_NAMES except for the boot asking who owned a name before it became native.
export function toolNameOwners(
  sel: AgentToolSelections,
  natives: readonly string[] = NATIVE_TOOL_NAMES,
  configNatives: readonly string[] = [],
): Map<string, ToolOwner> {
  const { kept } = claimNames<[string, ToolOwner]>(
    {
      native: [...natives, ...configNatives].map((n) => [
        n,
        { source: "native" },
      ]),
      document: sel.documentSelections.map((d) => [
        documentToolName(d.slug),
        { source: "document", templateId: d.templateId },
      ]),
      http: sel.httpToolDefs.map((d) => [
        normalizeToolName(d.name),
        { source: "http", id: d.id },
      ]),
      code: sel.codeToolDefs.map((d) => [
        normalizeToolName(d.name),
        { source: "code", id: d.id },
      ]),
      mcp: sel.mcpSelections.flatMap((m) =>
        m.enabledTools.map((t): [string, ToolOwner] => [
          mcpRuntimeBase(mcpServerSlug(m.name), t),
          { source: "mcp", connId: m.connId },
        ]),
      ),
      toolpack: sel.integrationSelections.flatMap((i) => {
        const offered = getToolpackToolNames(i.catalogType);
        return i.enabledTools
          .filter((t) => offered.includes(t))
          .map((t): [string, ToolOwner] => [
            t,
            { source: "toolpack", instanceId: i.instanceId },
          ]);
      }),
      rag: (sel.ragConfig?.tools ?? []).map((t) => [t, { source: "rag" }]),
    },
    ([name]) => name,
  );
  return new Map(kept);
}

// The names the agent is granted, which is what a Decisions rule finds or reports as `not_granted`:
// every name a granted source owns, and the natives its allowlist allows (all with no NATIVE row).
// An MCP name that may be another server's tool is left out, as the engine refuses it
// (`ambiguous_tool`) and the editor does not offer it. `configNatives` as in `toolNameOwners`: a
// custom tool under one of them is not what the name reaches.
export function grantedToolNames(
  sel: AgentToolSelections,
  configNatives: readonly string[] = [],
): Set<string> {
  const allow =
    sel.nativeToolsAllow === undefined ? null : new Set(sel.nativeToolsAllow);
  const ambiguous = ambiguousMcpNames(
    sel.mcpSelections.map((m) => ({
      slug: mcpServerSlug(m.name),
      tools: m.enabledTools,
    })),
  );
  const out = new Set<string>();
  for (const [name, owner] of toolNameOwners(
    sel,
    NATIVE_TOOL_NAMES,
    configNatives,
  )) {
    if (owner.source === "mcp" && ambiguous.has(name)) continue;
    if (owner.source === "native" && configNatives.includes(name)) continue;
    if (owner.source !== "native" || allow === null || allow.has(name))
      out.add(name);
  }
  return out;
}

// A custom tool row (HTTP or code) as the tenant stores it.
export interface CustomToolRow {
  kind: "http" | "code";
  id: bigint;
  name: string;
}

// What resolves a name to a custom tool for one agent: the owners its toolset binds, the tenant's
// custom rows (HTTP before code, then by id, the order the assembly drops a duplicate in) and the
// rows the agent grants, enabled or not.
export interface ToolIdentities {
  owners: ReadonlyMap<string, ToolOwner>;
  // What `owners` was computed from, so a rename can project the owners it would leave.
  selections: AgentToolSelections;
  natives: readonly string[];
  configNatives: readonly string[];
  rows: readonly CustomToolRow[];
  granted: ReadonlySet<string>;
  // The names each row (`http:<id>`) had before a recorded rename, normalized, oldest first.
  formerNames: ReadonlyMap<string, readonly string[]>;
}

// A name a row had before a recorded rename, with every row that carries or carried it. State under
// that name with one of those rows' keys beside it is that row's. With this row's own key beside it the
// rule is held by that key already, and the tick drops the key by name as one no rule keeps.
export interface FormerName {
  name: string;
  rivals: readonly string[];
}

// What keys a rule's trigger state when its tool is a custom one: the row, and the row's former names.
export interface CustomToolKeying {
  row: string;
  former: readonly FormerName[];
}

const rowKey = (r: { kind: string; id: bigint }) => `${r.kind}:${r.id}`;

// THE answer to "which tool does `name` reach for this agent": the owner the agent's toolset binds to
// it, by `claimNames`, the rule the assembly keeps its tools by. Undefined when nothing does.
export function resolveNameForAgent(
  ids: Pick<ToolIdentities, "owners">,
  name: string,
): ToolOwner | undefined {
  return ids.owners.get(name);
}

// Who `name` would reach for this agent once the custom row is renamed to it, by the same rule over
// the agent's grants with the row under its new name.
export function ownerAfterRename(
  ids: ToolIdentities,
  row: { kind: "http" | "code"; id: bigint },
  name: string,
): ToolOwner | undefined {
  const rename = <D extends { id: bigint; name: string }>(defs: D[]): D[] =>
    defs.map((d) => (d.id === row.id ? { ...d, name } : d));
  const sel: AgentToolSelections = {
    ...ids.selections,
    httpToolDefs:
      row.kind === "http"
        ? rename(ids.selections.httpToolDefs)
        : ids.selections.httpToolDefs,
    codeToolDefs:
      row.kind === "code"
        ? rename(ids.selections.codeToolDefs)
        : ids.selections.codeToolDefs,
  };
  return toolNameOwners(sel, ids.natives, ids.configNatives).get(name);
}

// The custom tool an agent means by `name`, or undefined when another source answers to it or no
// custom row has it. `resolveNameForAgent` decides. With no owner (the row is disabled or not
// granted, so the name calls nothing now), the row the name will reach once it is enabled or
// granted: the first the agent grants, else the first of all. A rule, a guard or a mock keyed by the
// name belongs to that row and follows it through a rename.
export function customToolFor(
  ids: Pick<ToolIdentities, "owners" | "rows" | "granted">,
  name: string,
): CustomToolRow | undefined {
  const owner = resolveNameForAgent(ids, name);
  if (owner?.source === "http" || owner?.source === "code") {
    return ids.rows.find((r) => r.kind === owner.source && r.id === owner.id);
  }
  if (owner) return undefined;
  const under = ids.rows.filter((r) => normalizeToolName(r.name) === name);
  return under.find((r) => ids.granted.has(rowKey(r))) ?? under[0];
}

// The stable identity a rule's trigger state is keyed by when its tool is a custom one (`http:<id>`,
// `code:<id>`), which no rename changes and no tool name can spell. Undefined for any other tool,
// whose state stays keyed by the name.
export function customToolIdentity(
  ids: ToolIdentities,
  name: string,
): string | undefined {
  const row = customToolFor(ids, name);
  return row ? rowKey(row) : undefined;
}

// `customToolIdentity` with every name the row was renamed off, and the other rows each of those names
// belongs or belonged to. One it holds again is left in: its key is the rule's own, which the engine
// leaves out of the former keys with every other rule's.
export function customToolKeying(
  ids: ToolIdentities,
  name: string,
): CustomToolKeying | undefined {
  const row = customToolFor(ids, name);
  if (!row) return undefined;
  const own = rowKey(row);
  const former = (ids.formerNames.get(own) ?? []).map((was) => ({
    name: was,
    rivals: [
      ...ids.rows.filter((r) => normalizeToolName(r.name) === was).map(rowKey),
      ...[...ids.formerNames]
        .filter(([, names]) => names.includes(was))
        .map(([key]) => key),
    ].filter((key, at, all) => all.indexOf(key) === at),
  }));
  return { row: own, former };
}

// The tenant-wide half of `ToolIdentities`: every custom row and every recorded rename. A caller
// resolving names for several agents reads it once and hands it to each `loadToolIdentities`.
export interface TenantTools {
  rows: readonly CustomToolRow[];
  formerNames: ReadonlyMap<string, readonly string[]>;
}

export async function loadTenantTools(db: ScopedDb): Promise<TenantTools> {
  // One after another: these run on the scoped transaction's single connection.
  const http = await db.toolDefinition.findMany({
    select: { id: true, name: true },
    orderBy: { id: "asc" },
  });
  const code = await db.codeToolDefinition.findMany({
    select: { id: true, name: true },
    orderBy: { id: "asc" },
  });
  const renames = await db.toolRename.findMany({
    select: { kind: true, toolId: true, fromName: true },
    orderBy: { id: "asc" },
  });
  const formerNames = new Map<string, string[]>();
  for (const r of renames) {
    const key = `${r.kind}:${r.toolId}`;
    const name = normalizeToolName(r.fromName);
    const list = formerNames.get(key) ?? [];
    if (!list.includes(name)) list.push(name);
    formerNames.set(key, list);
  }
  return {
    rows: [
      ...http.map((r) => ({ kind: "http" as const, ...r })),
      ...code.map((r) => ({ kind: "code" as const, ...r })),
    ],
    formerNames,
  };
}

// Reads what `customToolFor` needs for one agent. `sel` is the agent's loaded grants when the caller
// already has them (a turn's AgentConfig carries them, with its TTS configuration), `natives` is as in
// `toolNameOwners`, and `tenant` the tenant-wide half when the caller already read it.
export async function loadToolIdentities(
  db: ScopedDb,
  agentId: bigint,
  sel?: AgentToolSelections & { ttsConfig?: TtsConfig },
  natives: readonly string[] = NATIVE_TOOL_NAMES,
  tenant?: TenantTools,
): Promise<ToolIdentities> {
  const selections = sel ?? (await loadToolSelections(db, agentId));
  const tts =
    sel?.ttsConfig ??
    readTtsConfig(
      (
        await db.agent.findUnique({
          where: { id: agentId },
          select: { settings: true },
        })
      )?.settings,
    );
  const configNatives = configNativeNames(tts);
  const shared = tenant ?? (await loadTenantTools(db));
  const grants = await db.agentToolSelection.findMany({
    where: { agentId },
    select: { toolDefinitionId: true, codeToolDefinitionId: true },
  });
  const granted = new Set<string>();
  for (const g of grants) {
    if (g.toolDefinitionId != null) granted.add(`http:${g.toolDefinitionId}`);
    if (g.codeToolDefinitionId != null)
      granted.add(`code:${g.codeToolDefinitionId}`);
  }
  return {
    owners: toolNameOwners(selections, natives, configNatives),
    selections,
    natives,
    configNatives,
    rows: shared.rows,
    granted,
    formerNames: shared.formerNames,
  };
}
