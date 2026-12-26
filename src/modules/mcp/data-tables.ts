import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, type FileProblem } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  type CsvExportOptions,
  type CsvImport,
  CsvProblemsError,
  exportDataTableCsv,
  importDataTableCsv,
  previewDataTableCsv,
} from "@/modules/data-tables/csv-transfer";
import type { LookupArgs } from "@/modules/data-tables/lookup";
import { testLookup } from "@/modules/data-tables/lookup-run";
import {
  createDataTableRows,
  deleteDataTableRows,
  listDataTableRows,
  type RowKeys,
  updateDataTableRow,
} from "@/modules/data-tables/rows";
import {
  createDataTable,
  type DataTableCreate,
  type DataTableUpdate,
  dataTableReferences,
  deleteDataTable,
  getDataTable,
  listDataTables,
  updateDataTable,
} from "@/modules/data-tables/service";
import type { VerifiedToken } from "./oauth/tokens";
import { previewBase } from "./preview-base";
import {
  err,
  gate,
  ok,
  parseMcpId,
  readGate,
  type WriteDeps,
  type WriteResult,
} from "./write";

// The data table tools. A preview runs the same service call as the apply, in a transaction rolled
// back at the end (preview-base.ts), so it refuses exactly what the apply would.

function problemsError(problems: FileProblem[], count: number): WriteResult {
  const told = problems
    .map(
      (p) =>
        `line ${p.line}${p.column === null ? "" : `, "${p.column}"`}: ${p.problem.message}`,
    )
    .join("\n");
  return err(
    `The file has problems (${count}) and nothing was imported.\n${told}`,
  );
}

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) {
    if (e.fileProblems) {
      return problemsError(e.fileProblems.told, e.fileProblems.count);
    }
    const accept =
      e.revision !== undefined
        ? `confirm_data_loss: true and revision: ${e.revision}`
        : e.agents &&
          `confirm_in_use: [${e.agents.map((a) => `"${a.id}"`).join(", ")}]`;
    return err(
      accept
        ? `${e.message} Only with the user's agreement: ${accept}.`
        : e.message,
    );
  }
  throw e;
}

type Args = { dry_run?: boolean };

async function write(
  principal: VerifiedToken,
  args: Args,
  deps: WriteDeps,
  run: (
    ctx: TenantContext,
    base: PrismaClient,
  ) => Promise<Record<string, unknown>>,
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  try {
    if (args.dry_run !== false) {
      return ok({ dryRun: true, preview: await run(ctx, previewBase(base)) });
    }
    return ok({ dryRun: false, applied: true, ...(await run(ctx, base)) });
  } catch (e) {
    return failOf(e);
  }
}

async function read(
  principal: VerifiedToken,
  deps: WriteDeps,
  run: (
    ctx: TenantContext,
    base: PrismaClient,
  ) => Promise<Record<string, unknown>>,
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok(await run(ctx, deps.base ?? basePrisma));
  } catch (e) {
    return failOf(e);
  }
}

export function dataTableList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  return read(principal, deps, async (ctx, base) => ({
    tables: await listDataTables(ctx, base),
  }));
}

