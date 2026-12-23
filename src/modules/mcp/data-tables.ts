import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  createDataTableRows,
  deleteDataTableRows,
  listDataTableRows,
  updateDataTableRow,
} from "@/modules/data-tables/rows";
import {
  createDataTable,
  type DataTableCreate,
  type DataTableUpdate,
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

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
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
  const { dry_run: _, ...input } = args;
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
      { ...patch, confirmDataLoss: args.confirm_data_loss },
      base,
    ),
  }));
}

export async function dataTableDelete(
  principal: VerifiedToken,
  args: { table_id: string } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return write(principal, args, deps, async (ctx, base) => {
    const { name } = await getDataTable(ctx, id, base);
    const { rows } = await deleteDataTable(ctx, id, base);
    return { target: `data_table:${id}`, name, rowsDeleted: rows };
  });
}

export async function dataTableRowsAdd(
  principal: VerifiedToken,
  args: { table_id: string; rows: unknown[] } & Args,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const id = parseMcpId(args.table_id, "table_id");
  if (typeof id !== "bigint") return id;
  return write(principal, args, deps, async (ctx, base) => ({
    rows: await createDataTableRows(ctx, id, args.rows, base),
  }));
}

export async function dataTableRowUpdate(
  principal: VerifiedToken,
  args: {
    table_id: string;
    row_id: string;
    version: number;
    values: Record<string, unknown>;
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
      { version: args.version, values: args.values },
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
