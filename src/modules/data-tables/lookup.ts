import {
  AppError,
  phrase,
  quotingReason,
  type TranslatedParam,
} from "@/lib/errors";
import {
  type Cell,
  type ColumnType,
  type DataTableColumn,
  foldText,
  parseCell,
  type RowData,
  rowValues,
} from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";

// What an agent's lookup asks and reads, free of the database: the conditions checked against the
// columns, and the text the model receives. lookup-run.ts runs it.

export const LOOKUP_OPS = [
  "eq",
  "contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_empty",
] as const;
export type LookupOp = (typeof LOOKUP_OPS)[number];

export interface LookupFilter {
  column: string;
  op: LookupOp;
  // Null is no value: what a model writes when it has none.
  value?: string | null;
}

export interface LookupArgs {
  filters?: LookupFilter[];
  orderBy?: string;
  descending?: boolean;
  limit?: number;
  offset?: number;
}

const ORDERED: readonly LookupOp[] = [
  "eq",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_empty",
];
export const OPS_BY_TYPE: Record<ColumnType, readonly LookupOp[]> = {
  text: ["eq", "contains", "is_empty"],
  option: ["eq", "contains", "is_empty"],
  number: ORDERED,
  date: ORDERED,
  boolean: ["eq", "is_empty"],
};

export interface LookupCondition {
  column: DataTableColumn;
  op: LookupOp;
  // Null only for `is_empty`. Folded for a text or option column.
  value: Cell | null;
}

export interface LookupPlan {
  conditions: LookupCondition[];
  order: DataTableColumn | undefined;
  descending: boolean;
  limit: number;
  offset: number;
}

export function agentColumns(columns: DataTableColumn[]): DataTableColumn[] {
  return columns.filter((c) => c.agentVisible);
}

function unknownColumn(
  columns: DataTableColumn[],
  name: string,
  field: "filters" | "orderBy",
): AppError {
  const names = columns.map((c) => c.name).join(", ");
  return new AppError(
    `The table has no column "${name}". Its columns: ${names}.`,
    400,
    "errors.dataTableUnknownColumn",
    { column: name, columns: names },
    field,
  );
}

function badValue(column: string, problem: TranslatedParam): AppError {
  return quotingReason(
    new AppError(
      `Column "${column}": ${problem.message}.`,
      400,
      "errors.dataTableInvalidCell",
      { column, reason: problem.message },
      "filters",
    ),
    problem,
  );
}

function conditionOf(
  columns: DataTableColumn[],
  filter: LookupFilter,
): LookupCondition {
  const wanted = foldText(filter.column);
  const column = columns.find((c) => foldText(c.name) === wanted);
  if (!column) throw unknownColumn(columns, filter.column, "filters");
  const allowed = OPS_BY_TYPE[column.type];
  if (!allowed.includes(filter.op)) {
    throw new AppError(
      `Column "${column.name}" does not take "${filter.op}". It takes: ${allowed.join(", ")}.`,
      400,
      "errors.dataTableLookupOp",
      { column: column.name, op: filter.op, allowed: allowed.join(", ") },
      "filters",
    );
  }
  if (filter.op === "is_empty") return { column, op: filter.op, value: null };
  const raw = filter.value ?? "";
  if (raw.trim() === "") {
    throw badValue(
      column.name,
      phrase(
        "errors.dataTableLookupNoValue",
        "the condition needs a value; to find empty cells use is_empty",
      ),
    );
  }
  // A comma is a decimal mark to one writer and a thousands mark to another, and here nobody can be
  // asked which: the model is told to write a point.
  if (column.type === "number" && raw.includes(",")) {
    throw badValue(
      column.name,
      phrase(
        "errors.dataTableLookupComma",
        "write numbers with a point as the decimal mark and no thousands separator, like 1234.56",
      ),
    );
  }
  // A part of an option is not one of the options.
  const as =
    filter.op === "contains" ? { type: "text" as const, options: [] } : column;
  const cell = parseCell(as, raw);
  if (!cell.ok) throw badValue(column.name, cell.problem);
  const folds = column.type === "text" || column.type === "option";
  return {
    column,
    op: filter.op,
    value:
      folds && typeof cell.value === "string"
        ? foldText(cell.value)
        : cell.value,
  };
}

