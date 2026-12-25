import { z } from "zod";
import {
  AppError,
  phrase,
  quotingReason,
  type TranslatedParam,
} from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { unstorablePhrase } from "@/lib/text";
import {
  type Cell,
  COLUMN_TYPES,
  cellText,
  clip,
  type DataTableColumn,
  foldText,
  parseCell,
  type RowData,
  searchOf,
} from "./columns";
import { isCode, readsTwoWays } from "./csv";
import { DATA_TABLE_LIMITS } from "./limits";

// The columns of a table as a caller writes them, and what moving from one set of columns to another
// does to the rows already there. No database: the service loads the rows and stores the result.

export const columnInputSchema = z
  .object({
    // An existing column. `null`: a new one, whatever its name. Absent: the column of this name, so a
    // caller that read the table by name can send the list back, or a new one when there is none.
    id: z.string().nullable().optional(),
    name: z.string(),
    type: z.enum(COLUMN_TYPES),
    required: z.boolean().optional(),
    description: z.string().nullable().optional(),
    options: z.array(z.string()).optional(),
    agentVisible: z.boolean().optional(),
  })
  .strict();
export type ColumnInput = z.infer<typeof columnInputSchema>;

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

function newColumnId(taken: ReadonlySet<string>): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    const id = `c${[...bytes].map((b) => ID_CHARS[b % ID_CHARS.length]).join("")}`;
    if (!taken.has(id)) return id;
  }
}

function invalidColumns(problem: TranslatedParam): never {
  throw quotingReason(
    new AppError(
      `Columns: ${problem.message}.`,
      422,
      "errors.dataTableInvalidColumns",
      { reason: problem.message },
      "columns",
    ),
    problem,
  );
}

function invalidColumn(name: string, problem: TranslatedParam): never {
  throw quotingReason(
    new AppError(
      `Column "${name}": ${problem.message}.`,
      422,
      "errors.dataTableInvalidColumn",
      { column: name, reason: problem.message },
      "columns",
    ),
    problem,
  );
}

const tooLong = (length: number, max: number): TranslatedParam =>
  phrase(
    "errors.dataTableTextTooLong",
    `it has ${length} characters and the limit is ${max}`,
    { length, max },
  );

function columnName(raw: string): string {
  const name = raw.trim();
  const max = DATA_TABLE_LIMITS.columnNameChars;
  if (name === "") {
    invalidColumns(
      phrase("errors.dataTableColumnUnnamed", "every column needs a name"),
    );
  }
  const unstorable = unstorablePhrase(name, "name");
  if (unstorable) invalidColumns(unstorable);
  if (name.length > max) invalidColumn(name, tooLong(name.length, max));
  if (/[\r\n\t]/.test(name)) {
    invalidColumn(
      name.replace(/\s+/g, " "),
      phrase(
        "errors.dataTableColumnNameOneLine",
        "the name has to fit on one line",
      ),
    );
  }
  // As a key of an object this name sets the prototype instead of a field.
  if (name === "__proto__") {
    invalidColumn(
      name,
      phrase("errors.dataTableColumnNameReserved", "the name is reserved"),
    );
  }
  return name;
}

function columnDescription(name: string, raw: string | null | undefined) {
  const text = raw?.trim() ?? "";
  if (text === "") return null;
  const max = DATA_TABLE_LIMITS.columnDescriptionChars;
  const unstorable = unstorablePhrase(text, "description");
  if (unstorable) invalidColumn(name, unstorable);
  if (text.length > max) invalidColumn(name, tooLong(text.length, max));
  return text;
}

