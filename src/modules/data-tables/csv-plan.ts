import { type FileProblem, phrase, type TranslatedParam } from "@/lib/errors";
import {
  type Cell,
  cellText,
  clip,
  type DataTableColumn,
  foldText,
  type RowData,
} from "./columns";
import {
  type CsvDateOrder,
  type CsvDecimal,
  type CsvReading,
  type CsvRecord,
  inferDateOrder,
  inferDecimal,
  isGuarded,
  needsDecimal,
  parseCsvCell,
  unguard,
} from "./csv";
import { DATA_TABLE_LIMITS } from "./limits";
import { sameData } from "./structure";

// What a file would do to a table, worked out before anything is written. Pure: the preview and the
// import run the same plan, and an import with a single problem writes nothing.

export const CSV_MODES = ["append", "replace", "update"] as const;
export type CsvMode = (typeof CSV_MODES)[number];

// The line counts from 1, and the header is on the first one that is not blank.
export type CsvProblem = FileProblem;

export interface CsvHeader {
  header: string;
  // The table's column it fills, null for one left out.
  column: string | null;
}

export interface CsvReadHeader extends CsvHeader {
  // Left out by the caller, unlike one that matched nothing and waits for a choice.
  ignored: boolean;
}

export interface CsvPlan {
  headers: CsvReadHeader[];
  decimal: CsvDecimal | null;
  dates: CsvDateOrder | null;
  inserts: RowData[];
  updates: Map<bigint, RowData>;
  unchanged: number;
  // Texts that lose the apostrophe an export put before a formula.
  unguarded: number;
  // The first rows as they were read, whatever becomes of them.
  sample: { line: number; data: RowData }[];
  problems: CsvProblem[];
  problemCount: number;
}

export interface CsvPlanInput {
  columns: DataTableColumn[];
  rows: { id: bigint; data: RowData }[];
  records: CsvRecord[];
  // The column that says which row a line is about. Null: every line is a new row.
  key: DataTableColumn | null;
  // Overrides the match by name, by header. A null column leaves the header out.
  mapping: CsvHeader[];
  decimal: CsvDecimal | null;
  dates: CsvDateOrder | null;
}

const PROBLEMS_SHOWN = 50;
const SAMPLE_ROWS = 10;

const keyOf = (column: DataTableColumn, value: Cell): string =>
  column.type === "text" ? foldText(cellText(value)) : cellText(value);

// The size the store measures: Postgres prints a jsonb with a space after each colon and comma.
function storedBytes(data: RowData): number {
  const spaces = Math.max(0, Object.keys(data).length * 2 - 1);
  return new TextEncoder().encode(JSON.stringify(data)).length + spaces;
}

