import { RAG_TOOL_NAMES } from "@/graph/tools/catalog";
import { normalizeToolName } from "@/graph/tools/toolName";
import type { ScopedDb } from "@/lib/tenancy";
import { DATA_TABLE_TOOL_PREFIXES } from "@/modules/data-tables/slug";
import { documentToolName } from "@/modules/documents/slug";

// One tool name, one owner, across the two tables that hold tool rows (HTTP and code tools). Two
// tables means no shared unique index, so under READ COMMITTED two writes of the same name could
// both insert; every writer queues behind this lock instead. A TRANSACTION lock (`_xact_`), released
// on commit or rollback; keyed on `app.tenant_id`, the GUC `runScopedOn` sets for RLS. One lock per
// TENANT, not per name: an import claims many names, and per-name locks could deadlock two imports.
export async function lockToolNames(db: ScopedDb): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':tool-names', 0))`;
}

// The same lock in shared mode, for a writer that stores references by tool name without writing a
// tool row (an import that brings no components): it waits for a rename in flight and holds the next
// one until it commits, without queueing behind another holder of the shared mode.
export async function lockToolNamesShared(db: ScopedDb): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(current_setting('app.tenant_id') || ':tool-names', 0))`;
}

// The rest of the namespace, which is not two tables but five kinds. `dropDuplicateToolNames` is
// the backstop for all of them and it decides by ASSEMBLY ORDER, so the loser is silent: a code
// tool named `search_knowledge` exists in the console, is granted, and never reaches the model
// because RAG was built first; a code tool named `send_orcamento` loses the same way to the
// document template whose slug is `orcamento`. Both names are knowable when the tool is written.
//
// Natives are checked separately by each service (`isNativeToolName`), because their refusal is a
// different sentence: a built-in cannot be renamed, while these two can.
export function isRagToolName(name: string): boolean {
  return (RAG_TOOL_NAMES as readonly string[]).includes(name);
}

// The document template whose `send_<slug>` is this name, if the tenant has one.
export async function documentHoldingToolName(
  db: ScopedDb,
  name: string,
): Promise<{ name: string } | null> {
  const wanted = normalizeToolName(name);
  if (!wanted.startsWith("send_")) return null;
  // By the MODEL-FACING name on both sides: a slug is already `[a-z0-9_]`, but the tool name being
  // checked may be any spelling a row holds, and `send_Foo` and `send_foo` are one name there.
  const templates = await db.documentTemplate.findMany({
    select: { name: true, slug: true },
  });
  return templates.find((t) => documentToolName(t.slug) === wanted) ?? null;
}

// The data table that answers for this name, if the tenant has one: `query_<slug>`, or one of the two
// write names it holds. By the slug of a table that EXISTS and never by the prefix, so an operator's
// own `query_orders` stays free while no table is called that.
export async function dataTableHoldingToolName(
  db: ScopedDb,
  name: string,
): Promise<{ name: string } | null> {
  const wanted = normalizeToolName(name);
  const prefix = DATA_TABLE_TOOL_PREFIXES.find((p) => wanted.startsWith(p));
  if (prefix === undefined) return null;
  return db.dataTable.findFirst({
    where: { slug: wanted.slice(prefix.length) },
    select: { name: true },
  });
}

// What a resource that is not a tool row holds in the namespace: a document template or a data table.
export async function resourceHoldingToolName(
  db: ScopedDb,
  name: string,
): Promise<{ name: string } | null> {
  return (
    (await documentHoldingToolName(db, name)) ??
    (await dataTableHoldingToolName(db, name))
  );
}

// Every name an HTTP or code tool of the tenant answers to, for a write that picks a free one.
export async function toolNamesHeld(db: ScopedDb): Promise<Set<string>> {
  const [http, code] = await Promise.all([
    db.toolDefinition.findMany({ select: { name: true } }),
    db.codeToolDefinition.findMany({ select: { name: true } }),
  ]);
  return new Set([...http, ...code].map((r) => normalizeToolName(r.name)));
}

// The mirror, for the write that creates a document template: an HTTP or code tool already holding
// the name its slug would produce.
export async function toolHoldingName(
  db: ScopedDb,
  slug: string,
): Promise<{ name: string } | null> {
  const wanted = documentToolName(slug);
  // Read and normalized, for the reason `toolsUnderModelName` gives: a row stored as `Send_Foo`
  // reaches the model as `send_foo`, which is the name this slug would publish.
  const [http, code] = await Promise.all([
    db.toolDefinition.findMany({ select: { label: true, name: true } }),
    db.codeToolDefinition.findMany({ select: { label: true, name: true } }),
  ]);
  const holder = [...http, ...code].find(
    (r) => normalizeToolName(r.name) === wanted,
  );
  return holder ? { name: holder.label } : null;
}

// Compared on the MODEL-FACING name, not the stored spelling: a legacy row can hold `Foo`, which the
// model sees as `foo`. A tenant has tens of tools and this runs on a write, so reading them is cheap.
// WHICH row a name resolves to, when the answer must be one row: legacy rows can hold both `Foo` and
// `foo`, and picking the first of an unordered read would bind a different endpoint and credential.
// The exact stored spelling wins; failing that, a single derived match; more than one is ambiguous,
// and a caller that cannot say WHICH must not pick.
export type NameMatch =
  | { kind: "none" }
  | { kind: "one"; id: bigint }
  | { kind: "ambiguous"; ids: bigint[] };

export function resolveByModelName(
  rows: Array<{ id: bigint; name: string }>,
  name: string,
): NameMatch {
  const exact = rows.find((r) => r.name === name);
  if (exact) return { kind: "one", id: exact.id };
  const wanted = normalizeToolName(name);
  const derived = rows.filter((r) => normalizeToolName(r.name) === wanted);
  if (derived.length === 0) return { kind: "none" };
  const only = derived[0];
  if (derived.length === 1 && only) return { kind: "one", id: only.id };
  return { kind: "ambiguous", ids: derived.map((r) => r.id) };
}

export async function toolUnderModelName(
  db: ScopedDb,
  name: string,
  kind: "http" | "code",
): Promise<NameMatch> {
  const rows =
    kind === "http"
      ? await db.toolDefinition.findMany({ select: { id: true, name: true } })
      : await db.codeToolDefinition.findMany({
          select: { id: true, name: true },
        });
  return resolveByModelName(rows, name);
}

export async function toolsUnderModelName(
  db: ScopedDb,
  name: string,
): Promise<{ httpIds: bigint[]; codeIds: bigint[] }> {
  const wanted = normalizeToolName(name);
  const [http, code] = await Promise.all([
    db.toolDefinition.findMany({ select: { id: true, name: true } }),
    db.codeToolDefinition.findMany({ select: { id: true, name: true } }),
  ]);
  return {
    httpIds: http
      .filter((r) => normalizeToolName(r.name) === wanted)
      .map((r) => r.id),
    codeIds: code
      .filter((r) => normalizeToolName(r.name) === wanted)
      .map((r) => r.id),
  };
}