function columnOptions(name: string, raw: string[] | undefined): string[] {
  const options = (raw ?? [])
    .map((o) => o.replace(/\s+/g, " ").trim())
    .filter((o) => o !== "");
  if (options.length === 0) {
    invalidColumn(
      name,
      phrase(
        "errors.dataTableOptionsMissing",
        "a column of options needs at least one option",
      ),
    );
  }
  if (options.length > DATA_TABLE_LIMITS.options) {
    invalidColumn(
      name,
      phrase(
        "errors.dataTableTooManyOptions",
        `it has ${options.length} options and the limit is ${DATA_TABLE_LIMITS.options}`,
        { count: options.length, max: DATA_TABLE_LIMITS.options },
      ),
    );
  }
  const seen = new Set<string>();
  for (const option of options) {
    const unstorable = unstorablePhrase(option, "options");
    if (unstorable) invalidColumn(name, unstorable);
    if (option.length > DATA_TABLE_LIMITS.optionChars) {
      invalidColumn(
        name,
        tooLong(option.length, DATA_TABLE_LIMITS.optionChars),
      );
    }
    const folded = foldText(option);
    if (seen.has(folded)) {
      invalidColumn(
        name,
        phrase(
          "errors.dataTableOptionRepeated",
          `the option "${option}" appears twice (case and accents do not count)`,
          { option },
        ),
      );
    }
    seen.add(folded);
  }
  return options;
}

// The columns as they will be stored, each existing one keeping its id.
export function normalizeColumns(
  raw: unknown,
  current: DataTableColumn[],
): DataTableColumn[] {
  const input = parseInput(z.array(columnInputSchema), raw, "columns");
  if (input.length === 0) {
    invalidColumns(
      phrase("errors.dataTableNoColumns", "a table needs at least one column"),
    );
  }
  if (input.length > DATA_TABLE_LIMITS.columns) {
    invalidColumns(
      phrase(
        "errors.dataTableTooManyColumns",
        `there are ${input.length} columns and the limit is ${DATA_TABLE_LIMITS.columns}`,
        { count: input.length, max: DATA_TABLE_LIMITS.columns },
      ),
    );
  }
  const named = new Set<string>();
  const used = new Set<string>();
  const explicit = new Set(input.map((c) => c.id));
  const taken = new Set(current.map((c) => c.id));
  return input.map((c) => {
    const name = columnName(c.name);
    const folded = foldText(name);
    if (named.has(folded)) {
      invalidColumn(
        name,
        phrase(
          "errors.dataTableColumnRepeated",
          "another column has this name (case and accents do not count)",
        ),
      );
    }
    named.add(folded);
    const same =
      c.id === undefined
        ? current.find(
            (x) => foldText(x.name) === folded && !explicit.has(x.id),
          )
        : current.find((x) => x.id === c.id);
    if (typeof c.id === "string" && (!same || used.has(c.id))) {
      invalidColumn(
        name,
        phrase(
          "errors.dataTableColumnUnknown",
          "its id names no column of this table; leave the id out to create a column",
        ),
      );
    }
    const id = same?.id ?? newColumnId(taken);
    used.add(id);
    taken.add(id);
    return {
      id,
      name,
      type: c.type,
      required: c.required ?? same?.required ?? false,
      description: columnDescription(
        name,
        c.description === undefined ? same?.description : c.description,
      ),
      options:
        c.type === "option"
          ? columnOptions(
              name,
              c.options ?? (same?.type === "option" ? same.options : undefined),
            )
          : [],
      agentVisible: c.agentVisible ?? same?.agentVisible ?? true,
    };
  });
}

// Whether the rows have to be read at all to move from one set to the other.
export function rowsMatter(
  from: DataTableColumn[],
  to: DataTableColumn[],
): boolean {
  const next = new Map(to.map((c) => [c.id, c]));
  const before = new Map(from.map((c) => [c.id, c]));
  return (
    from.some((c) => {
      const n = next.get(c.id);
      return (
        !n ||
        n.type !== c.type ||
        (n.required && !c.required) ||
        c.options.some((o) => !n.options.includes(o))
      );
    }) || to.some((c) => c.required && !before.has(c.id))
  );
}

export interface RowMove {
  // The rows whose cells change, keyed by the row's id.
  changed: Map<bigint, RowData>;
  // Filled cells a removed column or a removed option takes with it, by column name.
  lost: { column: string; count: number }[];
}

const EXAMPLES = 5;

