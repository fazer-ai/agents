import { z } from "zod";
import type { Prisma } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import type { ScopedDb, TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { toolNamesHeld } from "@/modules/tool-definitions/namespace";
import {
  type Cell,
  type DataTableColumn,
  foldText,
  parseCell,
  type RowData,
  readColumns,
  readRowData,
} from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";
import {
  assertTablesFit,
  auditProjection,
  parseTableDescription,
  parseTableName,
} from "./service";
import {
  dataTableToolNames,
  isDataTableSlug,
  slugUsesBuiltInName,
} from "./slug";
import {
  assertTableFits,
  assertTenantRowsFit,
  insertRows,
  lockTenantData,
  TABLE_SELECT,
} from "./store";
import { columnInputSchema, normalizeColumns } from "./structure";

// The data tables an exported agent carries. The columns always travel; the rows only when asked, as
// arrays in the order of the columns.

export const bundledDataTableSchema = z.object({
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable().optional(),
  // Loose where a newer release may write more: what this one cannot store is refused per table.
  columns: z.array(
    columnInputSchema.omit({ id: true }).extend({ type: z.string() }).strip(),
  ),
  enabled: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  rows: z.array(z.array(z.unknown())).optional(),
});
export type BundledDataTable = z.infer<typeof bundledDataTableSchema>;

export async function bundleDataTables(
  db: ScopedDb,
  ids: bigint[],
  withRows: boolean,
): Promise<BundledDataTable[]> {
  if (ids.length === 0) return [];
  const tables = await db.dataTable.findMany({
    where: { id: { in: ids } },
    orderBy: { slug: "asc" },
  });
  const rowsOf = new Map<bigint, RowData[]>();
  if (withRows) {
    const { bundleRows, bundleBytes } = DATA_TABLE_LIMITS;
    const [size] = await db.$queryRaw<{ rows: number; bytes: number }[]>`
      SELECT count(*)::int AS rows,
             coalesce(sum(octet_length("data"::text)), 0)::int AS bytes
        FROM "data_table_rows" WHERE "data_table_id" = ANY(${ids})`;
    if (size && (size.rows > bundleRows || size.bytes > bundleBytes)) {
      throw new AppError(
        `The tables of this agent hold ${size.rows} rows and ${size.bytes} bytes, and a file carries up to ${bundleRows} rows and ${bundleBytes} bytes. Export without the rows and take them in CSV.`,
        409,
        "errors.agentExportTableRows",
        {
          rows: size.rows,
          bytes: size.bytes,
          maxRows: bundleRows,
          maxBytes: bundleBytes,
        },
      );
    }
    const rows = await db.dataTableRow.findMany({
      where: { dataTableId: { in: ids } },
      select: { dataTableId: true, data: true },
      orderBy: { id: "asc" },
    });
    for (const r of rows) {
      const list = rowsOf.get(r.dataTableId) ?? [];
      list.push(readRowData(r.data));
      rowsOf.set(r.dataTableId, list);
    }
  }
  return tables.map((t) => {
    const columns = readColumns(t.columns);
    return {
      name: t.name,
      slug: t.slug,
      description: t.description,
      columns: columns.map(({ id: _, ...c }) => c),
      enabled: t.enabled,
      sensitive: t.sensitive,
      ...(withRows
        ? {
            rows: (rowsOf.get(t.id) ?? []).map((data) =>
              columns.map((c): Cell | null => data[c.id] ?? null),
            ),
          }
        : {}),
    };
  });
}

export type BundledTableOutcome =
  // A table with this slug and every column the bundle's has is here: it is granted as it is.
  | { kind: "reused"; differs: string[]; notSensitive: boolean }
  // The slug is here with other columns: nothing is granted.
  | { kind: "incompatible"; columns: string[] }
  | { kind: "toolTaken"; tool: string }
  | { kind: "invalid"; reason: string }
  | { kind: "created"; name: string; rowsRefused: string | null };

function readRows(columns: DataTableColumn[], raw: unknown[][]): RowData[] {
  return raw.map((cells, i) => {
    const data: RowData = {};
    columns.forEach((column, c) => {
      const read = parseCell(column, cells[c]);
      const why = !read.ok
        ? read.problem.message
        : read.value === null && column.required
          ? "it is required"
          : null;
      if (why !== null) {
        throw new AppError(
          `row ${i + 1}, column "${column.name}": ${why}.`,
          422,
        );
      }
      if (read.ok && read.value !== null) data[column.id] = read.value;
    });
    return data;
  });
}

// The rows of a table just created, all of them or none. Returns why none.
async function fillTable(
  db: ScopedDb,
  tenantId: bigint,
  tableId: bigint,
  columns: DataTableColumn[],
  raw: unknown[][],
): Promise<string | null> {
  try {
    await insertRows(db, tenantId, tableId, columns, readRows(columns, raw));
    await assertTableFits(db, tableId);
    await assertTenantRowsFit(db);
    return null;
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    await db.dataTableRow.deleteMany({ where: { dataTableId: tableId } });
    return e.message;
  }
}

function reuse(
  stored: DataTableColumn[],
  table: BundledDataTable,
  sensitive: boolean,
): BundledTableOutcome {
  const byName = new Map(stored.map((c) => [foldText(c.name), c]));
  const unfit: string[] = [];
  const differs: string[] = [];
  for (const wanted of table.columns) {
    const key = foldText(wanted.name);
    const here = byName.get(key);
    byName.delete(key);
    if (!here || here.type !== wanted.type) {
      unfit.push(wanted.name);
    } else if (
      here.required !== (wanted.required ?? false) ||
      here.agentVisible !== (wanted.agentVisible ?? true) ||
      here.options.join("\n") !== (wanted.options ?? []).join("\n")
    ) {
      differs.push(here.name);
    }
  }
  if (unfit.length > 0) return { kind: "incompatible", columns: unfit };
  return {
    kind: "reused",
    differs: [...differs, ...[...byName.values()].map((c) => c.name)],
    notSensitive: table.sensitive === true && !sensitive,
  };
}

async function freeName(db: ScopedDb, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : ` (${n})`;
    const tried = `${trimTo(name, DATA_TABLE_LIMITS.nameChars - suffix.length)}${suffix}`;
    const taken = await db.dataTable.findFirst({
      where: { name: tried },
      select: { id: true },
    });
    if (!taken) return tried;
  }
}

