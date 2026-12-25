import { phrase } from "@/lib/errors";
import {
  type Cell,
  type CellResult,
  type ColumnType,
  type DataTableColumn,
  foldText,
  isCalendarDate,
  notNumber,
  parseCell,
  type RowData,
} from "./columns";
import { DATA_TABLE_LIMITS } from "./limits";

// Reading and writing a table as CSV text. Pure and shared with the console, which decodes the file
// and suggests the columns of a new table with it. A spreadsheet writes numbers and dates the way its
// country does, so both are read by what the file itself proves, and what it leaves open is refused.

export const CSV_DELIMITERS = [",", ";", "\t"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];
export const CSV_DECIMALS = [".", ","] as const;
export type CsvDecimal = (typeof CSV_DECIMALS)[number];
export const CSV_DATE_ORDERS = ["dmy", "mdy"] as const;
export type CsvDateOrder = (typeof CSV_DATE_ORDERS)[number];

export interface CsvRecord {
  // The line of the file it starts at, from 1.
  line: number;
  fields: string[];
}

// The records of the file, or the line of a quote that never closes. A record with nothing written
// in it (a blank line, or the `;;;` a spreadsheet leaves under the data) is not one; `""` is. `stray`
// counts the quotes that did not quote a field whole, which the wrong delimiter leaves behind.
export function parseCsv(
  text: string,
  delimiter: CsvDelimiter,
): { records: CsvRecord[]; stray: number } | { unclosedAt: number } {
  const records: CsvRecord[] = [];
  let stray = 0;
  let fields: string[] = [];
  let field = "";
  let written = false;
  let line = 1;
  let start = 1;
  let i = text.startsWith("\uFEFF") ? 1 : 0;

  const endRecord = () => {
    fields.push(field);
    if (written) records.push({ line: start, fields });
    fields = [];
    field = "";
    written = false;
    start = line;
  };

  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"' && field === "") {
      const opened = line;
      written = true;
      i++;
      for (;;) {
        const close = text.indexOf('"', i);
        if (close < 0) return { unclosedAt: opened };
        const part = text.slice(i, close);
        field += part;
        line += part.split("\n").length - 1;
        i = close + 1;
        if (text[i] !== '"') break;
        field += '"';
        i++;
      }
      // What follows the closing quote belongs to the field too, up to the delimiter.
      if (i < text.length && !isEnd(text[i] as string, delimiter)) stray++;
      while (i < text.length && !isEnd(text[i] as string, delimiter)) {
        field += text[i++];
      }
      continue;
    }
    if (c === delimiter) {
      fields.push(field);
      field = "";
      i++;
    } else if (c === "\n" || c === "\r") {
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      line++;
      endRecord();
    } else {
      field += c;
      if (c === '"') stray++;
      if (c.trim() !== "") written = true;
      i++;
    }
  }
  endRecord();
  return { records, stray };
}

const isEnd = (c: string, delimiter: string) =>
  c === delimiter || c === "\n" || c === "\r";

// The delimiter that splits the header and leaves the fewest quotes out of place, since quoted text
// may hold any of the three. Then the one that splits every line like the header, and among those the
// one that makes the most columns. A tie goes to the semicolon: in its files the comma is all over the numbers. When none
// splits the header the file has one column, and the one that splits its lines the least is right.
export function detectDelimiter(text: string): CsvDelimiter {
  let best: {
    delimiter: CsvDelimiter;
    stray: number;
    even: number;
    width: number;
  } | null = null;
  for (const delimiter of [";", "\t", ","] as const) {
    const read = parseCsv(text, delimiter);
    if (!("records" in read)) continue;
    const width = read.records[0]?.fields.length ?? 0;
    const even =
      read.records.filter((r) => r.fields.length === width).length /
      Math.max(1, read.records.length);
    const splits = width > 1;
    const bestSplits = best !== null && best.width > 1;
    if (
      !best ||
      (splits && !bestSplits) ||
      (splits === bestSplits &&
        (read.stray < best.stray ||
          (read.stray === best.stray &&
            (even > best.even || (even === best.even && width > best.width)))))
    ) {
      best = { delimiter, stray: read.stray, even, width };
    }
  }
  // A quote that never closes makes a reading fail. The one whose delimiter splits the header is still
  // the file's, and naming the open quote is the answer that helps.
  if (best === null || best.width < 2) {
    const [header = ""] = text.split(/\r?\n|\r/, 1);
    const splitting = ([";", "\t", ","] as const).find((delimiter) => {
      const read = parseCsv(header, delimiter);
      return (
        "records" in read &&
        (read.records[0]?.fields.length ?? 0) > 1 &&
        "unclosedAt" in parseCsv(text, delimiter)
      );
    });
    if (splitting) return splitting;
  }
  return best?.delimiter ?? ",";
}

