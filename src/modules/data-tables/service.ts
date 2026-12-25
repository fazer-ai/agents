import { z } from "zod";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import {
  AppError,
  ConflictError,
  phrase,
  quotingReason,
  TenantTargetRequiredError,
  type TranslatedParam,
} from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { unstorablePhrase } from "@/lib/text";
import { markUndisclosed, undisclosedMoved } from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import {
  lockToolNames,
  toolNamesHeld,
} from "@/modules/tool-definitions/namespace";
import { type DataTableColumn, readColumns, readRowData } from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";
import {
  DATA_TABLE_SLUG_MAX,
  dataTableToolNames,
  isDataTableSlug,
  numberedSlug,
  slugifyDataTableName,
  slugUsesBuiltInName,
} from "./slug";
import {
  assertTableFits,
  type LockedTable,
  lockTable,
  lockTenantData,
  orBusy,
  replaceRowData,
  TABLE_SELECT,
  type TableRow,
  tableNotFound,
} from "./store";
import {
  columnInputSchema,
  moveRows,
  normalizeColumns,
  rowsMatter,
} from "./structure";

// Data tables: rows an operator defines (prices, delivery fees, opening stock) for an agent to look
// up exactly. This module owns the TABLE (its name, columns and switches); rows.ts owns the rows.
// Granting a table to an agent is a separate decision, as for every other tool.

export interface DataTableDto {
  id: string;
  name: string;
  // Fixed at creation; the agent's tool is named after it.
  slug: string;
  description: string | null;
  columns: DataTableColumn[];
  enabled: boolean;
  sensitive: boolean;
  schemaVersion: number;
  revision: number;
  rowCount: number;
  createdAt: Date;
  updatedAt: Date;
}

function toDto(row: TableRow, rowCount: number): DataTableDto {
  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug,
    description: row.description,
    columns: readColumns(row.columns),
    enabled: row.enabled,
    sensitive: row.sensitive,
    schemaVersion: row.schemaVersion,
    revision: row.revision,
    rowCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// The shape of the table and never its description or its options, which are the operator's prose;
// both are compared, so an edit to either still writes the row. No cell ever reaches the trail.
export function auditProjection(r: TableRow) {
  return {
    name: r.name,
    slug: r.slug,
    enabled: r.enabled,
    sensitive: r.sensitive,
    columns: readColumns(r.columns).map((c) => ({
      name: c.name,
      type: c.type,
      required: c.required,
      agentVisible: c.agentVisible,
    })),
  };
}

const UNDISCLOSED = ["description", "columns"] as const;

export const dataTableCreateSchema = z
  .object({
    name: z.string(),
    slug: z.string().optional(),
    description: z.string().nullable().optional(),
    columns: z.array(columnInputSchema),
    enabled: z.boolean().optional(),
    sensitive: z.boolean().optional(),
  })
  .strict();
export type DataTableCreate = z.infer<typeof dataTableCreateSchema>;

export const dataTableUpdateSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().nullable().optional(),
    // The whole list: a column left out is removed.
    columns: z.array(columnInputSchema).optional(),
    // The version the columns were read at. Required with `columns`.
    schemaVersion: z.number().int().optional(),
    enabled: z.boolean().optional(),
    sensitive: z.boolean().optional(),
    // Accepts losing the cells of a removed column or option, as the refusal counted them at
    // `revision`. Required with it.
    confirmDataLoss: z.boolean().optional(),
    revision: z.number().int().optional(),
  })
  .strict();
export type DataTableUpdate = z.infer<typeof dataTableUpdateSchema>;

function invalidText(
  field: "name" | "description",
  problem: TranslatedParam,
): never {
  throw quotingReason(
    new AppError(
      `${field}: ${problem.message}.`,
      422,
      "errors.dataTableInvalidText",
      { reason: problem.message },
      field,
    ),
    problem,
  );
}

function checkedText(
  field: "name" | "description",
  text: string,
  max: number,
): string {
  const unstorable = unstorablePhrase(text, field);
  if (unstorable) invalidText(field, unstorable);
  if (text.length > max) {
    invalidText(
      field,
      phrase(
        "errors.dataTableTextTooLong",
        `it has ${text.length} characters and the limit is ${max}`,
        { length: text.length, max },
      ),
    );
  }
  return text;
}

