import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import {
  AppError,
  ConflictError,
  phrase,
  quotingReason,
  reasonList,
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
  type DataTableColumn,
  foldText,
  type RowData,
  readColumns,
  readRowData,
  rowValues,
} from "./columns";
import {
  CSV_DATE_ORDERS,
  CSV_DECIMALS,
  CSV_DELIMITERS,
  type CsvDateOrder,
  type CsvDecimal,
  type CsvDelimiter,
  type CsvRecord,
  detectDelimiter,
  parseCsv,
  writeCsv,
} from "./csv";
import {
  CSV_MODES,
  type CsvPlan,
  type CsvProblem,
  type CsvReadHeader,
  planCsv,
} from "./csv-plan";
import { DATA_TABLE_LIMITS, DATA_TABLE_VERSION_RANGE } from "./limits";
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

// A table in and out as CSV. The import is whole or nothing: one line that cannot be read refuses
// the file, and the preview is the import itself, run to the end and rolled back by its caller.

export const csvImportSchema = z
  .object({
    csv: z.string(),
    mode: z.enum(CSV_MODES),
    // The column that says which row a line is about. Required by `update`.
    keyColumn: z.string().optional(),
    delimiter: z.enum(CSV_DELIMITERS).optional(),
    decimal: z.enum(CSV_DECIMALS).optional(),
    dates: z.enum(CSV_DATE_ORDERS).optional(),
    mapping: z
      .array(
        z
          .object({ header: z.string(), column: z.string().nullable() })
          .strict(),
      )
      .optional(),
    // The revision the preview answered with. Required to replace.
    revision: z
      .number()
      .int()
      .min(DATA_TABLE_VERSION_RANGE.min)
      .max(DATA_TABLE_VERSION_RANGE.max)
      .optional(),
  })
  .strict();
export type CsvImport = z.infer<typeof csvImportSchema>;

export interface CsvImportReport {
  revision: number;
  delimiter: CsvDelimiter;
  decimal: CsvDecimal | null;
  dates: CsvDateOrder | null;
  headers: CsvReadHeader[];
  // Lines of data in the file.
  lines: number;
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
  unguarded: number;
  sample: { line: number; values: Record<string, Cell | null> }[];
  // The ones the file was read against, which a form opened earlier may not know.
  columns: DataTableColumn[];
}

// The first problems a refused import names. The preview has more of them, one by one.
const PROBLEMS_NAMED = 3;

function problemAt({ line, column, problem }: CsvProblem): TranslatedParam {
  return column === null
    ? phrase("errors.dataTableCsvLine", `line ${line}: ${problem.message}`, {
        line,
        reason: problem,
      })
    : phrase(
        "errors.dataTableCsvCell",
        `line ${line}, "${column}": ${problem.message}`,
        { line, column, reason: problem },
      );
}

export class CsvProblemsError extends AppError {
  constructor(
    readonly report: CsvImportReport,
    readonly problems: CsvProblem[],
    readonly problemCount: number,
  ) {
    const reason = reasonList(problems.slice(0, PROBLEMS_NAMED).map(problemAt));
    super(
      `The file has problems (${problemCount}) and nothing was imported: ${reason.message}. Preview it to see each one.`,
      422,
      "errors.dataTableCsvProblems",
      { count: problemCount, reason: reason.message },
      "csv",
    );
    quotingReason(this, reason);
  }
}

function refuseFile(reason: TranslatedParam): never {
  const error = new AppError(
    `The file cannot be read: ${reason.message}.`,
    422,
    "errors.dataTableCsvUnreadable",
    { reason: reason.message },
    "csv",
  );
  error.translatedParams = { reason };
  throw error;
}

function readFile(csv: string, asked: CsvDelimiter | undefined) {
  const bytes = Buffer.byteLength(csv);
  const max = DATA_TABLE_LIMITS.csvBytes;
  if (bytes > max) {
    refuseFile(
      phrase(
        "errors.dataTableCsvTooBig",
        `it has ${bytes} bytes and the limit is ${max}`,
        { bytes, max },
      ),
    );
  }
  const delimiter = asked ?? detectDelimiter(csv);
  const read = parseCsv(csv, delimiter);
  if ("unclosedAt" in read) {
    refuseFile(
      phrase(
        "errors.dataTableCsvUnclosed",
        `the quote opened on line ${read.unclosedAt} never closes`,
        { line: read.unclosedAt },
      ),
    );
  }
  const lines = read.records.length - 1;
  if (lines < 1) {
    refuseFile(
      phrase(
        "errors.dataTableCsvEmpty",
        "it needs a line with the column names and at least one row under it",
      ),
    );
  }
  if (lines > DATA_TABLE_LIMITS.rows) {
    refuseFile(
      phrase(
        "errors.dataTableCsvTooManyRows",
        `it has ${lines} rows and a table holds ${DATA_TABLE_LIMITS.rows}`,
        { rows: lines, max: DATA_TABLE_LIMITS.rows },
      ),
    );
  }
  return { delimiter, records: read.records, lines };
}

function keyColumnOf(
  columns: DataTableColumn[],
  input: CsvImport,
): DataTableColumn | null {
  if (input.mode !== "update") return null;
  const wanted = foldText(input.keyColumn ?? "");
  const column = columns.find((c) => foldText(c.name) === wanted);
  if (!column || column.type === "boolean") {
    throw new AppError(
      "To update rows, name the column that identifies each one. A yes or no column cannot.",
      422,
      "errors.dataTableCsvKeyColumn",
      undefined,
      "keyColumn",
    );
  }
  return column;
}