export function planCsv(input: CsvPlanInput): CsvPlan {
  const { columns, records, key } = input;
  const plan: CsvPlan = {
    headers: [],
    decimal: input.decimal,
    dates: input.dates,
    inserts: [],
    updates: new Map(),
    unchanged: 0,
    unguarded: 0,
    sample: [],
    problems: [],
    problemCount: 0,
  };
  const refuse = (
    line: number,
    column: string | null,
    problem: TranslatedParam,
  ) => {
    plan.problemCount++;
    if (plan.problems.length < PROBLEMS_SHOWN) {
      plan.problems.push({ line, column, problem });
    }
  };

  const [head, ...body] = records;
  if (!head) return plan;
  const targets = matchHeaders(input, head, body, plan, refuse);

  const textsOf = (type: DataTableColumn["type"]) =>
    targets.flatMap((c, i) =>
      c?.type === type ? body.map((r) => r.fields[i] ?? "") : [],
    );
  plan.decimal ??= inferDecimal(textsOf("number"));
  plan.dates ??= inferDateOrder(textsOf("date"));
  const reading: CsvReading = { decimal: plan.decimal, dates: plan.dates };

  if (key && !targets.includes(key)) {
    refuse(
      head.line,
      key.name,
      phrase(
        "errors.dataTableCsvKeyMissing",
        "the file has no column for the key",
      ),
    );
    return plan;
  }

  const existing = new Map<string, { id: bigint; data: RowData }[]>();
  if (key) {
    for (const row of input.rows) {
      const value = row.data[key.id];
      if (value === undefined) continue;
      const k = keyOf(key, value);
      existing.set(k, [...(existing.get(k) ?? []), row]);
    }
  }
  // The whole table, whatever keys the file names: a column that repeats does not say which row is which.
  for (const [first, second] of existing.values()) {
    const value = key ? first?.data[key.id] : undefined;
    if (!key || !second || value === undefined) continue;
    refuse(
      head.line,
      key.name,
      phrase(
        "errors.dataTableCsvKeyNotUnique",
        `more than one row of the table has the key "${clip(cellText(value))}"`,
        { value: clip(cellText(value)) },
      ),
    );
  }
  const firstLineOf = new Map<string, number>();
  let decimalAsked = false;

  for (const record of body) {
    const { line, fields } = record;
    const extra = fields.slice(head.fields.length).some((f) => f.trim() !== "");
    if (extra) {
      refuse(
        line,
        null,
        phrase(
          "errors.dataTableCsvExtraFields",
          `the line has ${fields.length} values and the header has ${head.fields.length} columns`,
          { count: fields.length, columns: head.fields.length },
        ),
      );
      continue;
    }

    const read: RowData = {};
    const emptied: string[] = [];
    let clean = true;
    targets.forEach((column, i) => {
      if (!column) return;
      const raw = fields[i];
      // A line that ends before this column says nothing about it, so an update keeps the cell.
      if (raw === undefined) return;
      const cell = parseCsvCell(column, raw, reading);
      if (!cell.ok) {
        // One choice settles every number of the file, so it is asked for once.
        const asks =
          column.type === "number" &&
          plan.decimal === null &&
          needsDecimal(raw);
        if (!asks || !decimalAsked) refuse(line, column.name, cell.problem);
        decimalAsked ||= asks;
        clean = false;
        return;
      }
      if (cell.value === null) emptied.push(column.id);
      else read[column.id] = cell.value;
      if (
        (column.type === "text" || column.type === "option") &&
        isGuarded(raw)
      )
        plan.unguarded++;
    });
    if (plan.sample.length < SAMPLE_ROWS) {
      plan.sample.push({ line, data: read });
    }
    if (!clean) continue;

    let row: { id: bigint; data: RowData } | undefined;
    if (key) {
      const value = read[key.id];
      if (value === undefined) {
        refuse(
          line,
          key.name,
          phrase("errors.dataTableCsvKeyEmpty", "the key is empty"),
        );
        continue;
      }
      const k = keyOf(key, value);
      const seen = firstLineOf.get(k);
      if (seen !== undefined) {
        refuse(
          line,
          key.name,
          phrase(
            "errors.dataTableCsvKeyRepeated",
            `the key "${clip(cellText(value))}" is already on line ${seen}`,
            { value: clip(cellText(value)), line: seen },
          ),
        );
        continue;
      }
      firstLineOf.set(k, line);
      row = existing.get(k)?.[0];
    }

    const next: RowData = { ...row?.data, ...read };
    for (const id of emptied) delete next[id];
    const missing = columns.filter(
      (c) => c.required && next[c.id] === undefined,
    );
    for (const c of missing) {
      refuse(
        line,
        c.name,
        phrase("errors.dataTableCsvRequired", "it is required and is empty"),
      );
    }
    if (missing.length > 0) continue;
    const bytes = storedBytes(next);
    if (bytes > DATA_TABLE_LIMITS.rowBytes) {
      refuse(
        line,
        null,
        phrase(
          "errors.dataTableCsvRowTooBig",
          `the row would take ${bytes} bytes and the limit is ${DATA_TABLE_LIMITS.rowBytes}`,
          { bytes, max: DATA_TABLE_LIMITS.rowBytes },
        ),
      );
      continue;
    }
    // All the line has is in columns left out of the import: a row of it would be blank.
    if (
      !row &&
      Object.keys(next).length === 0 &&
      fields.some((f) => f.trim() !== "")
    ) {
      refuse(
        line,
        null,
        phrase(
          "errors.dataTableCsvNothingKept",
          "all it has is in columns left out of the import",
        ),
      );
      continue;
    }
    if (!row) plan.inserts.push(next);
    else if (sameData(row.data, next)) plan.unchanged++;
    else plan.updates.set(row.id, next);
  }
  return plan;
}

// Which column each header fills. A header that names no column is a problem to decide, never data
// dropped in silence; one with nothing under it and no name is what a spreadsheet leaves behind.
function matchHeaders(
  input: CsvPlanInput,
  head: CsvRecord,
  body: CsvRecord[],
  plan: CsvPlan,
  refuse: (line: number, column: string, problem: TranslatedParam) => void,
): (DataTableColumn | null)[] {
  const byName = new Map(input.columns.map((c) => [foldText(c.name), c]));
  const chosen = new Map(
    input.mapping.map((m) => [foldText(m.header), m.column]),
  );
  const used = new Set<string>();
  const seen = new Set<string>();
  return head.fields.map((raw, i) => {
    const header = unguard(raw.trim());
    const folded = foldText(header);
    if (folded === "" && body.every((r) => (r.fields[i] ?? "").trim() === "")) {
      return null;
    }
    const choice = chosen.get(folded);
    const wanted = choice === undefined ? header : choice;
    const column = wanted === null ? null : byName.get(foldText(wanted));
    plan.headers.push({
      header,
      column: column?.name ?? null,
      ignored: column === null,
    });
    if (column === null) return null;
    if (seen.has(folded)) {
      refuse(
        head.line,
        header,
        phrase(
          "errors.dataTableCsvHeaderRepeated",
          "the file has this column twice",
        ),
      );
      return null;
    }
    seen.add(folded);
    if (column === undefined) {
      refuse(
        head.line,
        header,
        phrase(
          "errors.dataTableCsvHeaderUnknown",
          "it matches no column of the table; choose one or leave it out",
        ),
      );
      return null;
    }
    if (used.has(column.id)) {
      refuse(
        head.line,
        header,
        phrase(
          "errors.dataTableCsvColumnTwice",
          `another column of the file already fills "${column.name}"`,
          { column: column.name },
        ),
      );
      return null;
    }
    used.add(column.id);
    return column;
  });
}