// A number as each decimal mark writes it. A thousands group never starts with a zero: 0.500 is half
// in any country.
const NUMBER_BY_MARK: Record<CsvDecimal, RegExp> = {
  ",": /^[+-]?(?:\d+|[1-9]\d{0,2}(?:\.\d{3})+)(?:,\d+)?$/,
  ".": /^[+-]?(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?$/,
};
const marksOf = (text: string) =>
  CSV_DECIMALS.filter((mark) => NUMBER_BY_MARK[mark].test(text));

// "1.234" is a thousand in one country and a bit more than one in another.
export const readsTwoWays = (text: string) =>
  /[.,]/.test(text) && marksOf(text).length === 2;

// A number no one can read before the file's decimal mark is known.
export const needsDecimal = (raw: string) =>
  /[.,]/.test(raw) && marksOf(raw.trim()).length > 0;

// The decimal mark the numbers of the file prove, or null when none does or both do.
export function inferDecimal(texts: string[]): CsvDecimal | null {
  const proven = new Set(
    texts.map((raw) => marksOf(raw.trim())).flatMap((m) => (m[1] ? [] : m)),
  );
  return proven.size === 1 ? ([...proven][0] ?? null) : null;
}

function parseNumber(raw: string, decimal: CsvDecimal | null): CellResult {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  if (decimal === null && needsDecimal(text)) {
    return {
      ok: false,
      problem: phrase(
        "errors.dataTableAmbiguousNumber",
        `the file does not settle which decimal mark it uses, as in "${text}"; say which one it is`,
        { value: text },
      ),
    };
  }
  if (!NUMBER_BY_MARK[decimal ?? "."].test(text)) {
    return notNumber(text, decimal === "," ? "1234,56" : undefined);
  }
  const digits =
    decimal === ","
      ? text.replaceAll(".", "").replace(",", ".")
      : text.replaceAll(",", "");
  return parseCell({ type: "number", options: [] }, digits);
}

const SLASH_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;

// The order the dates of the file prove: a first number past 12 is a day.
export function inferDateOrder(texts: string[]): CsvDateOrder | null {
  const pairs = texts.flatMap((raw) => {
    const m = SLASH_DATE.exec(raw.trim());
    return m ? [[Number(m[1]), Number(m[2])] as const] : [];
  });
  const dmy = pairs.some(([a]) => a > 12);
  const mdy = pairs.some(([, b]) => b > 12);
  return dmy === mdy ? null : dmy ? "dmy" : "mdy";
}

function parseDate(raw: string, order: CsvDateOrder | null): CellResult {
  const text = raw.trim();
  const m = SLASH_DATE.exec(text);
  if (m) {
    const [a, b, year] = [m[1] ?? "", m[2] ?? "", m[3] ?? ""];
    const iso = (month: string, day: string) =>
      `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    const readings = [
      ...(order !== "mdy" ? [iso(b, a)] : []),
      ...(order !== "dmy" ? [iso(a, b)] : []),
    ].filter(isCalendarDate);
    if (new Set(readings).size > 1) {
      return {
        ok: false,
        problem: phrase(
          "errors.dataTableAmbiguousDate",
          `"${text}" can be read two ways; say whether the day or the month comes first`,
          { value: text },
        ),
      };
    }
    if (readings[0]) return { ok: true, value: readings[0] };
  }
  return parseCell({ type: "date", options: [] }, text);
}

export interface CsvReading {
  decimal: CsvDecimal | null;
  dates: CsvDateOrder | null;
}

// A field of the file as its column stores it.
export function parseCsvCell(
  column: Pick<DataTableColumn, "type" | "options">,
  raw: string,
  reading: CsvReading,
): CellResult {
  switch (column.type) {
    case "number":
      return parseNumber(raw, reading.decimal);
    case "date":
      return parseDate(raw, reading.dates);
    case "text":
    case "option":
      return parseCell(column, unguard(raw));
    default:
      return parseCell(column, raw);
  }
}

// A text a spreadsheet would run as a formula is written behind an apostrophe, and so is one that
// already has apostrophes there. Reading takes exactly one off the same texts, so every value comes
// back as it was, and a text like '90s is touched by neither.
const FORMULA = /^'*[=+\-@\t\r]/;
const GUARDED = /^'+[=+\-@\t\r]/;

const guard = (text: string) => (FORMULA.test(text) ? `'${text}` : text);

export function isGuarded(text: string): boolean {
  return GUARDED.test(text);
}

export function unguard(text: string): string {
  return isGuarded(text) ? text.slice(1) : text;
}

function writeCell(
  column: DataTableColumn,
  value: Cell | undefined,
  decimal: CsvDecimal,
): string {
  if (value === undefined) return "";
  if (typeof value === "number") {
    // 1.125 goes out as 1.1250, so the file itself says it is not a thousand.
    const text = String(value);
    return (readsTwoWays(text) ? `${text}0` : text).replace(".", decimal);
  }
  if (typeof value === "boolean") return String(value);
  return column.type === "date" ? value : guard(value);
}

export function writeCsv(
  columns: DataTableColumn[],
  rows: RowData[],
  delimiter: CsvDelimiter,
  decimal: CsvDecimal,
): string {
  // A text is quoted for every delimiter, not only the one in use, so that none but that one ever
  // splits the header. A number is, when no header is split: a file of one column.
  const quote = (text: string) =>
    /[",;\t\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  const number = (text: string) =>
    columns.length === 1 || text.includes(delimiter) ? quote(text) : text;
  const lines = rows.map((row) => {
    const cells = columns.map((c) => writeCell(c, row[c.id], decimal));
    // A row with every cell empty still has to read back as a row.
    if (cells.every((c) => c === ""))
      return `""${cells
        .slice(1)
        .map(() => delimiter)
        .join("")}`;
    return cells
      .map((c, i) => (columns[i]?.type === "number" ? number(c) : quote(c)))
      .join(delimiter);
  });
  const header = columns.map((c) => quote(guard(c.name))).join(delimiter);
  return `${[header, ...lines].join("\r\n")}\r\n`;
}

export interface SuggestedColumn {
  // What the file calls it, which the name may have to shorten.
  header: string;
  name: string;
  type: ColumnType;
}

// A header the file has twice, which no mapping can tell apart. Null when each is its own.
export function repeatedHeader(columns: SuggestedColumn[]): string | null {
  const seen = new Set<string>();
  for (const { header } of columns) {
    const folded = foldText(header);
    if (seen.has(folded)) return header;
    seen.add(folded);
  }
  return null;
}

const YES_NO = new Set([
  "sim",
  "nao",
  "yes",
  "no",
  "true",
  "false",
  "verdadeiro",
  "falso",
]);

// The line of the quote that never closes, which leaves a file with no columns to suggest.
export function openQuoteLine(text: string): number | null {
  const read = parseCsv(text, detectDelimiter(text));
  return "unclosedAt" in read ? read.unclosedAt : null;
}

// The columns a new table needs to hold the file. A type is suggested only when every value of the
// column reads as it, and codes (a leading zero, too many digits) stay text.
export function suggestColumns(text: string): SuggestedColumn[] {
  const read = parseCsv(text, detectDelimiter(text));
  if (!("records" in read)) return [];
  const [header, ...rows] = read.records;
  if (!header) return [];
  return header.fields.flatMap((raw, i) => {
    const header = unguard(raw.trim());
    const name = shortened(header, DATA_TABLE_LIMITS.columnNameChars);
    const values = rows
      .map((r) => (r.fields[i] ?? "").trim())
      .filter((v) => v !== "");
    if (name === "" && values.length === 0) return [];
    return [{ header, name, type: suggestType(values) }];
  });
}

// A name that fits, never cut through an emoji.
export function shortened(raw: string, max: number): string {
  const name = [...raw.replace(/\s+/g, " ").trim()];
  while (name.join("").length > max) name.pop();
  return name.join("");
}

// Digits that are a code: as a number, the leading zero or the plus would be gone.
export const isCode = (text: string) =>
  /^[+-]?0\d/.test(text) || text.startsWith("+");

function suggestType(values: string[]): ColumnType {
  if (values.length === 0) return "text";
  if (values.every((v) => YES_NO.has(foldText(v)))) return "boolean";
  if (values.every((v) => SLASH_DATE.test(v) || isCalendarDate(v))) {
    return "date";
  }
  const decimal = inferDecimal(values);
  const isNumber = (v: string) =>
    !isCode(v) && (readsTwoWays(v) || parseNumber(v, decimal).ok);
  return values.every(isNumber) ? "number" : "text";
}