async function readTableRows(db: ScopedDb, dataTableId: bigint) {
  const rows = await db.dataTableRow.findMany({
    where: { dataTableId },
    select: { id: true, data: true },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => ({ id: r.id, data: readRowData(r.data) }));
}

async function runImport(
  ctx: TenantContext,
  tableId: bigint,
  raw: CsvImport,
  base: PrismaClient,
  preview: boolean,
): Promise<CsvImportReport> {
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  const tenantId = ctx.tenantId;
  const input = parseInput(csvImportSchema, raw);
  if (input.mode === "replace" && input.revision === undefined && !preview) {
    throw new AppError(
      "to replace the rows, send the revision the preview answered with",
      422,
      "errors.dataTableCsvRevisionMissing",
      undefined,
      "revision",
    );
  }
  const file = readFile(input.csv, input.delimiter);
  return orBusy(
    runScopedOn(base, ctx, async (db) => {
      await lockTenantData(db);
      const table = await lockTable(db, tableId);
      if (input.revision !== undefined && input.revision !== table.revision) {
        throw new ConflictError(
          "the table changed since the preview; preview the file again",
          "errors.dataTableCsvMoved",
          "revision",
        );
      }
      const before = await readTableRows(db, tableId);
      const plan = planCsv({
        columns: table.parsed,
        rows: before,
        records: file.records,
        key: keyColumnOf(table.parsed, input),
        mapping: input.mapping ?? [],
        decimal: input.decimal ?? null,
        dates: input.dates ?? null,
      });
      const report = reportOf(plan, file, table.parsed, {
        revision: table.revision,
        removed: input.mode === "replace" ? before.length : 0,
      });
      if (plan.problemCount > 0) {
        throw new CsvProblemsError(report, plan.problems, plan.problemCount);
      }
      if (report.created + report.updated + report.removed === 0) return report;

      if (report.removed > 0) {
        await db.dataTableRow.deleteMany({ where: { dataTableId: tableId } });
      }
      await replaceRowData(db, tableId, table.parsed, plan.updates);
      await insertRows(db, tenantId, tableId, table.parsed, plan.inserts);
      await assertTableFits(db, tableId);
      await assertTenantRowsFit(db);
      const revision = await bumpRevision(db, tableId);
      await auditMutation(db, ctx, {
        action: "data_table.rows_import",
        target: `data_table:${tableId}`,
        after: {
          table: table.name,
          mode: input.mode,
          created: report.created,
          updated: report.updated,
          removed: report.removed,
        },
      });
      // A preview answers with the revision the import has to find.
      return preview ? report : { ...report, revision };
    }),
  );
}

export function importDataTableCsv(
  ctx: TenantContext,
  tableId: bigint,
  input: CsvImport,
  base: PrismaClient = basePrisma,
): Promise<CsvImportReport> {
  return runImport(ctx, tableId, input, base, false);
}

function reportOf(
  plan: CsvPlan,
  file: { delimiter: CsvDelimiter; records: CsvRecord[]; lines: number },
  columns: DataTableColumn[],
  table: { revision: number; removed: number },
): CsvImportReport {
  return {
    revision: table.revision,
    delimiter: file.delimiter,
    decimal: plan.decimal,
    dates: plan.dates,
    headers: plan.headers,
    lines: file.lines,
    created: plan.inserts.length,
    updated: plan.updates.size,
    unchanged: plan.unchanged,
    removed: table.removed,
    unguarded: plan.unguarded,
    sample: plan.sample.map((s) => ({
      line: s.line,
      values: rowValues(columns, s.data),
    })),
    columns,
  };
}

export interface CsvPreview extends CsvImportReport {
  // Up to 50 of them, in the order of the file.
  problems: CsvProblem[];
  problemCount: number;
}

// What the import would answer, run on a client whose transactions never commit. A problem in a line
// is part of the answer here; what refuses the file whole still throws.
export async function previewDataTableCsv(
  ctx: TenantContext,
  tableId: bigint,
  input: CsvImport,
  rolledBack: PrismaClient,
): Promise<CsvPreview> {
  try {
    const report = await runImport(ctx, tableId, input, rolledBack, true);
    return { ...report, problems: [], problemCount: 0 };
  } catch (e) {
    if (!(e instanceof CsvProblemsError)) throw e;
    return {
      ...e.report,
      problems: e.problems,
      problemCount: e.problemCount,
    };
  }
}

const csvExportSchema = z
  .object({
    delimiter: z.enum(CSV_DELIMITERS).optional(),
    decimal: z.enum(CSV_DECIMALS).optional(),
  })
  .strict();
export type CsvExportOptions = z.infer<typeof csvExportSchema>;

export async function exportDataTableCsv(
  ctx: TenantContext,
  tableId: bigint,
  options: CsvExportOptions = {},
  base: PrismaClient = basePrisma,
): Promise<{ fileName: string; rows: number; csv: string }> {
  const { delimiter, decimal } = parseInput(csvExportSchema, options);
  return runScopedOn(
    base,
    ctx,
    async (db) => {
      const table = await db.dataTable.findUnique({
        where: { id: tableId },
        select: { slug: true, columns: true },
      });
      if (!table) throw tableNotFound();
      const rows = await readTableRows(db, tableId);
      const data: RowData[] = rows.map((r) => r.data);
      return {
        fileName: `${table.slug}.csv`,
        rows: data.length,
        csv: writeCsv(
          readColumns(table.columns),
          data,
          delimiter ?? ",",
          decimal ?? ".",
        ),
      };
    },
    // One snapshot, so the header and the rows are of the same table.
    SCOPED_SNAPSHOT_TX_OPTIONS,
  );
}
