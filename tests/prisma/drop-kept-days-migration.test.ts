import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// The dashboard's two kept-days tables are gone from the migrated database. The file that drops them runs
// statement by statement, as Prisma sends it, on a PROBE database, which holds the tables it names with
// the one foreign key they had.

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

// Split at each `;` outside a `$$` body.
async function statements(): Promise<string[]> {
  const text = (await Bun.file(MIGRATION).text()).replace(/--.*$/gm, "");
  return text
    .split(/;(?=(?:[^$]*\$\$[^$]*\$\$)*[^$]*$)/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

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
        for (const s of await statements()) await c.query(s);
        expect(await keptDays(c)).toEqual([]);
      }
      expect((await c.query("SELECT id FROM tenants")).rowCount).toBe(2);
    });
  });

  test("stopped after any of its transactions, it finishes when run again from the top", async () => {
    const all = await statements();
    const commits = all.flatMap((s, i) => (s === "COMMIT" ? [i] : []));
    expect(commits).toHaveLength(2);
    for (const end of commits)
      await onProbe(async (c) => {
        for (const s of [...all.slice(0, end + 1), ...all]) await c.query(s);
        expect(await keptDays(c)).toEqual([]);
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
        const migration = (async () => {
          for (const s of await statements()) await c.query(s);
        })();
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

  // While the migration waits for `tenants`, whoever asks for it next waits behind the migration.
  test("behind a long transaction it lets the others through, and finishes once that ends", async () => {
    await onProbe(async (c) => {
      const holding = await connect();
      const serving = await connect();
      try {
        const { rows } = await c.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        await holding.query("BEGIN");
        await holding.query("SELECT 1 FROM tenants");
        await serving.query("SET statement_timeout = '3s'");
        let done = false;
        const migration = (async () => {
          for (const s of await statements()) await c.query(s);
          done = true;
        })();
        migration.catch(() => {});
        for (let i = 0; i < 2; i++) {
          await untilWaiting(rows[0]?.pid as number);
          await serving.query("UPDATE tenants SET name = 'c' WHERE id = 2");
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
  });

  test("`tenants` is locked only for the drop that needs it", async () => {
    await onProbe(async (c) => {
      const locked: boolean[] = [];
      for (const s of await statements()) {
        if (s === "COMMIT") {
          const { rowCount } = await c.query(
            "SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND relation = 'tenants'::regclass",
          );
          locked.push(Boolean(rowCount));
        }
        await c.query(s);
      }
      expect(locked).toEqual([false, true]);
    });
  });
});
