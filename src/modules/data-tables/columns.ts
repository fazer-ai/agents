import { phrase, type TranslatedParam } from "@/lib/errors";
import { unstorablePhrase } from "@/lib/text";
import { DATA_TABLE_LIMITS } from "./limits";

// The columns of a data table and the ONE canonical form of a cell. The console, REST, MCP, a CSV
// file and an imported agent all go through `parseCell`, so a value reads the same whatever door it
// came in by. Pure and dependency-free: the console imports it.

export const COLUMN_TYPES = [
  "text",
  "number",
  "boolean",
  "date",
  "option",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface DataTableColumn {
  // Fixed for the column's life; a row's cells are keyed by it.
  id: string;
  name: string;
  type: ColumnType;
  required: boolean;
  description: string | null;
  // The values an `option` column takes, in order. Empty for every other type.
  options: string[];
  // Off: the agent never learns the column exists.
  agentVisible: boolean;
}

export type Cell = string | number | boolean;
export type RowData = Record<string, Cell>;

// How two texts are compared: no case, no accents, one space for any run of white space.
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export type CellResult =
  | { ok: true; value: Cell | null }
  | { ok: false; problem: TranslatedParam };

const refused = (problem: TranslatedParam): CellResult => ({
  ok: false,
  problem,
});

export const MAX_NUMBER = 999_999_999_999_999;
const NUMBER_TEXT = /^[+-]?\d+(?:[.,]\d+)?$/;
// One to three digits, a separator, three digits: "1.234" is a thousand in one country and a bit
// more than one in another, and nothing in the text says which.
export const AMBIGUOUS_NUMBER = /^[+-]?[1-9]\d{0,2}[.,]\d{3}$/;

// A number a double holds exactly as written and that prints without an exponent.
function isPlainNumber(n: number): boolean {
  if (!Number.isFinite(n) || Math.abs(n) > MAX_NUMBER) return false;
  if (n !== 0 && Math.abs(n) < 1e-6) return false;
  return Number(n.toPrecision(15)) === n;
}

function significantDigits(text: string): number {
  return text.replace(/[^\d]/g, "").replace(/^0+/, "").length;
}

function parseNumber(raw: string | number): CellResult {
  const tooLong = () =>
    refused(
      phrase(
        "errors.dataTableNumberTooLong",
        "a number has at most 15 digits; use a text column for codes and long identifiers",
      ),
    );
  if (typeof raw === "number") {
    if (!isPlainNumber(raw)) return tooLong();
    return { ok: true, value: raw === 0 ? 0 : raw };
  }
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  if (!NUMBER_TEXT.test(text)) {
    return refused(
      phrase(
        "errors.dataTableNotNumber",
        `"${clip(text)}" is not a number; write it like 1234.56, with no currency or thousands separator`,
        { value: clip(text) },
      ),
    );
  }
  if (AMBIGUOUS_NUMBER.test(text)) {
    const digits = text.replace(/[.,]/, "");
    const decimal = text.replace(",", ".");
    return refused(
      phrase(
        "errors.dataTableAmbiguousNumber",
        `"${text}" can be read two ways; write ${digits} or ${decimal}0`,
        { value: text, whole: digits, decimal: `${decimal}0` },
      ),
    );
  }
  const n = Number(text.replace(",", "."));
  if (significantDigits(text) > 15 || !isPlainNumber(n)) return tooLong();
  return { ok: true, value: n === 0 ? 0 : n };
}

const YES = new Set(["true", "sim", "yes", "verdadeiro", "s", "y", "1"]);
const NO = new Set(["false", "nao", "no", "falso", "n", "0"]);

function parseBoolean(raw: string | boolean): CellResult {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const word = foldText(raw);
  if (word === "") return { ok: true, value: null };
  if (YES.has(word)) return { ok: true, value: true };
  if (NO.has(word)) return { ok: true, value: false };
  return refused(
    phrase(
      "errors.dataTableNotBoolean",
      `"${clip(raw)}" is neither yes nor no; write true or false`,
      { value: clip(raw) },
    ),
  );
}

const DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isCalendarDate(text: string): boolean {
  const m = DATE_TEXT.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  return (
    y > 0 &&
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
  );
}

// A value quoted in a refusal: one line, and never cut inside an emoji.
export function clip(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 40 ? `${[...one].slice(0, 39).join("")}…` : one;
}

function parseText(raw: string): CellResult {
  const unstorable = unstorablePhrase(raw, "value");
  if (unstorable) return refused(unstorable);
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (text === "") return { ok: true, value: null };
  if (text.length > DATA_TABLE_LIMITS.cellChars) {
    return refused(
      phrase(
        "errors.dataTableCellTooLong",
        `the text has ${text.length} characters and the limit is ${DATA_TABLE_LIMITS.cellChars}`,
        { length: text.length, max: DATA_TABLE_LIMITS.cellChars },
      ),
    );
  }
  return { ok: true, value: text };
}

function wrongKind(expected: "text" | "number" | "boolean"): CellResult {
  if (expected === "number") {
    return refused(
      phrase("errors.dataTableExpectsNumber", "it takes a number"),
    );
  }
  if (expected === "boolean") {
    return refused(
      phrase("errors.dataTableExpectsBoolean", "it takes true or false"),
    );
  }
  return refused(phrase("errors.dataTableExpectsText", "it takes text"));
}

// A value as the column stores it, `null` for an empty one, or why it cannot be stored.
export function parseCell(
  column: Pick<DataTableColumn, "type" | "options">,
  raw: unknown,
): CellResult {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  switch (column.type) {
    case "number":
      return typeof raw === "number" || typeof raw === "string"
        ? parseNumber(raw)
        : wrongKind("number");
    case "boolean":
      return typeof raw === "boolean" || typeof raw === "string"
        ? parseBoolean(raw)
        : wrongKind("boolean");
    case "date": {
      if (typeof raw !== "string") return wrongKind("text");
      const text = raw.trim();
      if (text === "") return { ok: true, value: null };
      if (isCalendarDate(text)) return { ok: true, value: text };
      return refused(
        phrase(
          "errors.dataTableNotDate",
          `"${clip(text)}" is not a date; write it as year-month-day, like 2026-12-31`,
          { value: clip(text) },
        ),
      );
    }
    case "option": {
      if (typeof raw !== "string") return wrongKind("text");
      const wanted = foldText(raw);
      if (wanted === "") return { ok: true, value: null };
      const found = column.options.find((o) => foldText(o) === wanted);
      if (found !== undefined) return { ok: true, value: found };
      return refused(
        phrase(
          "errors.dataTableNotOption",
          `"${clip(raw)}" is not one of the options: ${column.options.join(", ")}`,
          { value: clip(raw), options: column.options.join(", ") },
        ),
      );
    }
    default:
      return typeof raw === "string" ? parseText(raw) : wrongKind("text");
  }
}

// A cell written out, in the one spelling `parseCell` reads back.
export function cellText(value: Cell): string {
  return typeof value === "string" ? value : String(value);
}

// What a lookup compares text with. Only text and option cells: the other types compare as values.
export function searchOf(columns: DataTableColumn[], data: RowData): RowData {
  const out: RowData = {};
  for (const c of columns) {
    const v = data[c.id];
    if ((c.type === "text" || c.type === "option") && typeof v === "string") {
      out[c.id] = foldText(v);
    }
  }
  return out;
}

// A stored `columns` value, trusted for its shape only: every write goes through the service.
export function readColumns(stored: unknown): DataTableColumn[] {
  return Array.isArray(stored) ? (stored as DataTableColumn[]) : [];
}

export function readRowData(stored: unknown): RowData {
  return stored && typeof stored === "object" ? (stored as RowData) : {};
}

// A row as a caller reads it: every column by its name, an empty cell as null.
export function rowValues(
  columns: DataTableColumn[],
  data: RowData,
): Record<string, Cell | null> {
  return Object.fromEntries(columns.map((c) => [c.name, data[c.id] ?? null]));
}

// How a number typed as some language writes it may be stored: `18,9` as 18.9, and `1.234,5` and
// `1,234.5` as 1234.5. Thousands marks count only where they can stand.
export function numberSpellings(typed: string): string[] {
  const out: string[] = [];
  for (const [group, decimal] of [
    [".", ","],
    [",", "."],
  ] as const) {
    const [whole = "", fraction, ...rest] = typed.split(decimal);
    if (rest.length > 0 || !/^\d*$/.test(fraction ?? "")) continue;
    const parts = whole.split(group);
    const grouped = parts.every((p, i) =>
      i === 0 ? /^-?[1-9]\d{0,2}$/.test(p) : /^\d{3}$/.test(p),
    );
    if (!grouped && !/^-?\d+$/.test(whole)) continue;
    out.push(
      `${parts.join("")}${fraction === undefined ? "" : `.${fraction}`}`,
    );
  }
  return [...new Set(out)].filter((s) => s !== typed);
}

// The same for a date, whole or without its year: `31/01/2027`, `1/31/27`, `31/01`. Both orders of
// day and month, since the text alone does not say which one the reader sees. The search finds a part
// of the stored text, so two digits of a year stand for every century.
export function dateSpellings(typed: string): string[] {
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/.exec(typed);
  if (!m) return [];
  const [, a = "", b = "", year] = m;
  const two = (n: string) => n.padStart(2, "0");
  const head = year ?? "";
  const orders = [
    [b, a],
    [a, b],
  ] as const;
  return [
    ...new Set(
      orders
        .filter(([month]) => Number(month) <= 12)
        .map(([month, day]) => `${head}-${two(month)}-${two(day)}`),
    ),
  ];
}
