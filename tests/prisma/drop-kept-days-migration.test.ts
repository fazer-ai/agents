import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// The dashboard's two kept-days tables are gone from the migrated database. The file that drops them
// is one statement, and runs on a PROBE database, which holds the tables it names with the one foreign
// key they had.

const MIGRATION =
  "prisma/migrations/20261229220000_drop_kept_days/migration.sql";
const suUrl = process.env.MIGRATION_DATABASE_URL;
const PROBE_DB = `fazerai_dropkeptdays_${process.pid}`;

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

const GIVES_UP = "interval '45 seconds'";
const migrate = async (c: Client, givesUp = GIVES_UP) => {
  const sql = await Bun.file(MIGRATION).text();
  expect(sql.split(GIVES_UP)).toHaveLength(2);
  await c.query(sql.replace(GIVES_UP, () => givesUp));
};

async function keptDays(c: Client): Promise<string[]> {
  const { rows } = await c.query<{ v: string }>(
    "SELECT relname::text AS v FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname ~ '^dashboard_(days|dirty)' ORDER BY 1",
  );
  return rows.map((r) => r.v);
}

async function connect(): Promise<Client> {
  const url = new URL(suUrl as string);
  url.pathname = `/${PROBE_DB}`;
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  return c;
}

async function onProbe(run: (c: Client) => Promise<void>): Promise<void> {
  await suDb.query(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`);
  await suDb.query(`CREATE DATABASE ${PROBE_DB}`);
  // Below the migration's wait for a lock, so a deadlock is found before that wait ends and hides it.
  await suDb.query(`ALTER DATABASE ${PROBE_DB} SET deadlock_timeout = '20ms'`);
  const c = await connect();
  try {
    await c.query("CREATE TABLE tenants (id bigint PRIMARY KEY, name text)");
    await c.query("INSERT INTO tenants VALUES (1, 'a'), (2, 'b')");
    await c.query(
      "CREATE TABLE dashboard_days (id bigserial PRIMARY KEY, tenant_id bigint NOT NULL REFERENCES tenants (id) ON DELETE CASCADE)",
    );
    await c.query(
      "CREATE TABLE dashboard_dirty (id bigserial PRIMARY KEY, tenant_id bigint NOT NULL)",
    );
    for (const table of ["llm_usage", "execution_logs"])
      await c.query(
        `CREATE TABLE ${table} (tenant_id bigint NOT NULL REFERENCES tenants (id) ON DELETE CASCADE)`,
      );
    await run(c);
  } finally {
    await c.end();
  }
}

async function untilWaiting(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rowCount } = await suDb.query(
      "SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted",
      [pid],
    );
    if (rowCount) return;
    await Bun.sleep(10);
  }
  throw new Error("the migration never waited for a lock");
}

describe.skipIf(!dbUp)("migration: the kept days' tables", () => {
  afterAll(async () => {
    await suDb.query(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`);
    await suDb.end();
  });

  test("a migrated database has neither table, nor their sequences and indexes", async () => {
    expect(await keptDays(suDb)).toEqual([]);
  });

  test("it drops both, keeps the workspaces, and runs again on nothing", async () => {
    await onProbe(async (c) => {
      expect(await keptDays(c)).toContain("dashboard_days");
      expect(await keptDays(c)).toContain("dashboard_dirty");
      for (let run = 0; run < 2; run++) {
        await migrate(c);
        expect(await keptDays(c)).toEqual([]);
      }
      expect((await c.query("SELECT id FROM tenants")).rowCount).toBe(2);
    });
  });

  // The earlier release serves while this runs, and the cascade reaches `dashboard_days` with `tenants`
  // already locked.
  test("a workspace deleted meanwhile does not deadlock with it", async () => {
    await onProbe(async (c) => {
      const deleting = await connect();
      try {
        const { rows } = await c.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        await deleting.query("BEGIN");
        await deleting.query("UPDATE tenants SET name = 'gone' WHERE id = 1");
        const migration = migrate(c);
        // Handled below; without this a rejection before that await fails the run on its own.
        migration.catch(() => {});
        await untilWaiting(rows[0]?.pid as number);
        await deleting.query("DELETE FROM tenants WHERE id = 1");
        await deleting.query("COMMIT");
        await migration;
        expect(await keptDays(c)).toEqual([]);
        expect((await c.query("SELECT id FROM tenants")).rows).toEqual([
          { id: "2" },
        ]);
      } finally {
        await deleting.end();
      }
    });
  });

  // Whoever asks for a table the migration waits for waits behind the migration.
  test.each(["tenants", "dashboard_dirty", "dashboard_days"])(
    "with %s read by a long transaction it lets the others through, and finishes once that ends",
    async (table) => {
      await onProbe(async (c) => {
        const holding = await connect();
        const serving = await connect();
        try {
          const { rows } = await c.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          await holding.query("BEGIN");
          await holding.query(`SELECT 1 FROM ${table}`);
          await serving.query("SET statement_timeout = '3s'");
          let done = false;
          const migration = migrate(c).then(() => {
            done = true;
          });
          migration.catch(() => {});
          for (let i = 0; i < 2; i++) {
            await untilWaiting(rows[0]?.pid as number);
            await serving.query("INSERT INTO llm_usage VALUES (2)");
            await serving.query("INSERT INTO execution_logs VALUES (2)");
            await serving.query(`SELECT pg_total_relation_size('${table}')`);
          }
          expect(done).toBe(false);
          await holding.query("COMMIT");
          await migration;
          expect(await keptDays(c)).toEqual([]);
        } finally {
          await holding.end();
          await serving.end();
        }
      });
    },
  );

  test("behind a transaction that does not end it leaves both, says so, and drops them when run later", async () => {
    await onProbe(async (c) => {
      const holding = await connect();
      const warnings: string[] = [];
      c.on("notice", (n) => {
        if (n.severity === "WARNING") warnings.push(n.message ?? "");
      });
      try {
        const before = await keptDays(c);
        await holding.query("BEGIN");
        await holding.query("SELECT 1 FROM tenants");
        await migrate(c, "interval '1 second'");
        expect(await keptDays(c)).toEqual(before);
        expect(warnings).toEqual([
          expect.stringContaining(
            "dashboard_dirty and dashboard_days were not dropped",
          ),
        ]);
        await holding.query("COMMIT");
        await migrate(c);
        expect(await keptDays(c)).toEqual([]);
      } finally {
        await holding.end();
      }
    });
  });
});