export function parseTableName(raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim();
  if (name === "") {
    invalidText(
      "name",
      phrase("errors.dataTableUnnamed", "the table needs a name"),
    );
  }
  return checkedText("name", name, DATA_TABLE_LIMITS.nameChars);
}

export function parseTableDescription(
  raw: string | null | undefined,
): string | null {
  const text = raw?.trim() ?? "";
  if (text === "") return null;
  return checkedText("description", text, DATA_TABLE_LIMITS.descriptionChars);
}

export function slugShape(): AppError {
  return new AppError(
    `slug: it must start with a letter, hold only lowercase letters, digits and single underscores between them, and have at most ${DATA_TABLE_SLUG_MAX} characters.`,
    422,
    "errors.dataTableSlugShape",
    { max: DATA_TABLE_SLUG_MAX },
    "slug",
  );
}

export function nameTaken(name: string): AppError {
  return new AppError(
    `you already have a table called "${name}"`,
    409,
    "errors.dataTableNameTaken",
    { name },
    "name",
  );
}

async function assertNameFree(
  db: ScopedDb,
  name: string,
  exceptId?: bigint,
): Promise<void> {
  const other = await db.dataTable.findFirst({
    where: {
      name,
      ...(exceptId === undefined ? {} : { id: { not: exceptId } }),
    },
    select: { id: true },
  });
  if (other) throw nameTaken(name);
}

// Two renames of different tables to one name meet only at the unique index.
async function orNameTaken<T>(name: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(name);
    throw e;
  }
}

// The slug of a new table, with its three tool names free of every other tool. Derived from the
// name, it moves to the first free number; written by the caller, it is refused instead, since the
// caller chose it for a reason. Needs `lockToolNames`.
export async function claimSlug(
  db: ScopedDb,
  name: string,
  explicit: string | undefined,
): Promise<string> {
  const [held, tables] = await Promise.all([
    toolNamesHeld(db),
    db.dataTable.findMany({ select: { slug: true } }),
  ]);
  const slugs = new Set(tables.map((t) => t.slug));
  const free = (slug: string) =>
    !slugs.has(slug) &&
    !slugUsesBuiltInName(slug) &&
    dataTableToolNames(slug).every((n) => !held.has(n));
  if (explicit !== undefined) {
    if (!isDataTableSlug(explicit)) {
      throw slugShape();
    }
    if (!free(explicit)) {
      throw new AppError(
        `slug: "${explicit}" is already used by another table or tool.`,
        409,
        "errors.dataTableSlugTaken",
        { slug: explicit },
        "slug",
      );
    }
    return explicit;
  }
  const derived = slugifyDataTableName(name);
  for (let n = 1; ; n++) {
    const slug = numberedSlug(derived, n);
    if (free(slug)) return slug;
  }
}

export async function listDataTables(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<DataTableDto[]> {
  return runScopedOn(base, ctx, async (db) => {
    const tables = await db.dataTable.findMany({
      select: { ...TABLE_SELECT, _count: { select: { rows: true } } },
      orderBy: { name: "asc" },
    });
    return tables.map(({ _count, ...t }) => toDto(t, _count.rows));
  });
}

export async function getDataTable(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<DataTableDto> {
  return runScopedOn(base, ctx, async (db) => {
    const found = await db.dataTable.findUnique({
      where: { id },
      select: { ...TABLE_SELECT, _count: { select: { rows: true } } },
    });
    if (!found) throw tableNotFound();
    const { _count, ...table } = found;
    return toDto(table, _count.rows);
  });
}

export async function assertTablesFit(
  db: ScopedDb,
  adding: number,
): Promise<void> {
  const total = (await db.dataTable.count()) + adding;
  const max = DATA_TABLE_LIMITS.tablesPerTenant;
  if (total > max) {
    throw new AppError(
      `The workspace would have ${total} tables and the limit is ${max}.`,
      409,
      "errors.dataTableTooManyTables",
      { count: total, max },
    );
  }
}

export async function createDataTable(
  ctx: TenantContext,
  input: DataTableCreate,
  base: PrismaClient = basePrisma,
): Promise<DataTableDto> {
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  const tenantId = ctx.tenantId;
  const data = parseInput(dataTableCreateSchema, input);
  const name = parseTableName(data.name);
  const description = parseTableDescription(data.description);
  const columns = normalizeColumns(data.columns, []);
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      await lockToolNames(db);
      await lockTenantData(db);
      await assertTablesFit(db, 1);
      await assertNameFree(db, name);
      const slug = await claimSlug(db, name, data.slug);
      const row = await orNameTaken(
        name,
        db.dataTable.create({
          data: {
            tenantId,
            name,
            slug,
            description,
            columns: columns as unknown as Prisma.InputJsonValue,
            enabled: data.enabled ?? true,
            sensitive: data.sensitive ?? false,
          },
          select: TABLE_SELECT,
        }),
      );
      await auditMutation(db, ctx, {
        action: "data_table.create",
        target: `data_table:${row.id}`,
        after: auditProjection(row),
      });
      return toDto(row, 0);
    }),
  );
}