function trimTo(text: string, max: number): string {
  let out = "";
  for (const char of text) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out.trimEnd();
}

// One table of a bundle, inside the import's transaction, which holds `lockToolNames`. What cannot be
// stored is answered and never thrown: a table must not take the whole agent down with it.
export async function importBundledTable(
  db: ScopedDb,
  ctx: TenantContext,
  tenantId: bigint,
  table: BundledDataTable,
): Promise<BundledTableOutcome> {
  const here = await db.dataTable.findFirst({
    where: { slug: table.slug },
    select: { columns: true, sensitive: true },
  });
  if (here) return reuse(readColumns(here.columns), table, here.sensitive);
  if (!isDataTableSlug(table.slug)) {
    return { kind: "invalid", reason: `"${table.slug}" is not an identifier.` };
  }
  const names = dataTableToolNames(table.slug);
  const held = await toolNamesHeld(db);
  const taken = names.find((n) => held.has(n));
  if (taken !== undefined || slugUsesBuiltInName(table.slug)) {
    return { kind: "toolTaken", tool: taken ?? (names[0] as string) };
  }
  let name: string;
  let description: string | null;
  let columns: DataTableColumn[];
  await lockTenantData(db);
  try {
    name = parseTableName(table.name);
    description = parseTableDescription(table.description);
    columns = normalizeColumns(table.columns, []);
    await assertTablesFit(db, 1);
  } catch (e) {
    if (e instanceof AppError) return { kind: "invalid", reason: e.message };
    throw e;
  }
  const stored = await freeName(db, name);
  // A rename of another table to this very name takes no lock of ours, and a unique violation would
  // abort the whole import.
  const { count } = await db.dataTable.createMany({
    data: [
      {
        tenantId,
        name: stored,
        slug: table.slug,
        description,
        columns: columns as unknown as Prisma.InputJsonValue,
        enabled: table.enabled ?? true,
        sensitive: table.sensitive ?? false,
      },
    ],
    skipDuplicates: true,
  });
  const created = await db.dataTable.findFirst({
    where: { slug: table.slug },
    select: TABLE_SELECT,
  });
  if (count === 0 || !created) {
    return { kind: "invalid", reason: `another table is called "${stored}".` };
  }
  const rowsRefused =
    table.rows && table.rows.length > 0
      ? await fillTable(db, tenantId, created.id, columns, table.rows)
      : null;
  await auditMutation(db, ctx, {
    action: "data_table.create",
    target: `data_table:${created.id}`,
    after: {
      ...auditProjection(created),
      rowCount: rowsRefused === null ? (table.rows?.length ?? 0) : 0,
    },
  });
  return { kind: "created", name: stored, rowsRefused };
}
