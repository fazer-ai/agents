import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { TABLE_RETENTION, undeclaredTables } from "@/modules/retention/tables";
import { dbProbeFailed } from "@/tests/db-gate";

// Every table of the migrated database says what happens to its rows as time passes
// (src/modules/retention/tables.ts). Read from the catalog and not from `schema.prisma`: a table only a
// migration knows grows like any other.
const suUrl = process.env.MIGRATION_DATABASE_URL;
let tables: string[] | null = null;
if (suUrl) {
  const client = new Client({ connectionString: suUrl });
  try {
    await client.connect();
    // Partitions are left out: their parent is the table.
    const { rows } = await client.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace
          AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        ORDER BY 1`,
    );
    tables = rows.map((r) => r.relname);
  } catch (err) {
    dbProbeFailed(err);
  } finally {
    await client.end().catch(() => {});
  }
}

describe("what happens to the rows of each table", () => {
  test.skipIf(tables === null)(
    "every table is declared in src/modules/retention/tables.ts, and every declared one exists",
    () => {
      expect(undeclaredTables(tables as string[])).toEqual({
        undeclared: [],
        missing: [],
      });
    },
  );

  test("a table on one side only is named", () => {
    expect(undeclaredTables(["a", "new"], ["a", "gone"])).toEqual({
      undeclared: ["new"],
      missing: ["gone"],
    });
  });

  test("a table kept or bounded says why, and one cleaned elsewhere names a file that exists", () => {
    const root = resolve(import.meta.dir, "../..");
    const wrong = Object.entries(TABLE_RETENTION).flatMap(([table, r]) => {
      if ("kept" in r) return r.kept.trim() ? [] : [table];
      if ("bounded" in r) return r.bounded.trim() ? [] : [table];
      if ("cleanedBy" in r && "file" in r.cleanedBy)
        return existsSync(resolve(root, r.cleanedBy.file)) ? [] : [table];
      return [];
    });
    expect(wrong).toEqual([]);
  });

  test("the rows whose absence reopens a message are never deleted by age", () => {
    for (const table of ["message_reply_claims", "reply_dispensals"])
      expect(TABLE_RETENTION[table]).toHaveProperty("kept");
  });

  test("the rules' state per conversation is not declared as limited in size", () => {
    for (const table of ["decision_rule_claims", "decision_rule_states"])
      expect(TABLE_RETENTION[table]).toHaveProperty("kept");
  });
});
