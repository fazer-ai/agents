import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// `prisma migrate dev` (`bun prisma:migrate`) replays every migration into a fresh SHADOW database
// that has no `_prisma_migrations`, no bootstrap and no data. A migration that leans on any of those
// fails there and blocks local setup and every new migration, while `migrate deploy`, which is what
// CI and production run, stays green. `migrate diff --from-migrations` does that same replay, so the
// real CLI does it here, against a database of this test's own.

const suUrl = process.env.MIGRATION_DATABASE_URL;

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

describe.skipIf(!dbUp)("migrations: the shadow database replay", () => {
  test("every migration applies in order to an empty database with no migration history", async () => {
    const admin = su as Client;
    const name = `shadow_replay_${process.pid}_test`;
    const shadow = new URL(suUrl as string);
    shadow.pathname = `/${name}`;
    const dir = await mkdtemp(join(tmpdir(), "shadow-replay-"));
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      const config = join(dir, "prisma.config.ts");
      const schema = resolve("prisma/schema.prisma");
      const path = resolve("prisma/migrations");
      // The URLs go by the environment: they carry the test server's password.
      await Bun.write(
        config,
        `export default {
          schema: ${JSON.stringify(schema)},
          migrations: { path: ${JSON.stringify(path)} },
          datasource: { url: process.env.REPLAY_URL, shadowDatabaseUrl: process.env.REPLAY_SHADOW_URL },
          experimental: { externalTables: true },
          tables: { external: ["public.knowledge_chunks"] },
        };`,
      );
      const proc = Bun.spawn(
        [
          resolve("node_modules/.bin/prisma"),
          "migrate",
          "diff",
          "--config",
          config,
          "--from-migrations",
          path,
          "--to-schema",
          schema,
        ],
        {
          env: {
            ...process.env,
            REPLAY_URL: suUrl as string,
            REPLAY_SHADOW_URL: shadow.toString(),
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [err, code] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
        new Response(proc.stdout).text(),
      ]);
      expect({ code, err: code === 0 ? "" : err }).toEqual({
        code: 0,
        err: "",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      // The fleet role a migration creates is named after its database and outlives it.
      const left = await admin.query<{ rolname: string }>(
        "SELECT rolname FROM pg_roles WHERE starts_with(rolname, $1)",
        [`fazerai_fleet_shadow_replay_${process.pid}_`],
      );
      for (const r of left.rows)
        await admin.query(`DROP ROLE IF EXISTS "${r.rolname}"`);
    }
  }, 180_000);
});