function sameColumns(a: DataTableColumn[], b: DataTableColumn[]): boolean {
  const spell = (cs: DataTableColumn[]) =>
    JSON.stringify(
      cs.map((c) => [
        c.id,
        c.name,
        c.type,
        c.required,
        c.description,
        c.options,
        c.agentVisible,
      ]),
    );
  return spell(a) === spell(b);
}

// Moves the rows of a locked table to its new columns, before the columns themselves are written. A
// loss accepted at another revision is refused like one never accepted, with what it is now: a cell
// filled since was not in what the caller agreed to erase.
async function applyColumns(
  db: ScopedDb,
  { id: tableId, parsed: from, revision }: LockedTable,
  to: DataTableColumn[],
  acceptedAt: number | null,
): Promise<void> {
  if (!rowsMatter(from, to)) return;
  const rows = await db.dataTableRow.findMany({
    where: { dataTableId: tableId },
    select: { id: true, data: true },
    orderBy: { id: "asc" },
  });
  const move = moveRows(
    rows.map((r) => ({ id: r.id, data: readRowData(r.data) })),
    from,
    to,
  );
  if (move.lost.length > 0 && acceptedAt !== revision) {
    const what = move.lost.map((l) => `"${l.column}" (${l.count})`).join(", ");
    const refusal = new AppError(
      `This erases filled cells of these columns: ${what}. Nothing was saved. Confirm the loss to go ahead.`,
      409,
      "errors.dataTableDataLoss",
      { columns: what },
      "confirmDataLoss",
    );
    refusal.revision = revision;
    throw refusal;
  }
  await replaceRowData(db, tableId, to, move.changed);
  await assertTableFits(db, tableId);
}

export async function updateDataTable(
  ctx: TenantContext,
  id: bigint,
  patch: DataTableUpdate,
  base: PrismaClient = basePrisma,
): Promise<DataTableDto> {
  const data = parseInput(dataTableUpdateSchema, patch);
  const name = data.name === undefined ? undefined : parseTableName(data.name);
  const description =
    data.description === undefined
      ? undefined
      : parseTableDescription(data.description);
  if (data.columns !== undefined && data.schemaVersion === undefined) {
    throw new AppError(
      "send the schema version the table was read with to change its columns",
      422,
      "errors.dataTableSchemaVersionMissing",
      undefined,
      "schemaVersion",
    );
  }
  if (data.confirmDataLoss && data.revision === undefined) {
    throw new AppError(
      "send the revision the loss was shown at to confirm it",
      422,
      "errors.dataTableLossRevisionMissing",
      undefined,
      "revision",
    );
  }
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      const current = await lockTable(db, id);
      if (
        data.schemaVersion !== undefined &&
        data.schemaVersion !== current.schemaVersion
      ) {
        throw new ConflictError(
          "the columns of this table changed since you opened it; reload and apply your change again",
          "errors.dataTableSchemaMoved",
          "schemaVersion",
        );
      }
      if (name !== undefined && name !== current.name) {
        await assertNameFree(db, name, id);
      }
      const columns =
        data.columns === undefined
          ? undefined
          : normalizeColumns(data.columns, current.parsed);
      const moving =
        columns !== undefined && !sameColumns(columns, current.parsed);
      if (columns !== undefined && moving) {
        await applyColumns(
          db,
          current,
          columns,
          data.confirmDataLoss ? (data.revision ?? null) : null,
        );
      }
      const row = await orNameTaken(
        name ?? current.name,
        db.dataTable.update({
          where: { id },
          data: {
            name,
            description,
            enabled: data.enabled,
            sensitive: data.sensitive,
            ...(moving
              ? {
                  columns: columns as unknown as Prisma.InputJsonValue,
                  schemaVersion: { increment: 1 },
                  revision: { increment: 1 },
                }
              : {}),
          },
          select: TABLE_SELECT,
        }),
      );
      const before = auditProjection(current);
      const after = auditProjection(row);
      const undisclosed = undisclosedMoved(
        { ...current },
        { ...row },
        UNDISCLOSED,
      );
      if (undisclosed || projectionMoved(before, after)) {
        await auditMutation(db, ctx, {
          action: "data_table.update",
          target: `data_table:${id}`,
          before: undisclosed ? markUndisclosed(before) : before,
          after: undisclosed ? markUndisclosed(after) : after,
        });
      }
      const rowCount = await db.dataTableRow.count({
        where: { dataTableId: id },
      });
      return toDto(row, rowCount);
    }),
  );
}

