import { describe, expect, test } from "bun:test";
import {
  type ColumnType,
  type DataTableColumn,
  type RowData,
  readRowData,
} from "@/modules/data-tables/columns";
import {
  type CsvDelimiter,
  detectDelimiter,
  inferDateOrder,
  inferDecimal,
  parseCsv,
  parseCsvCell,
  suggestColumns,
  writeCsv,
} from "@/modules/data-tables/csv";
import { type CsvPlanInput, planCsv } from "@/modules/data-tables/csv-plan";

const column = (
  id: string,
  name: string,
  type: ColumnType,
  over: Partial<DataTableColumn> = {},
): DataTableColumn => ({
  id,
  name,
  type,
  required: false,
  description: null,
  options: [],
  agentVisible: true,
  ...over,
});

function records(text: string, delimiter: CsvDelimiter = ",") {
  const read = parseCsv(text, delimiter);
  if (!("records" in read)) throw new Error("the quote never closes");
  return read.records;
}

const COLUMNS = [
  column("t", "Texto", "text"),
  column("n", "Número", "number"),
  column("b", "Ativo", "boolean"),
  column("d", "Dia", "date"),
  column("o", "Opção", "option", { options: ["=Sim", "Não"] }),
];

function plan(csv: string, over: Partial<CsvPlanInput> = {}) {
  return planCsv({
    columns: COLUMNS,
    rows: [],
    records: records(csv),
    key: null,
    mapping: [],
    decimal: null,
    dates: null,
    ...over,
  });
}

const problems = (p: ReturnType<typeof plan>) =>
  p.problems.map((x) => [x.line, x.column, x.problem.key]);

describe("reading the text of a file", () => {
  test("quotes hold delimiters, line breaks and doubled quotes, and a record knows its line", () => {
    expect(records('\uFEFFa,b\r\n"1,\n""2""",x\n\n;,\n3,4')).toEqual([
      { line: 1, fields: ["a", "b"] },
      { line: 2, fields: ['1,\n"2"', "x"] },
      { line: 5, fields: [";", ""] },
      { line: 6, fields: ["3", "4"] },
    ]);
  });

  test("the empty lines a spreadsheet leaves under the data are not rows", () => {
    expect(records("a;b\r\n1;2\r\n;\r\n ; \r\n", ";")).toHaveLength(2);
    expect(records('a,b\r\n"",\r\n')).toHaveLength(2);
  });

  test("a quote that never closes names its line", () => {
    expect(parseCsv('a\n"b\nc', ",")).toEqual({ unclosedAt: 2 });
  });

  test("the delimiter is the one that splits the header", () => {
    expect(detectDelimiter("nome;preço, em reais\na;1,5")).toBe(";");
    expect(detectDelimiter("nome;valor, taxa, total\na;1,5\nb;2")).toBe(";");
    expect(detectDelimiter("a,b; c\n1,2\n3,4")).toBe(",");
    expect(detectDelimiter("a\tb\n1,5\t2")).toBe("\t");
    expect(detectDelimiter("Preço\n10,5\n3,2")).toBe(";");
    expect(detectDelimiter("Rua\nA; 10\nB; 2")).toBe("\t");
    expect(detectDelimiter('Produto;Medida\nTubo;"3/4\nB;1')).toBe(";");
    // Quoted text says nothing about the delimiter, whichever ones it holds.
    const cities = 'Name,"City; State"\nMary,"Seattle; WA"';
    expect(detectDelimiter(cities)).toBe(",");
    expect(detectDelimiter(cities.replaceAll(",", "\t"))).toBe("\t");
    expect(detectDelimiter('Nome;"Taxa, R$"\nCentro;"5, 10"')).toBe(";");
    expect(detectDelimiter('Tipo, uso;Medida\nTubo;1/2"\nCano;3/4"')).toBe(";");
  });
});

