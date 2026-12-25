import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { isPrismaTransactionError, postgresCodeOf } from "@/lib/pg-error";
import type { ScopedDb } from "@/lib/tenancy";
import {
  type DataTableColumn,
  type RowData,
  readColumns,
  searchOf,
} from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";

// The locks, the limits and the raw row writes every door of a data table shares.
//
// LOCK ORDER, always this way round: the tool namespace (creating a table), the tenant's data (a
// write that adds a table or a row, whose limits are counted across tables), then the table's row.

export async function lockTenantData(db: ScopedDb): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':data-tables', 0))`;
}

export const TABLE_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  columns: true,
  enabled: true,
  sensitive: true,
  schemaVersion: true,
  revision: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface TableRow {
  id: bigint;
  name: string;
  slug: string;
  description: string | null;
  columns: unknown;
  enabled: boolean;
  sensitive: boolean;
  schemaVersion: number;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

export function tableNotFound(): NotFoundError {
  return new NotFoundError("data table not found", "errors.dataTableNotFound");
}

export type LockedTable = TableRow & { parsed: DataTableColumn[] };

// The table as it is under its lock: whoever writes to the table or to its rows holds it, so the
// columns a row is read against cannot move under the write. NO KEY: a grant that names the table only
// needs it to exist, and does not wait for an edit.
export async function lockTable(
  db: ScopedDb,
  id: bigint,
): Promise<LockedTable> {
  await db.$queryRaw`SELECT 1 FROM "data_tables" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  const row = await db.dataTable.findUnique({
    where: { id },
    select: TABLE_SELECT,
  });
  if (!row) throw tableNotFound();
  return { ...row, parsed: readColumns(row.columns) };
}

// A write that waited too long for another write to the same table is refused as busy, not answered
// as a failure of ours: the wait itself ran out, what it left was too little for the work, or the
// work alone took longer than a statement may.
export async function orBusy<T>(
  work: Promise<T>,
  busy = () =>
    new ConflictError(
      "another change to this table is still running; try again in a moment",
      "errors.dataTableBusy",
    ),
): Promise<T> {
  try {
    return await work;
  } catch (e) {
    const code = postgresCodeOf(e);
    if (code === "55P03" || code === "57014" || isPrismaTransactionError(e)) {
      throw busy();
    }
    throw e;
  }
}

// Asked AFTER the write, inside its transaction, so the refusal rolls it back whole: the size that
// counts is the one the database stored, and only it knows that size.
export async function assertTableFits(
  db: ScopedDb,
  tableId: bigint,
): Promise<void> {
  const { rows: maxRows, rowBytes, tableBytes } = DATA_TABLE_LIMITS;
  const [size] = await db.$queryRaw<
    { rows: number; bytes: number; widest: number }[]
  >`
    SELECT count(*)::int AS rows,
           coalesce(sum(b), 0)::int AS bytes,
           coalesce(max(b), 0)::int AS widest
      FROM (SELECT octet_length("data"::text) AS b
              FROM "data_table_rows" WHERE "data_table_id" = ${tableId}) s`;
  if (!size) return;
  if (size.rows > maxRows) {
    throw new AppError(
      `The table would have ${size.rows} rows and the limit is ${maxRows}. Nothing was saved.`,
      409,
      "errors.dataTableTooManyRows",
      { rows: size.rows, max: maxRows },
    );
  }
  if (size.widest > rowBytes) {
    throw new AppError(
      `One row would take ${size.widest} bytes and the limit is ${rowBytes}. Nothing was saved.`,
      409,
      "errors.dataTableRowTooBig",
      { bytes: size.widest, max: rowBytes },
    );
  }
  if (size.bytes > tableBytes) {
    throw new AppError(
      `The table would take ${size.bytes} bytes and the limit is ${tableBytes}. Nothing was saved.`,
      409,
      "errors.dataTableTooBig",
      { bytes: size.bytes, max: tableBytes },
    );
  }
}

// Needs `lockTenantData`: two tables growing at once would otherwise each see room for itself.
export async function assertTenantRowsFit(db: ScopedDb): Promise<void> {
  const total = await db.dataTableRow.count();
  const max = DATA_TABLE_LIMITS.rowsPerTenant;
  if (total > max) {
    throw new AppError(
      `The workspace would have ${total} rows across its tables and the limit is ${max}. Nothing was saved.`,
      409,
      "errors.dataTableTenantRows",
      { rows: total, max },
    );
  }
}

export async function insertRows(
  db: ScopedDb,
  tenantId: bigint,
  tableId: bigint,
  columns: DataTableColumn[],
  rows: RowData[],
): Promise<bigint[]> {
  if (rows.length === 0) return [];
  const created = await db.$queryRaw<{ id: bigint }[]>`
    INSERT INTO "data_table_rows" ("tenant_id", "data_table_id", "data", "search", "updated_at")
    SELECT ${tenantId}, ${tableId}, v.data::jsonb, v.search::jsonb, CURRENT_TIMESTAMP
      FROM unnest(${rows.map((r) => JSON.stringify(r))}::text[],
                  ${rows.map((r) => JSON.stringify(searchOf(columns, r)))}::text[])
           WITH ORDINALITY AS v(data, search, n)
     ORDER BY v.n
    RETURNING "id"`;
  return created.map((r) => r.id).sort((a, b) => (a < b ? -1 : 1));
}

export async function replaceRowData(
  db: ScopedDb,
  tableId: bigint,
  columns: DataTableColumn[],
  changed: Map<bigint, RowData>,
): Promise<void> {
  if (changed.size === 0) return;
  const rows = [...changed];
  await db.$executeRaw`
    UPDATE "data_table_rows" r
       SET "data" = v.data::jsonb, "search" = v.search::jsonb,
           "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
      FROM unnest(${rows.map(([id]) => String(id))}::bigint[],
                  ${rows.map(([, d]) => JSON.stringify(d))}::text[],
                  ${rows.map(([, d]) => JSON.stringify(searchOf(columns, d)))}::text[])
           AS v(id, data, search)
     WHERE r."id" = v.id AND r."data_table_id" = ${tableId}`;
}

export async function bumpRevision(
  db: ScopedDb,
  tableId: bigint,
): Promise<number> {
  const row = await db.dataTable.update({
    where: { id: tableId },
    data: { revision: { increment: 1 } },
    select: { revision: true },
  });
  return row.revision;
}