export async function dataTableGet(
  principal: VerifiedToken,
  args: { table_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return read(principal, deps, async (ctx, base) => ({
    table: await getDataTable(ctx, id, base),
    references: await dataTableReferences(ctx, id, base),
  }));
}

export interface DataTableRowsListArgs {
  table_id: string;
  limit?: number;
  offset?: number;
  search?: string;
  order_by?: string;
  descending?: boolean;
}

export async function dataTableRowsList(
  principal: VerifiedToken,
  args: DataTableRowsListArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return read(principal, deps, async (ctx, base) => ({
    ...(await listDataTableRows(
      ctx,
      id,
      {
        limit: args.limit,
        offset: args.offset,
        search: args.search,
        orderBy: args.order_by,
        descending: args.descending,
      },
      base,
    )),
  }));
}

export interface DataTableWriteArgs extends Args {
  name?: string;
  slug?: string;
  description?: string | null;
  columns?: unknown[];
  enabled?: boolean;
  sensitive?: boolean;
}

export function dataTableCreate(
  principal: VerifiedToken,
  args: DataTableWriteArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  // By name: a fleet token's call carries `tenant` too, which the service would refuse as unknown.
  const input = {
    name: args.name,
    slug: args.slug,
    description: args.description,
    columns: args.columns,
    enabled: args.enabled,
    sensitive: args.sensitive,
  };
  return write(principal, args, deps, async (ctx, base) => ({
    table: await createDataTable(ctx, input as DataTableCreate, base),
  }));
}

export async function dataTableUpdate(
  principal: VerifiedToken,
  args: DataTableWriteArgs & {
    table_id: string;
    schema_version?: number;
    confirm_data_loss?: boolean;
    revision?: number;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const patch = {
    name: args.name,
    description: args.description,
    columns: args.columns as DataTableUpdate["columns"],
    enabled: args.enabled,
    sensitive: args.sensitive,
    schemaVersion: args.schema_version,
  };
  if (Object.values(patch).every((v) => v === undefined)) {
    return err("no updatable fields provided");
  }
  return write(principal, args, deps, async (ctx, base) => ({
    table: await updateDataTable(
      ctx,
      id,
      {
        ...patch,
        confirmDataLoss: args.confirm_data_loss,
        revision: args.revision,
      },
      base,
    ),
  }));
}

export async function dataTableDelete(
  principal: VerifiedToken,
  args: { table_id: string; confirm_in_use?: string[] } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const agents: bigint[] = [];
  for (const raw of args.confirm_in_use ?? []) {
    const agent = parseMcpId(raw, "confirm_in_use");
    if (typeof agent !== "bigint") return agent;
    agents.push(agent);
  }
  return write(principal, args, deps, async (ctx, base) => {
    const { name } = await getDataTable(ctx, id, base);
    const { rows, references } = await deleteDataTable(ctx, id, base, {
      confirmInUse: agents,
    });
    return {
      target: `data_table:${id}`,
      name,
      rowsDeleted: rows,
      references,
    };
  });
}

export async function dataTableRowsAdd(
  principal: VerifiedToken,
  args: { table_id: string; rows: unknown[]; keys?: RowKeys } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return write(principal, args, deps, async (ctx, base) => ({
    rows: await createDataTableRows(ctx, id, args.rows, base, {
      keys: args.keys,
    }),
  }));
}

export async function dataTableRowUpdate(
  principal: VerifiedToken,
  args: {
    table_id: string;
    row_id: string;
    version: number;
    values: Record<string, unknown>;
    keys?: RowKeys;
  } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const rowId = parseMcpId(args.row_id, "row_id");
  if (typeof rowId !== "bigint") return rowId;
  return write(principal, args, deps, async (ctx, base) => ({
    row: await updateDataTableRow(
      ctx,
      id,
      rowId,
      { version: args.version, values: args.values, keys: args.keys },
      base,
    ),
  }));
}

export async function dataTableRowsDelete(
  principal: VerifiedToken,
  args: { table_id: string; row_ids: string[] } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const ids: bigint[] = [];
  for (const raw of args.row_ids) {
    const rowId = parseMcpId(raw, "row_ids");
    if (typeof rowId !== "bigint") return rowId;
    ids.push(rowId);
  }
  return write(principal, args, deps, (ctx, base) =>
    deleteDataTableRows(ctx, id, ids, base),
  );
}

export interface DataTableImportArgs extends Args {
  table_id: string;
  csv: string;
  mode: CsvImport["mode"];
  key_column?: string;
  delimiter?: CsvImport["delimiter"];
  decimal?: CsvImport["decimal"];
  dates?: CsvImport["dates"];
  mapping?: CsvImport["mapping"];
  revision?: number;
}

export async function dataTableImport(
  principal: VerifiedToken,
  args: DataTableImportArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const input: CsvImport = {
    csv: args.csv,
    mode: args.mode,
    keyColumn: args.key_column,
    delimiter: args.delimiter,
    decimal: args.decimal,
    dates: args.dates,
    mapping: args.mapping,
    revision: args.revision,
  };
  return write(principal, args, deps, async (ctx, base) => {
    if (args.dry_run === false) {
      const { columns: _, ...report } = await importDataTableCsv(
        ctx,
        id,
        input,
        base,
      );
      return report;
    }
    const { problems, problemCount, ...preview } = await previewDataTableCsv(
      ctx,
      id,
      input,
      base,
    );
    if (problemCount > 0) {
      throw new CsvProblemsError(preview, problems, problemCount);
    }
    const { columns: _, ...report } = preview;
    return report;
  });
}

export async function dataTableExport(
  principal: VerifiedToken,
  args: { table_id: string } & CsvExportOptions,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  const options = { delimiter: args.delimiter, decimal: args.decimal };
  return read(principal, deps, async (ctx, base) => ({
    ...(await exportDataTableCsv(ctx, id, options, base)),
  }));
}

export interface DataTableQueryArgs {
  table_id: string;
  filters?: LookupArgs["filters"];
  order_by?: string;
  descending?: boolean;
  limit?: number;
  offset?: number;
}

export async function dataTableQuery(
  principal: VerifiedToken,
  args: DataTableQueryArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return read(principal, deps, async (ctx, base) => {
    const { text: _, ...answer } = await testLookup(
      ctx,
      id,
      {
        filters: args.filters,
        orderBy: args.order_by,
        descending: args.descending,
        limit: args.limit,
        offset: args.offset,
      },
      base,
    );
    return answer;
  });
}
