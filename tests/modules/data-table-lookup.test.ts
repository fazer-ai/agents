import { describe, expect, test } from "bun:test";
import { AppError } from "@/lib/errors";
import {
  agentColumns,
  type LookupFilter,
  lookupAnswer,
  lookupDescription,
  lookupText,
  planLookup,
} from "@/modules/data-tables/lookup";
import { normalizeColumns } from "@/modules/data-tables/structure";

// What an agent's lookup accepts and what the model reads back, without a database.

const COLUMNS = normalizeColumns(
  [
    { name: "Produto", type: "text" },
    { name: "Preço", type: "number" },
    { name: "Validade", type: "date" },
    { name: "Ativo", type: "boolean" },
    { name: "Situação", type: "option", options: ["Disponível", "Esgotado"] },
    { name: "Margem", type: "number", agentVisible: false },
  ],
  [],
);
const VISIBLE = agentColumns(COLUMNS);

const one = (column: string, op: LookupFilter["op"], value?: string | number) =>
  planLookup(VISIBLE, { filters: [{ column, op, value }] }).conditions[0]
    ?.value;

function refused(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof AppError) return e.message;
    throw e;
  }
  throw new Error("nothing was refused");
}

describe("the conditions of a lookup", () => {
  test("columns and values are read whatever their case and accents", () => {
    expect(one("PRODUTO", "contains", "  AÇAÍ ")).toBe("acai");
    expect(one("preco", "gte", "1234.50")).toBe(1234.5);
    expect(one("Preço", "eq", "1.234")).toBe(1.234);
    expect(one("Preço", "eq", -14.5)).toBe(-14.5);
    expect(one("Produto", "eq", 2026)).toBe("2026");
    expect(one("situacao", "eq", "disponivel")).toBe("disponivel");
    expect(one("Situação", "contains", "dispo")).toBe("dispo");
    expect(one("Ativo", "eq", "true")).toBe(true);
    expect(one("Validade", "lt", "2027-01-31")).toBe("2027-01-31");
    expect(one("Preço", "is_empty")).toBeNull();
  });

  test("a hidden column reads exactly like one that does not exist", () => {
    const hidden = refused(() => one("Margem", "gt", "1"));
    const missing = refused(() => one("Nada", "gt", "1"));
    expect(hidden.replace("Margem", "Nada")).toBe(missing);
    expect(missing).toContain("Produto, Preço, Validade, Ativo, Situação.");
    expect(refused(() => planLookup(VISIBLE, { orderBy: "margem" }))).toContain(
      'no column "margem"',
    );
  });

  test.each([
    ["Preço", "gt", "1,5", "write it like 1234.56"],
    ["Preço", "gt", "1.234,56", "write it like 1234.56"],
    ["Preço", "gt", "abc", "not a number"],
    ["Preço", "contains", "1", "It takes: eq, gt, gte, lt, lte, is_empty"],
    ["Produto", "gt", "a", "It takes: eq, contains, is_empty"],
    ["Situação", "eq", "Dispo", "Disponível"],
    ["Produto", "eq", " ", "use is_empty"],
    ["Validade", "eq", "31/01/2027", "Validade"],
  ] as const)("%s %s %p says what it takes", (column, op, value, said) => {
    expect(refused(() => one(column, op, value))).toContain(said);
  });

  test("a null value is no value", () => {
    const plan = (op: "eq" | "is_empty") => () =>
      planLookup(VISIBLE, { filters: [{ column: "Preço", op, value: null }] });
    expect(plan("is_empty")().conditions[0]?.value).toBeNull();
    expect(refused(plan("eq"))).toContain("use is_empty");
  });

  test("a page out of range is brought into it, and too many conditions are refused", () => {
    const plan = (limit?: number, offset?: number) => {
      const p = planLookup(VISIBLE, { limit, offset });
      return [p.limit, p.offset];
    };
    expect(plan()).toEqual([10, 0]);
    expect(plan(0, -3)).toEqual([1, 0]);
    expect(plan(900, 2.7)).toEqual([50, 2]);
    const filters = Array.from({ length: 11 }, () => ({
      column: "Produto",
      op: "is_empty" as const,
    }));
    expect(refused(() => planLookup(VISIBLE, { filters }))).toContain(
      "up to 10 conditions",
    );
  });
});

describe("what the model reads", () => {
  const id = VISIBLE[0]?.id as string;
  const rows = (n: number, chars: number) =>
    Array.from({ length: n }, () => ({ [id]: "x".repeat(chars) }));
  const page = (matched: number, data: ReturnType<typeof rows>) => ({
    matched,
    rows: data,
    revision: 4,
  });

  test("a long page stops at a whole row and says where to go on", () => {
    const answer = lookupAnswer(VISIBLE, page(60, rows(50, 1000)), 5);
    expect(answer.rows.length).toBeGreaterThan(5);
    expect(answer.rows.length).toBeLessThan(12);
    expect(answer.nextOffset).toBe(5 + answer.rows.length);
    const read = JSON.parse(lookupText(answer));
    expect(read).toMatchObject({
      matched: 60,
      next_offset: answer.nextOffset,
      revision: 4,
    });
    expect(read.rows).toEqual(answer.rows);
    expect(read.note).toContain(`offset ${answer.nextOffset}`);
  });

  test("one row larger than the page still comes whole", () => {
    const answer = lookupAnswer(VISIBLE, page(1, rows(1, 20_000)), 0);
    expect(answer.rows).toHaveLength(1);
    expect(answer.nextOffset).toBeNull();
  });

  test("nothing found says not to invent, and a page past the end says so", () => {
    const text = (matched: number, offset: number) =>
      lookupText(lookupAnswer(VISIBLE, page(matched, []), offset));
    expect(text(0, 0)).toContain("do not invent a value");
    expect(text(3, 9)).toContain("only 3 matching rows");
  });

  test("the description names every visible column and counts the details left out", () => {
    const short = lookupDescription({
      name: "Preços",
      description: "Preço de cada produto.",
      columns: VISIBLE,
    });
    expect(short).toContain("one of: Disponível | Esgotado.");
    expect(short).not.toContain("Margem");
    const long = lookupDescription({
      name: "Preços",
      description: null,
      columns: Array.from({ length: 30 }, (_, i) => ({
        ...(VISIBLE[0] as (typeof VISIBLE)[number]),
        name: `Coluna ${i} ${"n".repeat(40)}`,
        description: "d".repeat(200),
      })),
    });
    expect(long.length).toBeLessThanOrEqual(3000);
    expect(long).toContain("- Coluna 29 ");
    expect(long).toMatch(/\(\d+ column details left out for length\.\)$/);
  });
});
