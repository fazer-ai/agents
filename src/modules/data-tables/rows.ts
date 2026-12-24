import { z } from "zod";
import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import {
  AppError,
  ConflictError,
  quotingReason,
  TenantTargetRequiredError,
  type TranslatedParam,
} from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import {
  runScopedOn,
  SCOPED_SNAPSHOT_TX_OPTIONS,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import {
  type Cell,
  type CellResult,
  type ColumnType,
  type DataTableColumn,
  dateSpellings,
  foldText,
  numberSpellings,
  parseCell,
  type RowData,
  readColumns,
  readRowData,
  rowValues,
  wrongKind,
} from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";
import {
  assertTableFits,
  assertTenantRowsFit,
  bumpRevision,
  insertRows,
  lockTable,
  lockTenantData,
  orBusy,
  replaceRowData,
  tableNotFound,
} from "./store";
import { sameData } from "./structure";

// The rows of a data table, read and written by an operator. A caller names a cell by its column's
// NAME; the store keys it by the column's id. A write is whole or nothing.

export interface DataTableRowDto {
  id: string;
  values: Record<string, Cell | null>;
  // Sent back to edit the row, so an edit never overwrites one made meanwhile.
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredRow {
  id: bigint;
  data: unknown;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const ROW_SELECT = {
  id: true,
  data: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDto(columns: DataTableColumn[], r: StoredRow): DataTableRowDto {
  return {
    id: String(r.id),
    values: rowValues(columns, readRowData(r.data)),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function invalidCell(
  row: number | null,
  column: string,
  problem: TranslatedParam,
): never {
  throw quotingReason(
    row === null
      ? new AppError(
          `Column "${column}": ${problem.message}.`,
          422,
          "errors.dataTableInvalidCell",
          { column, reason: problem.message },
          "values",
        )
      : new AppError(
          `Row ${row}, column "${column}": ${problem.message}.`,
          422,
          "errors.dataTableInvalidCellAt",
          { row, column, reason: problem.message },
          "values",
        ),
    problem,
  );
}

// What the keys of `values` are. By name, whoever writes sees the names as they are now. By id, a
// form opened before a column was renamed, or replaced by another of its name, still writes to the
// column it showed.
export const ROW_KEYS = ["name", "id"] as const;
export type RowKeys = (typeof ROW_KEYS)[number];

function unknownColumn(
  columns: DataTableColumn[],
  keys: RowKeys,
  key: string,
): AppError {
  if (keys === "name") {
    const names = columns.map((c) => c.name).join(", ");
    return new AppError(
      `The table has no column "${key}". Its columns: ${names}.`,
      422,
      "errors.dataTableUnknownColumn",
      { column: key, columns: names },
      "values",
    );
  }
  const ids = columns.map((c) => `${c.name} (${c.id})`).join(", ");
  return new AppError(
    `The table has no column with the id "${key}"; it may have been removed. Its columns: ${ids}. Nothing was saved.`,
    422,
    "errors.dataTableUnknownColumnId",
    { id: key, columns: ids },
    "values",
  );
}

// By id the value was typed for the column as it was read. Text typed for a text column that became a
// number since would otherwise be read as one: "1.234" as 1.234.
function parseTyped(column: DataTableColumn, raw: unknown): CellResult {
  if (typeof raw !== "string" || raw.trim() === "") {
    return parseCell(column, raw);
  }
  if (column.type === "number") return wrongKind("number");
  if (column.type === "boolean") return wrongKind("boolean");
  return parseCell(column, raw);
}

// `values` over `current`: a column not named keeps its cell, `null` or an empty text clears it.
export function applyValues(
  columns: DataTableColumn[],
  current: RowData,
  values: Record<string, unknown>,
  row: number | null,
  keys: RowKeys = "name",
): RowData {
  const keyOf = (s: string) => (keys === "id" ? s : foldText(s));
  const byKey = new Map(columns.map((c) => [keyOf(c[keys]), c]));
  const next: RowData = { ...current };
  for (const [key, raw] of Object.entries(values)) {
    const column = byKey.get(keyOf(key));
    if (!column) throw unknownColumn(columns, keys, key);
    const read =
      keys === "id" ? parseTyped(column, raw) : parseCell(column, raw);
    if (!read.ok) invalidCell(row, column.name, read.problem);
    if (read.value === null) delete next[column.id];
    else next[column.id] = read.value;
  }
  for (const c of columns) {
    if (!c.required || next[c.id] !== undefined) continue;
    if (row === null) {
      throw new AppError(
        `Column "${c.name}" is required.`,
        422,
        "errors.dataTableCellRequired",
        { column: c.name },
        "values",
      );
    }
    throw new AppError(
      `Row ${row}: column "${c.name}" is required.`,
      422,
      "errors.dataTableCellRequiredAt",
      { row, column: c.name },
      "values",
    );
  }
  return next;
}

// Checked as an object and handed on as it came: a record schema rebuilds the map, and a key named
// `__proto__` would vanish instead of being refused as an unknown column.
const valuesSchema = z.custom<Record<string, unknown>>(
  (v) => typeof v === "object" && v !== null && !Array.isArray(v),
);

export interface RowListQuery {
  limit?: number;
  offset?: number;
  // Rows with this text in any cell, whatever the case or the accents.
  search?: string;
  // A column's name. Without it, the order the rows were created in.
  orderBy?: string;
  descending?: boolean;
}

export interface RowPage {
  rows: DataTableRowDto[];
  total: number;
  matched: number;
  revision: number;
}

// The expression a column sorts and compares by.
export function cellSql(column: DataTableColumn): Prisma.Sql {
  switch (column.type) {
    case "number":
      return Prisma.sql`("data"->>${column.id})::numeric`;
    case "text":
    case "option":
      return Prisma.sql`("search"->>${column.id})`;
    default:
      return Prisma.sql`("data"->>${column.id})`;
  }
}

// Every order ends in the row's id, so equal cells never trade places between two pages.
export function orderSql(
  column: DataTableColumn | undefined,
  descending: boolean,
): Prisma.Sql {
  if (!column) return descending ? Prisma.sql`"id" DESC` : Prisma.sql`"id" ASC`;
  const cell = cellSql(column);
  return descending
    ? Prisma.sql`${cell} DESC NULLS LAST, "id" ASC`
    : Prisma.sql`${cell} ASC NULLS LAST, "id" ASC`;
}

// A yes or no cell by what the console shows and what the APIs answer, folded.
const SHOWN_BOOLEANS = new Map([
  ["true", "true"],
  ["yes", "true"],
  ["sim", "true"],
  ["false", "false"],
  ["no", "false"],
  ["nao", "false"],
]);

function searchSql(
  columns: DataTableColumn[],
  search: string | undefined,
): Prisma.Sql {
  const folded = foldText(search ?? "");
  if (folded === "") return Prisma.sql`true`;
  // A number and a date are shown the way the reader's language writes them, and stored one way.
  const shownAs = (type: ColumnType, spellings: string[]) => {
    const ids = columns.filter((c) => c.type === type).map((c) => c.id);
    if (ids.length === 0 || spellings.length === 0) return Prisma.sql`false`;
    return Prisma.sql`EXISTS (
      SELECT 1 FROM jsonb_each_text("data") d, unnest(${spellings}::text[]) t(stored)
       WHERE d.key = ANY(${ids}::text[]) AND strpos(d.value, t.stored) > 0)`;
  };
  // Whole words only: a part of one is in too many other texts to mean the answer.
  const booleans = columns.filter((c) => c.type === "boolean").map((c) => c.id);
  const answer = SHOWN_BOOLEANS.get(folded);
  const answered =
    answer === undefined || booleans.length === 0
      ? Prisma.sql`false`
      : Prisma.sql`EXISTS (
      SELECT 1 FROM jsonb_each_text("data") d
       WHERE d.key = ANY(${booleans}::text[]) AND d.value = ${answer})`;
  return Prisma.sql`(
    EXISTS (SELECT 1 FROM jsonb_each_text("search") s WHERE strpos(s.value, ${folded}) > 0)
    OR EXISTS (SELECT 1 FROM jsonb_each("data") d
                WHERE jsonb_typeof(d.value) <> 'boolean'
                  AND strpos(d.value #>> '{}', ${folded}) > 0)
    OR ${answered}
    OR ${shownAs("number", numberSpellings(folded))}
    OR ${shownAs("date", dateSpellings(folded))})`;
}

function pageBounds(query: RowListQuery): { limit: number; offset: number } {
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  const max = DATA_TABLE_LIMITS.rowsPerPage;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new AppError(
      `limit must be a whole number from 1 to ${max}`,
      400,
      "errors.dataTableBadLimit",
      { max },
      "limit",
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new AppError(
      "offset must be a whole number of 0 or more",
      400,
      "errors.dataTableBadOffset",
      undefined,
      "offset",
    );
  }
  return { limit, offset: Math.min(offset, DATA_TABLE_LIMITS.rows) };
}

export async function listDataTableRows(
  ctx: TenantContext,
  tableId: bigint,
  query: RowListQuery = {},
  base: PrismaClient = basePrisma,
): Promise<RowPage> {
  const { limit, offset } = pageBounds(query);
  return runScopedOn(
    base,
    ctx,
    async (db) => {
      const table = await db.dataTable.findUnique({
        where: { id: tableId },
        select: { columns: true, revision: true },
      });
      if (!table) throw tableNotFound();
      const columns = readColumns(table.columns);
      const order =
        query.orderBy === undefined
          ? undefined
          : columns.find(
              (c) => foldText(c.name) === foldText(query.orderBy ?? ""),
            );
      if (query.orderBy !== undefined && !order) {
        const names = columns.map((c) => c.name).join(", ");
        throw new AppError(
          `The table has no column "${query.orderBy}". Its columns: ${names}.`,
          400,
          "errors.dataTableUnknownColumn",
          { column: query.orderBy, columns: names },
          "orderBy",
        );
      }
      const where = Prisma.sql`"data_table_id" = ${tableId} AND ${searchSql(columns, query.search)}`;
      const [count] = await db.$queryRaw<{ total: number; matched: number }[]>`
        SELECT count(*)::int AS total,
               (count(*) FILTER (WHERE ${searchSql(columns, query.search)}))::int AS matched
          FROM "data_table_rows" WHERE "data_table_id" = ${tableId}`;
      const rows = await db.$queryRaw<StoredRow[]>`
        SELECT "id", "data", "version",
               "created_at" AS "createdAt", "updated_at" AS "updatedAt"
          FROM "data_table_rows" WHERE ${where}
         ORDER BY ${orderSql(order, query.descending === true)}
         LIMIT ${limit} OFFSET ${offset}`;
      return {
        rows: rows.map((r) => toDto(columns, r)),
        total: count?.total ?? 0,
        matched: count?.matched ?? 0,
        revision: table.revision,
      };
    },
    // One snapshot, so the totals and the page describe the same rows.
    SCOPED_SNAPSHOT_TX_OPTIONS,
  );
}

function assertBatch(count: number, field: "rows" | "ids"): void {
  const max = DATA_TABLE_LIMITS.rowsPerWrite;
  if (count >= 1 && count <= max) return;
  throw new AppError(
    `Send from 1 to ${max} rows at a time; this has ${count}.`,
    422,
    "errors.dataTableBatchSize",
    { max, count },
    field,
  );
}

export async function createDataTableRows(
  ctx: TenantContext,
  tableId: bigint,
  input: unknown,
  base: PrismaClient = basePrisma,
  opts: { keys?: RowKeys } = {},
): Promise<DataTableRowDto[]> {
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  const tenantId = ctx.tenantId;
  const rows = parseInput(z.array(valuesSchema), input, "rows");
  assertBatch(rows.length, "rows");
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      await lockTenantData(db);
      const table = await lockTable(db, tableId);
      const data = rows.map((values, i) =>
        applyValues(
          table.parsed,
          {},
          values,
          rows.length > 1 ? i + 1 : null,
          opts.keys,
        ),
      );
      const ids = await insertRows(db, tenantId, tableId, table.parsed, data);
      await assertTableFits(db, tableId);
      await assertTenantRowsFit(db);
      await bumpRevision(db, tableId);
      await auditMutation(db, ctx, {
        action: "data_table.rows_create",
        target: `data_table:${tableId}`,
        after: { table: table.name, rows: ids.length },
      });
      return readRows(db, table.parsed, ids);
    }),
  );
}

async function readRows(
  db: ScopedDb,
  columns: DataTableColumn[],
  ids: bigint[],
): Promise<DataTableRowDto[]> {
  const rows = await db.dataTableRow.findMany({
    where: { id: { in: ids } },
    select: ROW_SELECT,
    orderBy: { id: "asc" },
  });
  return rows.map((r) => toDto(columns, r));
}

export const rowUpdateSchema = z
  .object({
    version: z.number().int(),
    values: valuesSchema,
    keys: z.enum(ROW_KEYS).optional(),
  })
  .strict();
export type DataTableRowUpdate = z.infer<typeof rowUpdateSchema>;

export async function updateDataTableRow(
  ctx: TenantContext,
  tableId: bigint,
  rowId: bigint,
  input: DataTableRowUpdate,
  base: PrismaClient = basePrisma,
): Promise<DataTableRowDto> {
  const { version, values, keys } = parseInput(rowUpdateSchema, input);
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      const table = await lockTable(db, tableId);
      const current = await db.dataTableRow.findFirst({
        where: { id: rowId, dataTableId: tableId },
        select: ROW_SELECT,
      });
      if (!current) throw rowNotFound();
      if (current.version !== version) {
        throw new ConflictError(
          "this row changed since you opened it; reload and apply your change again",
          "errors.dataTableRowMoved",
          "version",
        );
      }
      const before = readRowData(current.data);
      const next = applyValues(table.parsed, before, values, null, keys);
      if (sameData(before, next)) return toDto(table.parsed, current);
      await replaceRowData(db, tableId, table.parsed, new Map([[rowId, next]]));
      await assertTableFits(db, tableId);
      await bumpRevision(db, tableId);
      await auditMutation(db, ctx, {
        action: "data_table.rows_update",
        target: `data_table:${tableId}`,
        after: {
          table: table.name,
          row: String(rowId),
          // Which cells moved and never what they hold: the trail outlives the data.
          columns: table.parsed
            .filter((c) => before[c.id] !== next[c.id])
            .map((c) => c.name),
        },
      });
      const [row] = await readRows(db, table.parsed, [rowId]);
      if (!row) throw rowNotFound();
      return row;
    }),
  );
}

function rowNotFound(): AppError {
  return new AppError(
    "row not found in this table",
    404,
    "errors.dataTableRowNotFound",
  );
}

// Whole or nothing: one id that is not a row of this table refuses the batch.
export async function deleteDataTableRows(
  ctx: TenantContext,
  tableId: bigint,
  ids: bigint[],
  base: PrismaClient = basePrisma,
): Promise<{ deleted: number }> {
  const unique = [...new Set(ids)];
  assertBatch(unique.length, "ids");
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      const table = await lockTable(db, tableId);
      const { count } = await db.dataTableRow.deleteMany({
        where: { dataTableId: tableId, id: { in: unique } },
      });
      if (count !== unique.length) throw rowNotFound();
      await bumpRevision(db, tableId);
      await auditMutation(db, ctx, {
        action: "data_table.rows_delete",
        target: `data_table:${tableId}`,
        before: { table: table.name, rows: count },
      });
      return { deleted: count };
    }),
  );
}
