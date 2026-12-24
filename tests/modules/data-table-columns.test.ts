import { describe, expect, test } from "bun:test";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { normalizeToolName } from "@/graph/tools/toolName";
import { AppError } from "@/lib/errors";
import {
  type ColumnType,
  cellText,
  type DataTableColumn,
  dateSpellings,
  foldText,
  numberSpellings,
  parseCell,
  type RowData,
} from "@/modules/data-tables/columns";
import {
  dataTableToolNames,
  isDataTableSlug,
  numberedSlug,
  slugifyDataTableName,
  slugUsesBuiltInName,
} from "@/modules/data-tables/slug";
import {
  moveRows,
  normalizeColumns,
  rowsMatter,
} from "@/modules/data-tables/structure";

const column = (
  type: ColumnType,
  over: Partial<DataTableColumn> = {},
): DataTableColumn => ({
  id: "c1",
  name: "Coluna",
  type,
  required: false,
  description: null,
  options: [],
  agentVisible: true,
  ...over,
});

const value = (type: ColumnType, raw: unknown, options: string[] = []) => {
  const read = parseCell({ type, options }, raw);
  return read.ok ? read.value : read.problem.key;
};

function refusalOf(run: () => unknown): AppError {
  try {
    run();
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("nothing was refused");
}

describe("the canonical form of a cell", () => {
  test.each([
    ["text", "  Pão\r\nfrancês ", "Pão\nfrancês"],
    ["text", "   ", null],
    ["text", null, null],
    ["number", 10.5, 10.5],
    ["number", "1.234", 1.234],
    ["number", "1234.56", 1234.56],
    ["number", "0.125", 0.125],
    ["number", "-3", -3],
    ["number", "", null],
    ["boolean", "Sim", true],
    ["boolean", "não", false],
    ["boolean", false, false],
    ["date", "2028-02-29", "2028-02-29"],
  ] as const)("%s %p is stored as %p", (type, raw, stored) => {
    expect(value(type, raw)).toBe(stored);
  });

  test.each([
    ["number", "18,9", "errors.dataTableNotNumber"],
    ["number", "1,234", "errors.dataTableNotNumber"],
    ["number", "R$ 10", "errors.dataTableNotNumber"],
    ["number", "1e5", "errors.dataTableNotNumber"],
    ["number", "1.234,56", "errors.dataTableNotNumber"],
    ["number", "12345678901234567", "errors.dataTableNumberTooLong"],
    ["number", 0.1 + 0.2, "errors.dataTableNumberTooLong"],
    ["number", Number.POSITIVE_INFINITY, "errors.dataTableNumberTooLong"],
    ["number", 1e300, "errors.dataTableNumberTooLong"],
    ["number", 1e-300, "errors.dataTableNumberTooLong"],
    ["number", true, "errors.dataTableExpectsNumber"],
    ["boolean", "talvez", "errors.dataTableNotBoolean"],
    ["boolean", 1, "errors.dataTableExpectsBoolean"],
    ["date", "2026-02-29", "errors.dataTableNotDate"],
    ["date", "31/12/2026", "errors.dataTableNotDate"],
    ["text", 12, "errors.dataTableExpectsText"],
    ["text", "a\u0000b", "errors.unstorableReason"],
    ["text", "x".repeat(1001), "errors.dataTableCellTooLong"],
  ] as const)("%s %p is refused with %s", (type, raw, key) => {
    expect(value(type, raw)).toBe(key);
  });

  test("an option matches without case or accents and is stored as the option is spelled", () => {
    expect(value("option", "disponivel", ["Disponível", "Esgotado"])).toBe(
      "Disponível",
    );
    expect(value("option", "outro", ["Disponível"])).toBe(
      "errors.dataTableNotOption",
    );
  });

  test("a stored cell written out reads back as itself", () => {
    for (const [type, stored] of [
      ["number", 1234.56],
      ["number", 0.000001],
      ["number", 999_999_999_999_999],
      ["boolean", true],
      ["date", "2026-12-31"],
      ["text", "a\nb"],
    ] as const) {
      expect(value(type, cellText(stored))).toBe(stored);
    }
  });

  test("text is compared without case, accents or runs of space", () => {
    expect(foldText("  Água   Fria\n")).toBe("agua fria");
  });
});

describe("the columns of a table", () => {
  const written = [
    { name: "Produto", type: "text" as const, required: true },
    { name: "Preço", type: "number" as const },
  ];

  test("a column keeps its id through a rename by id and through a list matched by name", () => {
    const first = normalizeColumns(written, []);
    const [product, price] = first as [DataTableColumn, DataTableColumn];
    expect(product.id).not.toBe(price.id);

    const renamed = normalizeColumns(
      [{ id: price.id, name: "Valor", type: "number" }],
      first,
    );
    expect(renamed[0]).toMatchObject({ id: price.id, name: "Valor" });

    const byName = normalizeColumns([{ name: "preco", type: "number" }], first);
    expect(byName[0]?.id).toBe(price.id);
  });

  test("a new column named like one renamed in the same save is a new column", () => {
    const first = normalizeColumns(written, []);
    const id = (first[1] as DataTableColumn).id;
    const next = normalizeColumns(
      [
        { name: "Preço", type: "number" },
        { id, name: "Preço antigo", type: "number" },
      ],
      first,
    );
    expect(next[1]?.id).toBe(id);
    expect(next[0]?.id).not.toBe(id);
  });

  test("a null id is a new column even under the name of a stored one, and the stored one is lost", () => {
    const first = normalizeColumns(written, []);
    const old = (first[1] as DataTableColumn).id;
    const next = normalizeColumns(
      [
        { name: "Produto", type: "text" },
        { id: null, name: "Preço", type: "number" },
      ],
      first,
    );
    expect(next[0]?.id).toBe(first[0]?.id as string);
    expect(next[1]?.id).toBeString();
    expect(next[1]?.id).not.toBe(old);
    const rows = [
      { id: 1n, data: { [first[0]?.id as string]: "x", [old]: 5 } },
    ];
    expect(rowsMatter(first, next)).toBe(true);
    expect(moveRows(rows, first, next).lost).toEqual([
      { column: "Preço", count: 1 },
    ]);
  });

  test("a hidden column matched by name stays hidden when the list does not say", () => {
    const first = normalizeColumns(
      [{ name: "Custo", type: "number", agentVisible: false }],
      [],
    );
    const next = normalizeColumns([{ name: "custo", type: "number" }], first);
    expect(next[0]).toMatchObject({ id: first[0]?.id, agentVisible: false });
  });

  test.each([
    ["no column at all", [], "errors.dataTableNoColumns"],
    [
      "the same name in another spelling",
      [
        { name: "Preço", type: "text" },
        { name: "PRECO", type: "text" },
      ],
      "errors.dataTableColumnRepeated",
    ],
    [
      "a name that sets the prototype",
      [{ name: "__proto__", type: "text" }],
      "errors.dataTableColumnNameReserved",
    ],
    [
      "a name of two lines",
      [{ name: "a\nb", type: "text" }],
      "errors.dataTableColumnNameOneLine",
    ],
    [
      "an option column without options",
      [{ name: "a", type: "option", options: [" "] }],
      "errors.dataTableOptionsMissing",
    ],
    [
      "two options that read the same",
      [{ name: "a", type: "option", options: ["Não", "nao"] }],
      "errors.dataTableOptionRepeated",
    ],
    [
      "an id of no column",
      [{ id: "zzz", name: "a", type: "text" }],
      "errors.dataTableColumnUnknown",
    ],
  ])("refuses %s", (_what, columns, reason) => {
    const refusal = refusalOf(() => normalizeColumns(columns, []));
    expect(refusal.translatedParams?.reason?.key).toBe(reason as never);
    expect(refusal.field).toBe("columns");
  });

  test("the 31st column is refused with both numbers", () => {
    const columns = Array.from({ length: 31 }, (_, i) => ({
      name: `c${i}`,
      type: "text",
    }));
    const refusal = refusalOf(() => normalizeColumns(columns, []));
    expect(refusal.message).toContain("31");
    expect(refusal.message).toContain("30");
  });
});

describe("moving rows to new columns", () => {
  const rows: { id: bigint; data: RowData }[] = [
    { id: 1n, data: { c1: "10.5" } },
    { id: 2n, data: { c1: "20" } },
    { id: 3n, data: {} },
  ];

  test("a type change converts every cell that converts", () => {
    const move = moveRows(rows, [column("text")], [column("number")]);
    expect([...move.changed]).toEqual([
      [1n, { c1: 10.5 }],
      [2n, { c1: 20 }],
    ]);
    expect(move.lost).toEqual([]);
  });

  test("a value the new type does not take refuses the change, counted and shown", () => {
    const bad = [...rows, { id: 4n, data: { c1: "a combinar" } }];
    const refusal = refusalOf(() =>
      moveRows(bad, [column("text")], [column("number")]),
    );
    expect(refusal.translationKey).toBe("errors.dataTableTypeUnfit");
    expect(refusal.translationParams).toMatchObject({
      count: 1,
      examples: '"a combinar"',
    });
  });

  test.each([
    ["1.234", "1234", "1.2340"],
    [" -12.500 ", "-12500", "-12.5000"],
  ])(
    "text that reads two ways, %p, refuses the change to number and says how to write it",
    (text, whole, decimal) => {
      const bad = [
        ...rows,
        { id: 4n, data: { c1: text } },
        { id: 5n, data: { c1: "0.125" } },
      ];
      for (const type of ["text", "option"] as const) {
        const from = column(type, { options: type === "option" ? [text] : [] });
        const refusal = refusalOf(() =>
          moveRows(bad, [from], [column("number")]),
        );
        expect(refusal.translationKey).toBe("errors.dataTableTypeAmbiguous");
        expect(refusal.translationParams).toMatchObject({
          count: 1,
          examples: `"${text.trim()}"`,
          whole,
          decimal,
        });
      }
    },
  );

  test("text with a comma does not become a number either", () => {
    const refusal = refusalOf(() =>
      moveRows(
        [{ id: 1n, data: { c1: "10,5" } }],
        [column("text")],
        [column("number")],
      ),
    );
    expect(refusal.translationParams).toMatchObject({ examples: '"10,5"' });
  });

  test.each([
    "007",
    "-012",
    "+5511",
    "7891000315507123",
    "35200114200166000187",
    "0.1234567890123456",
    "1e5",
    "12E3",
    "1 234",
  ])(
    "a code as text, %p, refuses the change to number, which would store another value",
    (text) => {
      for (const type of ["text", "option"] as const) {
        const from = column(type, { options: type === "option" ? [text] : [] });
        const refusal = refusalOf(() =>
          moveRows(
            [{ id: 1n, data: { c1: text } }],
            [from],
            [column("number")],
          ),
        );
        expect(refusal.translationKey).toBe("errors.dataTableTypeUnfit");
        expect(refusal.translationParams).toMatchObject({
          count: 1,
          examples: `"${text}"`,
        });
      }
    },
  );

  test("text that is the number it says still converts", () => {
    for (const [text, n] of [
      ["10.50", 10.5],
      ["0", 0],
      ["-0", 0],
      ["0.5", 0.5],
      ["999999999999999", 999999999999999],
    ] as const) {
      const move = moveRows(
        [{ id: 1n, data: { c1: text } }],
        [column("text")],
        [column("number")],
      );
      expect([text, move.changed.get(1n)]).toEqual([text, { c1: n }]);
    }
  });

  test("a number already stored is not text to be read again", () => {
    const stored = [{ id: 1n, data: { c1: 1.234 } }];
    const kept = moveRows(
      stored,
      [column("number")],
      [column("number", { name: "Valor" })],
    );
    expect(kept.changed.size).toBe(0);
  });

  test("a column cannot become required while a row has it empty", () => {
    const refusal = refusalOf(() =>
      moveRows(rows, [column("text")], [column("text", { required: true })]),
    );
    expect(refusal.translationParams).toMatchObject({ count: 1 });
  });

  test("removing a filled column and a used option reports what is lost", () => {
    const option = (options: string[]) =>
      column("option", { id: "c2", name: "Estado", options });
    const filled: { id: bigint; data: RowData }[] = [
      { id: 1n, data: { c1: "a", c2: "Novo" } },
      { id: 2n, data: { c2: "Usado" } },
    ];
    const move = moveRows(
      filled,
      [column("text"), option(["Novo", "Usado"])],
      [option(["novo"])],
    );
    expect(move.lost).toEqual([
      { column: "Coluna", count: 1 },
      { column: "Estado", count: 1 },
    ]);
    // The option kept under another spelling takes its cells along.
    expect([...move.changed]).toEqual([
      [1n, { c2: "novo" }],
      [2n, {}],
    ]);
  });
});

test("a date that becomes text is rewritten, so a lookup by text finds it", () => {
  const before = column("date");
  const after = column("text");
  const move = moveRows(
    [{ id: 1n, data: { c1: "2026-12-31" } }],
    [before],
    [after],
  );
  expect([...move.changed]).toEqual([[1n, { c1: "2026-12-31" }]]);
});

test.each([
  ["18,9", ["18.9"]],
  ["1.234,5", ["1234.5"]],
  ["1,234.5", ["1234.5"]],
  ["1.234", ["1234"]],
  ["1.23", []],
  ["1,5", ["1.5"]],
  ["-3,2", ["-3.2"]],
  ["café", []],
])("a number typed as %p may be stored as %p", (typed, stored) => {
  expect(numberSpellings(typed)).toEqual(stored);
});

test.each([
  ["31/01/2027", ["2027-01-31"]],
  ["1/31/27", ["27-01-31"]],
  ["5/4/85", ["85-04-05", "85-05-04"]],
  ["5/4/2026", ["2026-04-05", "2026-05-04"]],
  ["31/01", ["-01-31"]],
  ["2027-01-31", []],
])("a date typed as %p may be stored as %p", (typed, stored) => {
  expect(dateSpellings(typed)).toEqual(stored);
});

describe("the slug of a table", () => {
  test("is a tool name in every spelling of the table's name", () => {
    expect(slugifyDataTableName("Preços & Fretes 2026")).toBe(
      "precos_fretes_2026",
    );
    expect(slugifyDataTableName("2026")).toBe("t_2026");
    expect(slugifyDataTableName("★")).toBe("tabela");
    const long = slugifyDataTableName("a".repeat(100));
    for (const name of dataTableToolNames(numberedSlug(long, 12))) {
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });

  test("holds only names a tool can be compared with", () => {
    for (const slug of ["a", "precos_2026", "a1_b2_c3"]) {
      expect(isDataTableSlug(slug)).toBe(true);
      expect(dataTableToolNames(slug).map(normalizeToolName)).toEqual(
        dataTableToolNames(slug),
      );
    }
    for (const slug of ["a__b", "orders_", "_a", "2a", "A", ""]) {
      expect(isDataTableSlug(slug)).toBe(false);
    }
    expect(isDataTableSlug(numberedSlug(`${"a".repeat(37)}_bc`, 2))).toBe(true);
  });

  test("never lands on a built-in tool", () => {
    expect(slugUsesBuiltInName("contact")).toBe(true);
    expect(slugUsesBuiltInName("precos")).toBe(false);
  });

  test("no built-in tool takes a prefix the tables answer under", () => {
    expect(NATIVE_TOOL_NAMES.filter((n) => /^(query|insert)_/.test(n))).toEqual(
      [],
    );
    expect(NATIVE_TOOL_NAMES.filter((n) => n.startsWith("update_"))).toEqual([
      "update_kanban_task",
      "update_contact",
    ]);
  });
});