// Every row under the new columns, or a refusal naming the first column that does not fit: a value
// its new type cannot hold, or a required column with empty cells.
export function moveRows(
  rows: { id: bigint; data: RowData }[],
  from: DataTableColumn[],
  to: DataTableColumn[],
): RowMove {
  const before = new Map(from.map((c) => [c.id, c]));
  const after = new Set(to.map((c) => c.id));
  const next = new Map(rows.map((r) => [r.id, {} as RowData]));
  const lost: RowMove["lost"] = [];

  for (const c of from) {
    if (after.has(c.id)) continue;
    const count = rows.filter((r) => r.data[c.id] !== undefined).length;
    if (count > 0) lost.push({ column: c.name, count });
  }

  for (const c of to) {
    const old = before.get(c.id);
    const unfit: Cell[] = [];
    const twoWays: string[] = [];
    let dropped = 0;
    let empty = 0;
    for (const r of rows) {
      const value = old ? r.data[c.id] : undefined;
      const read =
        value === undefined
          ? { ok: true as const, value: null }
          : old?.type === c.type && c.type !== "option"
            ? { ok: true as const, value }
            : parseCell(c, cellText(value));
      // Typed now, "1.234" is a decimal. Already stored as text, whoever wrote it may have meant a
      // thousand, and the change would replace the only copy.
      if (
        c.type === "number" &&
        typeof value === "string" &&
        readsTwoWays(value.trim())
      ) {
        twoWays.push(value);
      }
      const code =
        c.type === "number" &&
        typeof value === "string" &&
        isCode(value.trim());
      let cell: Cell | null = null;
      if (read.ok && !code) cell = read.value;
      else if (old?.type === "option" && c.type === "option") dropped++;
      else if (value !== undefined) unfit.push(value);
      if (cell === null) empty++;
      else (next.get(r.id) as RowData)[c.id] = cell;
    }
    if (unfit.length > 0) refuseUnfit(c, unfit);
    if (twoWays.length > 0) refuseTwoWays(c, twoWays);
    if (dropped > 0) lost.push({ column: c.name, count: dropped });
    if (c.required && empty > 0 && !(old?.required && dropped === 0)) {
      throw new AppError(
        `Column "${c.name}" cannot be required while it has empty cells (rows: ${empty}). Fill them in first.`,
        422,
        "errors.dataTableRequiredEmpty",
        { column: c.name, count: empty },
        "columns",
      );
    }
  }

  const changed = new Map<bigint, RowData>();
  for (const r of rows) {
    const moved = next.get(r.id) as RowData;
    // A date that becomes text is the same string, and only then enters what a lookup compares.
    const same =
      sameData(r.data, moved) &&
      sameData(searchOf(from, r.data), searchOf(to, moved));
    if (!same) changed.set(r.id, moved);
  }
  return { changed, lost };
}

const examplesOf = (values: Cell[]) =>
  [...new Set(values.map(cellText))]
    .slice(0, EXAMPLES)
    .map((v) => `"${clip(v)}"`)
    .join(", ");

function refuseTwoWays(column: DataTableColumn, values: string[]): never {
  const value = (values[0] ?? "").trim();
  const whole = value.replace(".", "");
  const decimal = `${value}0`;
  const examples = examplesOf(values);
  throw new AppError(
    `Column "${column.name}" cannot become a number: some values can be read two ways (rows: ${values.length}), such as ${examples}. Correct the cells first. Write ${whole} or ${decimal} instead of "${value}".`,
    422,
    "errors.dataTableTypeAmbiguous",
    {
      column: column.name,
      count: values.length,
      examples,
      whole,
      decimal,
      value,
    },
    "columns",
  );
}

function refuseUnfit(column: DataTableColumn, values: Cell[]): never {
  const examples = examplesOf(values);
  throw new AppError(
    `Column "${column.name}" cannot change type: some values do not fit the new type (rows: ${values.length}), such as ${examples}. Correct them first.`,
    422,
    "errors.dataTableTypeUnfit",
    { column: column.name, count: values.length, examples },
    "columns",
  );
}

export function sameData(a: RowData, b: RowData): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
  );
}