export interface DataTableReferences {
  // The agents granted this table.
  agents: { id: string; name: string }[];
  // The agents whose prompt or settings name one of the table's tools, granted or not: what they
  // say stops matching a tool once the table is gone.
  mentions: { id: string; name: string }[];
}

// Each text on its own: serialized, a line break before a name reads as the letter "n".
function textIn(value: unknown, pattern: RegExp): boolean {
  if (typeof value === "string") return pattern.test(value);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, inner]) => pattern.test(key) || textIn(inner, pattern),
  );
}

async function referencesOf(
  db: ScopedDb,
  id: bigint,
  slug: string,
): Promise<DataTableReferences> {
  const grants = await db.agentToolSelection.findMany({
    where: { source: "DATA_TABLE", dataTableId: id },
    select: { agent: { select: { id: true, name: true } } },
    orderBy: { agent: { name: "asc" } },
  });
  const agents = await db.agent.findMany({
    select: { id: true, name: true, systemPrompt: true, settings: true },
    orderBy: { name: "asc" },
  });
  // A slug is letters, digits and underscores, so the names need no escaping.
  const named = new RegExp(
    `(?<![A-Za-z0-9_])(?:${dataTableToolNames(slug).join("|")})(?![A-Za-z0-9_])`,
  );
  return {
    agents: grants.map(({ agent }) => ({
      id: String(agent.id),
      name: agent.name,
    })),
    mentions: agents
      .filter((a) => named.test(a.systemPrompt) || textIn(a.settings, named))
      .map((a) => ({ id: String(a.id), name: a.name })),
  };
}

export async function dataTableReferences(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<DataTableReferences> {
  return runScopedOn(base, ctx, async (db) => {
    const table = await db.dataTable.findUnique({
      where: { id },
      select: { slug: true },
    });
    if (!table) throw tableNotFound();
    return referencesOf(db, id, table.slug);
  });
}

export async function deleteDataTable(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  // The agents the caller was shown and agrees to leave without the table.
  options: { confirmInUse?: bigint[] } = {},
): Promise<{ rows: number; references: DataTableReferences }> {
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      // NOTE: the namespace first, as in every delete of a tool's row: an import resolving its
      // grants holds it, and a delete committing in between would fail the whole import.
      await lockToolNames(db);
      const current = await lockTable(db, id);
      const references = await referencesOf(db, id, current.slug);
      // Nobody is granted it from here to the delete: every write of grants takes the same namespace.
      const shown = new Set((options.confirmInUse ?? []).map(String));
      if (references.agents.some((a) => !shown.has(a.id))) {
        const agents = references.agents.map((a) => a.name).join(", ");
        const refusal = new AppError(
          `These agents look this table up: ${agents}. Nothing was deleted. Confirm to delete it anyway.`,
          409,
          "errors.dataTableInUse",
          { agents },
          "confirmInUse",
        );
        refusal.agents = references.agents;
        throw refusal;
      }
      const rows = await db.dataTableRow.count({ where: { dataTableId: id } });
      await db.dataTable.delete({ where: { id } });
      await auditMutation(db, ctx, {
        action: "data_table.delete",
        target: `data_table:${id}`,
        before: { ...auditProjection(current), rowCount: rows },
      });
      return { rows, references };
    }),
  );
}
