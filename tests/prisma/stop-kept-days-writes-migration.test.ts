import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// Nothing fills the dashboard's kept days any more; the two tables, which this file empties, go in a
// later one (drop-kept-days-migration.test.ts). What is left is read from the migrated database. The file
// itself runs statement by statement, as Prisma sends it, on a PROBE database, since the suite's has
// nothing left for it to remove.

const MIGRATION =
  "prisma/migrations/20261228100000_stop_kept_days_writes/migration.sql";
const suUrl = process.env.MIGRATION_DATABASE_URL;
const PROBE_DB = `fazerai_keptdays_${process.pid}`;

let dbUp = false;
let su: Client | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as Client;

// Each trigger the earlier migrations left, by table, with its function.
const TRIGGERS: [table: string, trigger: string, fn: string][] = [
  ["approval_queue_items", "dashboard_dirty", "dashboard_dirty_suggestion"],
  ["conversations", "dashboard_dirty", "dashboard_dirty_conversation"],
  [
    "detached_threads",
    "dashboard_dirty_update",
    "dashboard_dirty_detached_thread",
  ],
  [
    "detached_threads",
    "dashboard_dirty_delete",
    "dashboard_dirty_detached_thread",
  ],
  ["execution_logs", "dashboard_dirty", "dashboard_dirty_row"],
  ["execution_logs", "dashboard_dirty_swept_transfer", "dashboard_dirty_row"],
  ["inboxes", "dashboard_dirty", "dashboard_dirty_inbox"],
  ["llm_usage", "dashboard_dirty", "dashboard_dirty_row"],
  ["tenants", "dashboard_dirty_tenant_gone", "dashboard_dirty_tenant_gone"],
  [
    "dashboard_dirty",
    "dashboard_dirty_tenant_alive",
    "dashboard_dirty_tenant_alive",
  ],
];
const TABLES = [...new Set(TRIGGERS.map(([table]) => table)), "dashboard_days"];

async function statements(): Promise<string[]> {
  const text = (await Bun.file(MIGRATION).text()).replace(/--.*$/gm, "");
  return text
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

async function values(c: Client, sql: string): Promise<string[]> {
  return (await c.query<{ v: string }>(sql)).rows.map((r) => r.v);
}

async function writers(c: Client) {
  return {
    triggers: await values(
      c,
      "SELECT tgrelid::regclass || '.' || tgname AS v FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'dashboard\\_dirty%' ORDER BY 1",
    ),
    functions: await values(
      c,
      "SELECT proname::text AS v FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND prosrc ~ 'dashboard_(dirty|days)' OR proname LIKE 'dashboard\\_dirty%' ORDER BY 1",
    ),
  };
}

async function left(c: Client) {
  return {
    ...(await writers(c)),
    rows: await values(
      c,
      "SELECT 'dirty' AS v FROM dashboard_dirty UNION ALL SELECT 'days' FROM dashboard_days",
    ),
  };
}
const NOTHING = { triggers: [], functions: [], rows: [] };

// A database with what the file names, a row in each table it empties, and `run` on it.
async function onProbe(run: (c: Client) => Promise<void>): Promise<void> {
  await suDb.query(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`);
  await suDb.query(`CREATE DATABASE ${PROBE_DB}`);
  const url = new URL(suUrl as string);
  url.pathname = `/${PROBE_DB}`;
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  try {
    for (const table of TABLES)
      await c.query(`CREATE TABLE ${table} (id bigserial PRIMARY KEY)`);
    for (const table of ["dashboard_dirty", "dashboard_days"])
      await c.query(`INSERT INTO ${table} DEFAULT VALUES`);
    for (const fn of new Set(TRIGGERS.map(([, , f]) => f)))
      await c.query(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`,
      );
    for (const [table, trigger, fn] of TRIGGERS)
      await c.query(
        `CREATE TRIGGER ${trigger} AFTER DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
    await run(c);
  } finally {
    await c.end();
  }
}

describe.skipIf(!dbUp)("migration: nothing fills the kept days", () => {
  afterAll(async () => {
    await suDb.query(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`);
    await suDb.end();
  });

  test("a migrated database has no trigger or function that names the kept days", async () => {
    expect(await writers(suDb)).toEqual({ triggers: [], functions: [] });
  });

  test("the triggers that feed the handoff facts are still there", async () => {
    const { rows } = await suDb.query<{ fn: string }>(
      "SELECT DISTINCT tgfoid::regproc::text AS fn FROM pg_trigger WHERE tgrelid = 'execution_logs'::regclass AND NOT tgisinternal AND tgfoid::regproc::text LIKE '%dashboard\\_log\\_fact%' ORDER BY 1",
    );
    expect(rows.map((r) => r.fn)).toEqual([
      "dashboard_log_fact_delete",
      "dashboard_log_fact_insert",
      "dashboard_log_fact_truncate",
      "dashboard_log_fact_update",
    ]);
  });

  test("it removes every trigger and function and empties both tables, and runs again on nothing", async () => {
    await onProbe(async (c) => {
      expect((await left(c)).triggers).toHaveLength(TRIGGERS.length);
      for (let run = 0; run < 2; run++) {
        for (const s of await statements()) await c.query(s);
        expect(await left(c)).toEqual(NOTHING);
      }
    });
  });

  // It commits several times, so a deploy can stop between any two of its transactions.
  test("stopped after any of its transactions, it finishes when run again from the top", async () => {
    const all = await statements();
    const commits = all.flatMap((s, i) => (s === "COMMIT" ? [i] : []));
    await onProbe(async (c) => {
      for (const end of commits)
        for (const s of all.slice(0, end + 1)) await c.query(s);
      expect(await left(c)).toEqual(NOTHING);
    });
    expect(commits).toHaveLength(TABLES.length + 2);
  });

  // The earlier release serves while this runs, and takes these tables in its own order.
  test("no transaction holds two tables, read from the locks it takes", async () => {
    await onProbe(async (c) => {
      const held: string[][] = [];
      for (const s of await statements()) {
        if (s === "COMMIT") {
          const { rows } = await c.query<{ t: string }>(
            "SELECT DISTINCT c.relname::text AS t FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = pg_backend_pid() AND c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace",
          );
          held.push(rows.map((r) => r.t));
        }
        await c.query(s);
      }
      expect(held.filter((t) => t.length > 1)).toEqual([]);
      expect(new Set(held.flat())).toEqual(new Set(TABLES));
    });
  });
});