describe("numbers and dates by what the file proves", () => {
  test.each([
    [["10,5", "1.234"], ","],
    [["1.234,56"], ","],
    [["1.234.567"], ","],
    [["10.5", "1,234"], "."],
    [["1.234", "7"], null],
    [["10,5", "10.5"], null],
  ] as const)("%p proves %p", (texts, mark) => {
    expect(inferDecimal([...texts])).toBe(mark);
  });

  test.each([
    ["1.234", ",", 1234],
    ["1.234,5", ",", 1234.5],
    ["1,234", ",", 1.234],
    ["1,234", ".", 1234],
    ["-1.234.567", ",", -1234567],
    ["-0,125", ",", -0.125],
    ["10.5", ",", "errors.dataTableNotNumber"],
    ["0.500", ",", "errors.dataTableNotNumber"],
    ["0,500", ".", "errors.dataTableNotNumber"],
    ["7", null, 7],
    ["10,5", null, "errors.dataTableAmbiguousNumber"],
    ["grátis", null, "errors.dataTableNotNumber"],
    ["1.234", null, "errors.dataTableAmbiguousNumber"],
    ["1.23,4", ",", "errors.dataTableNotNumber"],
  ] as const)("%p with decimal %p is %p", (raw, decimal, value) => {
    const cell = parseCsvCell({ type: "number", options: [] }, raw, {
      decimal,
      dates: null,
    });
    expect(cell.ok ? cell.value : cell.problem.key).toBe(value);
  });

  test.each([
    ["31/12/2026", null, "2026-12-31"],
    ["5/4/2026", "dmy", "2026-04-05"],
    ["5/4/2026", "mdy", "2026-05-04"],
    ["4/4/2026", null, "2026-04-04"],
    ["5/4/2026", null, "errors.dataTableAmbiguousDate"],
    ["31/12/2026", "mdy", "errors.dataTableNotDate"],
    ["31/02/2026", "dmy", "errors.dataTableNotDate"],
    ["2026-12-31", "dmy", "2026-12-31"],
  ] as const)("date %p read as %p is %p", (raw, dates, value) => {
    const cell = parseCsvCell({ type: "date", options: [] }, raw, {
      decimal: null,
      dates,
    });
    expect(cell.ok ? cell.value : cell.problem.key).toBe(value);
  });

  test("one date past the 12th settles the order of the file", () => {
    expect(inferDateOrder(["5/4/2026", "13/4/2026"])).toBe("dmy");
    expect(inferDateOrder(["5/4/2026", "4/13/2026"])).toBe("mdy");
    expect(inferDateOrder(["5/4/2026"])).toBeNull();
  });
});

describe("out and back", () => {
  const rows: RowData[] = [
    { t: "=1+1", n: 1.125, b: true, d: "2026-05-04", o: "=Sim" },
    { t: "'=já com apóstrofo", n: 1234, b: false },
    { t: "''-x", n: -0.5 },
    { t: "'90s", n: 999_999_999_999_999 },
    { t: '"aspas", vírgula; e\nlinha', n: 0.000001 },
    { t: "+5511", o: "Não" },
    {},
    { t: "a\tb", n: 100.25 },
  ];

  test.each([
    [",", "."],
    [";", ","],
    ["\t", ","],
    [",", ","],
  ] as const)(
    "every value survives %p with decimal %p",
    (delimiter, decimal) => {
      const csv = writeCsv(COLUMNS, rows, delimiter, decimal);
      expect(detectDelimiter(csv)).toBe(delimiter);
      const back = plan(csv, { records: records(csv, delimiter) });
      expect(back.problems).toEqual([]);
      expect(back.inserts).toEqual(rows);
    },
  );

  test("a table of one column keeps its empty rows, and a name like a formula", () => {
    const one = [column("x", "=Total", "text")];
    const csv = writeCsv(one, [{}, { x: "a" }, {}], ",", ".");
    const back = plan(csv, { columns: one });
    expect(back.headers).toEqual([
      { header: "=Total", column: "=Total", ignored: false },
    ]);
    expect(back.inserts).toEqual([{}, { x: "a" }, {}]);
  });

  test.each([
    ["number", [{ x: 10.5 }, { x: 3 }]],
    ["text", [{ x: "Rua A, 10" }, { x: "abc," }, { x: "a;b" }]],
  ] as const)(
    "a table of one %s column comes back with the delimiter detected",
    (type, values) => {
      const one = [column("x", "Nome; completo, em linha", type)];
      for (const delimiter of [";", ","] as const) {
        const csv = writeCsv(one, [...values], delimiter, ",");
        const read = records(csv, detectDelimiter(csv));
        expect(plan("", { columns: one, records: read }).inserts).toEqual([
          ...values,
        ]);
      }
    },
  );

  test("the file never holds a cell a spreadsheet would run", () => {
    const csv = writeCsv(COLUMNS, rows, ",", ".");
    const texts = records(csv).flatMap((r) => [r.fields[0], r.fields[4]]);
    expect(texts.filter((x) => /^[=+\-@\t\r]/.test(x ?? ""))).toEqual([]);
  });

  test("the apostrophes taken off are counted", () => {
    expect(plan("Texto\n'=1\n'90s\n=2").unguarded).toBe(1);
  });
});