// The conditions against the columns this caller may see, or a refusal saying what is accepted. A
// hidden column reads exactly like one that does not exist.
export function planLookup(
  columns: DataTableColumn[],
  args: LookupArgs,
): LookupPlan {
  const filters = args.filters ?? [];
  const maxFilters = DATA_TABLE_LIMITS.lookupFilters;
  if (filters.length > maxFilters) {
    throw new AppError(
      `A lookup takes up to ${maxFilters} conditions; this has ${filters.length}.`,
      400,
      "errors.dataTableLookupFilters",
      { max: maxFilters, count: filters.length },
      "filters",
    );
  }
  const conditions = filters.map((f) => conditionOf(columns, f));
  const orderBy = args.orderBy?.trim() ? args.orderBy : undefined;
  const order =
    orderBy === undefined
      ? undefined
      : columns.find((c) => foldText(c.name) === foldText(orderBy));
  if (orderBy !== undefined && !order) {
    throw unknownColumn(columns, orderBy, "orderBy");
  }
  const limit = args.limit ?? DATA_TABLE_LIMITS.lookupRows;
  const offset = args.offset ?? 0;
  return {
    conditions,
    order,
    descending: args.descending === true,
    // Asked for too many or for none, it answers what it can: the answer says how many matched.
    limit: Math.min(
      Math.max(1, Math.trunc(limit)),
      DATA_TABLE_LIMITS.lookupRowsMax,
    ),
    offset: Math.min(Math.max(0, Math.trunc(offset)), DATA_TABLE_LIMITS.rows),
  };
}

export interface LookupAnswer {
  matched: number;
  rows: Record<string, Cell | null>[];
  nextOffset: number | null;
  revision: number;
}

// The page as far as it fits what one answer may add to the context, always in whole rows.
export function lookupAnswer(
  columns: DataTableColumn[],
  page: { matched: number; rows: RowData[]; revision: number },
  offset: number,
): LookupAnswer {
  const rows: Record<string, Cell | null>[] = [];
  let chars = 0;
  for (const data of page.rows) {
    const row = rowValues(columns, data);
    chars += JSON.stringify(row).length + 1;
    if (rows.length > 0 && chars > DATA_TABLE_LIMITS.lookupChars) break;
    rows.push(row);
  }
  const next = offset + rows.length;
  return {
    matched: page.matched,
    rows,
    nextOffset: rows.length > 0 && next < page.matched ? next : null,
    revision: page.revision,
  };
}

const NO_ROWS =
  "No row matches. The table does not have this: do not invent a value. Check the spelling or try fewer conditions, and if there is still nothing, say you could not find it.";

// What the model reads.
export function lookupText(answer: LookupAnswer): string {
  const { matched, rows, nextOffset, revision } = answer;
  const note =
    matched === 0
      ? NO_ROWS
      : rows.length === 0
        ? `There are only ${matched} matching rows; use a smaller offset.`
        : nextOffset !== null
          ? `${matched - nextOffset} more rows match. Add conditions to narrow the search, or repeat it with offset ${nextOffset}. If revision changes between pages, start again from offset 0.`
          : undefined;
  return JSON.stringify({
    matched,
    rows,
    ...(nextOffset === null ? {} : { next_offset: nextOffset }),
    revision,
    ...(note === undefined ? {} : { note }),
  });
}

const HOW =
  "Use it for the exact facts this table holds instead of guessing them. If no row matches, say so and never invent a value.";

// The tool's description. Every column the agent may see is always there; what explains a column
// (its description and its options) goes in while it fits, and what did not is counted.
export function lookupDescription(table: {
  name: string;
  description: string | null;
  columns: DataTableColumn[];
}): string {
  const about = table.description ? ` ${table.description}` : "";
  const head = `Looks up rows in the table "${table.name}".${about}\n${HOW}\nColumns:`;
  const lines = table.columns.map((c) => `- ${c.name} (${c.type})`);
  const max = DATA_TABLE_LIMITS.lookupDescriptionChars;
  const omittedLine = (n: number) =>
    `\n(${n} column details left out for length.)`;
  let room =
    max -
    head.length -
    lines.join("").length -
    lines.length -
    omittedLine(99).length;
  let omitted = 0;
  const details = table.columns.map((c) => {
    let out = "";
    for (const detail of [
      c.options.length > 0 ? ` one of: ${c.options.join(" | ")}.` : "",
      c.description ? ` ${c.description}` : "",
    ]) {
      if (detail === "") continue;
      const cost = detail.length + (out === "" ? 1 : 0);
      if (cost > room) {
        omitted++;
        continue;
      }
      if (out === "") out = ":";
      out += detail;
      room -= cost;
    }
    return out;
  });
  const body = lines.map((l, i) => `\n${l}${details[i] ?? ""}`).join("");
  return `${head}${body}${omitted > 0 ? omittedLine(omitted) : ""}`;
}