describe("what a file would do", () => {
  test("every problem is told with its line, its column and its reason", () => {
    const p = plan(
      "Texto,Número,Ativo\nok,1,sim\na,grátis,talvez\nb,2,não,sobra\n",
    );
    expect(problems(p)).toEqual([
      [3, "Número", "errors.dataTableNotNumber"],
      [3, "Ativo", "errors.dataTableNotBoolean"],
      [4, null, "errors.dataTableCsvExtraFields"],
    ]);
    expect(p.inserts).toHaveLength(1);
  });

  test("a decimal mark the file leaves open is asked for once, and the choice settles every line", () => {
    const csv = "Número\n1.234\n5\n2.500\ngrátis";
    expect(problems(plan(csv))).toEqual([
      [2, "Número", "errors.dataTableAmbiguousNumber"],
      [5, "Número", "errors.dataTableNotNumber"],
    ]);
    const numbers = (decimal: "," | ".") =>
      plan("Número\n1.234\n5\n2.500", { decimal }).inserts.map((r) => r.n);
    expect(numbers(",")).toEqual([1234, 5, 2500]);
    expect(numbers(".")).toEqual([1.234, 5, 2.5]);
  });

  test("a refused number is told to be written with the file's own mark", () => {
    expect(
      plan("Número\ngrátis", { decimal: "," }).problems[0]?.problem.message,
    ).toContain("1234,56");
  });

  test("problems past the 50th are counted and not listed", () => {
    const p = plan(`Número\n${"x\n".repeat(60)}`);
    expect(p.problems).toHaveLength(50);
    expect(p.problemCount).toBe(60);
  });

  test("a header that names no column has to be decided", () => {
    const csv = "TEXTO,Custo,\na,9,\n";
    expect(problems(plan(csv))).toEqual([
      [1, "Custo", "errors.dataTableCsvHeaderUnknown"],
    ]);
    const mapped = plan(csv, {
      mapping: [{ header: "custo", column: "Número" }],
    });
    expect(mapped.inserts).toEqual([{ t: "a", n: 9 }]);
    const left = plan(csv, { mapping: [{ header: "Custo", column: null }] });
    expect(left.inserts).toEqual([{ t: "a" }]);
  });

  test("two headers for one column, or one header twice, are refused", () => {
    expect(
      problems(
        plan("Texto,Outro\na,b", {
          mapping: [{ header: "Outro", column: "Texto" }],
        }),
      ),
    ).toEqual([[1, "Outro", "errors.dataTableCsvColumnTwice"]]);
    expect(problems(plan("Texto,texto\na,b"))).toEqual([
      [1, "texto", "errors.dataTableCsvHeaderRepeated"],
    ]);
  });

  test("a line that ends early leaves the missing cells alone on an update", () => {
    const rows = [{ id: 1n, data: { t: "a", n: 5 } }];
    const update = (text: string) =>
      plan(text, { key: COLUMNS.find((c) => c.id === "t"), rows });
    expect([...update("Texto,Número\na").updates]).toEqual([]);
    expect(update("Texto,Número\na").unchanged).toBe(1);
    expect([...update("Texto,Número\na,").updates]).toEqual([[1n, { t: "a" }]]);
  });

  test("a line with content only in left-out columns is refused, a blank row is not", () => {
    const mapping = [{ header: "Nota", column: null }];
    const p = plan('Texto,Nota\na,x\n,Total: 2\n"",', { mapping });
    expect(problems(p)).toEqual([[3, null, "errors.dataTableCsvNothingKept"]]);
    expect(plan('Texto\n""').inserts).toEqual([{}]);
  });

  test("a repeated header can be left out, and an undecided one is told apart", () => {
    const p = plan("Texto,Custo,custo,Extra\na,1,2,3", {
      mapping: [{ header: "Custo", column: null }],
    });
    expect(problems(p)).toEqual([
      [1, "Extra", "errors.dataTableCsvHeaderUnknown"],
    ]);
    expect(p.headers.map((h) => h.ignored)).toEqual([false, true, true, false]);
    expect(p.inserts).toEqual([{ t: "a" }]);
  });

  test("a required column the file leaves empty is refused", () => {
    const [t, n] = COLUMNS as [DataTableColumn, DataTableColumn];
    const p = plan("Número\n1", { columns: [{ ...t, required: true }, n] });
    expect(problems(p)).toEqual([[2, "Texto", "errors.dataTableCsvRequired"]]);
    expect(p.inserts).toEqual([]);
  });

  test("a row the store would refuse for its size is told by its line", () => {
    const wide = Array.from({ length: 5 }, (_, i) =>
      column(`c${i}`, `C${i}`, "text"),
    );
    const csv = (n: number) =>
      `C0,C1,C2,C3,C4\n${wide.map(() => "x".repeat(n)).join(",")}`;
    expect(plan(csv(800), { columns: wide }).inserts).toHaveLength(1);
    expect(problems(plan(csv(900), { columns: wide }))).toEqual([
      [2, null, "errors.dataTableCsvRowTooBig"],
    ]);
  });

  test("an update changes the row of its key, adds the rest and leaves other columns alone", () => {
    const key = COLUMNS[0] as DataTableColumn;
    const rows = [
      { id: 1n, data: readRowData({ t: "Café", n: 5, o: "Não" }) },
      { id: 2n, data: readRowData({ t: "Chá", n: 6 }) },
      { id: 3n, data: readRowData({ t: "Bolo", n: 7 }) },
    ];
    const p = plan("Texto,Número\nCAFE,9\nChá,6\nSuco,8\nBolo,\n", {
      rows,
      key,
    });
    expect([...p.updates]).toEqual([
      [1n, { t: "CAFE", n: 9, o: "Não" }],
      [3n, { t: "Bolo" }],
    ]);
    expect(p.inserts).toEqual([{ t: "Suco", n: 8 }]);
    expect(p.unchanged).toBe(1);
  });

  test("a key that is empty, repeated or not unique in the table is refused", () => {
    const key = COLUMNS[0] as DataTableColumn;
    const rows = [
      { id: 1n, data: { t: "x" } },
      { id: 2n, data: { t: "X" } },
    ];
    const p = plan("Texto,Número\n,1\na,1\nA,2\nx,3", { rows, key });
    expect(problems(p)).toEqual([
      [1, "Texto", "errors.dataTableCsvKeyNotUnique"],
      [2, "Texto", "errors.dataTableCsvKeyEmpty"],
      [4, "Texto", "errors.dataTableCsvKeyRepeated"],
    ]);
    // Repeated in the table is refused whatever the file names, and once however often it repeats.
    const thrice = [...rows, { id: 3n, data: { t: "x" } }];
    expect(problems(plan("Texto,Número\nb,1", { rows: thrice, key }))).toEqual([
      [1, "Texto", "errors.dataTableCsvKeyNotUnique"],
    ]);
    expect(problems(plan("Número\n1", { rows, key }))).toEqual([
      [1, "Texto", "errors.dataTableCsvKeyMissing"],
    ]);
  });
});

test("a new table's columns are suggested by every value under them", () => {
  const csv = [
    "Produto;Preço;CEP;Ativo;Validade;Código;Vazio;",
    "Pão;1.234;01310100;sim;5/4/2026;12345678901234567;;",
    "Bolo;10,50;04538133;VERDADEIRO;2026-12-31;1;;",
  ].join("\r\n");
  expect(suggestColumns(csv)).toEqual([
    { header: "Produto", name: "Produto", type: "text" },
    { header: "Preço", name: "Preço", type: "number" },
    { header: "CEP", name: "CEP", type: "text" },
    { header: "Ativo", name: "Ativo", type: "boolean" },
    { header: "Validade", name: "Validade", type: "date" },
    { header: "Código", name: "Código", type: "text" },
    { header: "Vazio", name: "Vazio", type: "text" },
  ]);
});

test("a header too long for a column's name is shortened and kept as the file has it", () => {
  const header = "x".repeat(50);
  expect(suggestColumns(`${header}\n1`)).toEqual([
    { header, name: "x".repeat(40), type: "number" },
  ]);
});
