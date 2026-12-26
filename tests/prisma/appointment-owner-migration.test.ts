import { describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// The appointment columns of the Google Calendar MCP release, and the marking of what the earlier
// release's /reset closed, run VERBATIM inside a rolled-back transaction against rows shaped like
// production's. Foreign keys are switched off for the transaction only.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261226010000_appointment_owner_and_google_mcp_calls/migration.sql";
// The account and legacy-reset columns, and the marking, come in the migration after it.
const MARKING =
  "prisma/migrations/20261226010100_appointment_google_account_and_legacy_reset/migration.sql";

let dbUp = false;
let marking = "";
let su: Client | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    marking = await Bun.file(MARKING).text();
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const db = su as Client;

// The marking, with the bound it reads first: the whole DO block.
function markingBlock(text: string): string {
  const start = text.indexOf("DO $$");
  const close = "END $$;";
  const end = text.indexOf(close, start);
  if (start < 0 || end < 0) throw new Error("marking block not found");
  return text.slice(start, end + close.length);
}

describe.skipIf(!dbUp)("migration: the appointment owner columns", () => {
  // The earlier release serves while this runs. Its follow-up sweep holds `conversations` and waits for
  // `appointments`, so a file that holds one and waits for the other is a deadlock, and a migration that
  // loses one stays marked as failed.
  test("no transaction of the calendar migrations holds two tables the earlier release uses", async () => {
    const files = [
      MIGRATION,
      MARKING,
      "prisma/migrations/20261226010200_google_tool_approvals/migration.sql",
      "prisma/migrations/20261226010300_calendar_create_attempts/migration.sql",
      "prisma/migrations/20261226010400_appointment_google_path/migration.sql",
      "prisma/migrations/20261226010500_appointment_ended_at/migration.sql",
    ];
    const held: Record<string, string[][]> = {};
    for (const file of files) {
      const text = (await Bun.file(file).text()).replace(/--.*$/gm, "");
      const made = new Set(
        [...text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"(\w+)"/g)].map(
          (m) => m[1],
        ),
      );
      // What is outside a BEGIN counts as one more transaction: sent together, it holds its locks
      // together.
      const blocks = text
        .split(/^(?:BEGIN|COMMIT);/m)
        .filter((b) => b.trim() !== "");
      held[file.split("/")[2] as string] = blocks.map((b) => [
        ...new Set(
          [
            ...b.matchAll(
              /(?:ALTER TABLE|UPDATE|FROM|JOIN|REFERENCES|INDEX (?:IF NOT EXISTS )?"\w+" ON) "(\w+)"/g,
            ),
          ]
            .map((m) => m[1] as string)
            .filter((t) => !made.has(t) && t !== "_prisma_migrations"),
        ),
      ]);
    }
    expect(held).toEqual({
      "20261226010000_appointment_owner_and_google_mcp_calls": [
        ["appointments"],
        ["appointments"],
        [],
        ["tenants"],
        ["vault_entries"],
      ],
      "20261226010100_appointment_google_account_and_legacy_reset": [
        ["appointments"],
      ],
      "20261226010200_google_tool_approvals": [
        [],
        ["tenants"],
        ["vault_entries"],
      ],
      "20261226010300_calendar_create_attempts": [["tenants"]],
      "20261226010400_appointment_google_path": [["appointments"]],
      "20261226010500_appointment_ended_at": [["appointments"]],
    });
  });

  // These two files commit in several transactions, so a deploy stopped halfway leaves some of them done
  // and the migration marked as failed. `migrate resolve --rolled-back` then runs the file from the top.
  for (const file of [
    MIGRATION,
    "prisma/migrations/20261226010200_google_tool_approvals/migration.sql",
  ]) {
    test(`${file.split("/")[2]} runs again over what it already did`, async () => {
      const blocks = (await Bun.file(file).text())
        .replace(/--.*$/gm, "")
        .split(/^(?:BEGIN|COMMIT);/m)
        .filter((b) => b.trim() !== "");
      await db.query("BEGIN");
      try {
        for (const block of blocks) await db.query(block);
      } finally {
        await db.query("ROLLBACK");
      }
      expect(blocks.length).toBeGreaterThan(1);
    });
  }

  // Additive on top of 20261226010000: run again over a schema that already has its columns, the
  // column statements change nothing and raise nothing.
  test("the account, subject and mark columns are added only where missing", async () => {
    const adds = marking
      .split(";")
      .map((x) => x.trim())
      .filter((x) => x.startsWith('ALTER TABLE "appointments" ADD COLUMN'));
    await db.query("BEGIN");
    try {
      for (const add of adds) await db.query(add);
      expect(adds.every((a) => a.includes("IF NOT EXISTS"))).toBe(true);
      expect(adds.length).toBe(3);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  // A close made after the ownership migration finished is this release's (a cancel, or a not-found
  // under another account), and is never marked. With no row for that migration, the marking's own
  // start is the bound.
  test("marks only what was closed before the ownership migration finished, or before now with no row for it", async () => {
    const stmt = markingBlock(marking);
    const run = async (finished: "row" | "none") => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL session_replication_role = replica");
        const t = await db.query<{ id: string }>(
          "INSERT INTO tenants (name, slug, updated_at) VALUES ($1, $2, now()) RETURNING id",
          [
            `ApCut ${finished} ${process.pid}`,
            `apcut-${finished}-${process.pid}`,
          ],
        );
        const tenantId = t.rows[0]?.id as string;
        if (finished === "row") {
          await db.query(
            `UPDATE _prisma_migrations SET finished_at = now() - interval '3 days'
              WHERE migration_name = '20261226010000_appointment_owner_and_google_mcp_calls'`,
          );
        } else {
          await db.query(
            `DELETE FROM _prisma_migrations
              WHERE migration_name = '20261226010000_appointment_owner_and_google_mcp_calls'`,
          );
        }
        for (const [id, closedAgo] of [
          ["before", "5 days"],
          ["after", "1 day"],
        ] as const) {
          await db.query(
            `INSERT INTO appointments (tenant_id, thread_id, external_id, start_at, start_iso, provider, cancelled_at, updated_at)
             VALUES ($1, '1:1:1', $2, now() + interval '2 days', '2099-01-01T10:00:00Z', 'google_calendar', (now() AT TIME ZONE 'UTC') - interval '${closedAgo}', now())`,
            [tenantId, `ev-${id}`],
          );
        }
        await db.query(stmt);
        const got = await db.query<{ external_id: string; marked: boolean }>(
          `SELECT external_id, legacy_reset_at IS NOT NULL AS marked
             FROM appointments WHERE tenant_id = $1 ORDER BY external_id`,
          [tenantId],
        );
        return Object.fromEntries(
          got.rows.map((r) => [r.external_id, r.marked]),
        );
      } finally {
        await db.query("ROLLBACK");
      }
    };
    expect({ row: await run("row"), none: await run("none") }).toEqual({
      row: { "ev-after": false, "ev-before": true },
      none: { "ev-after": true, "ev-before": true },
    });
  });

  // The mark that lets the Calendar tools settle what the previous release closed: only a Google
  // Calendar record that was closed while its start was still ahead.
  test("marks the Google records closed with a start still ahead, and nothing else", async () => {
    const stmt = markingBlock(marking);
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL session_replication_role = replica");
      const t = await db.query<{ id: string }>(
        "INSERT INTO tenants (name, slug, updated_at) VALUES ($1, $2, now()) RETURNING id",
        [`ApLegacy ${process.pid}`, `aplegacy-${process.pid}`],
      );
      const tenantId = t.rows[0]?.id as string;
      const rows: Array<[string, string, string, boolean, boolean]> = [
        // label, provider, start, closed, marked
        [
          "closed ahead",
          "google_calendar",
          "now() + interval '2 days'",
          true,
          true,
        ],
        [
          "closed past",
          "google_calendar",
          "now() - interval '2 days'",
          true,
          false,
        ],
        [
          "open ahead",
          "google_calendar",
          "now() + interval '2 days'",
          false,
          false,
        ],
        ["other provider", "feegow", "now() + interval '2 days'", true, false],
      ];
      // The ownership migration finished an hour ago: closes before it are the previous release's.
      await db.query(
        `UPDATE _prisma_migrations SET finished_at = now() - interval '1 hour'
          WHERE migration_name = '20261226010000_appointment_owner_and_google_mcp_calls'`,
      );
      for (const [label, provider, at, closed] of rows) {
        await db.query(
          `INSERT INTO appointments (tenant_id, thread_id, external_id, start_at, start_iso, provider, cancelled_at, updated_at)
           VALUES ($1, '1:1:1', $2, ${at}, '2099-01-01T10:00:00Z', $3, ${closed ? "now() - interval '1 day'" : "NULL"}, now())`,
          [tenantId, `ev-${label}`, provider],
        );
      }
      // Already marked (a second run after a rollback): its mark is left as it is.
      await db.query(
        `INSERT INTO appointments (tenant_id, thread_id, external_id, start_at, start_iso, provider, cancelled_at, legacy_reset_at, updated_at)
         VALUES ($1, '1:1:1', 'ev-already marked', now() + interval '2 days', '2099-01-01T10:00:00Z', 'google_calendar', now() - interval '1 day', '2026-01-01T00:00:00Z', now())`,
        [tenantId],
      );
      await db.query(stmt);
      const kept = await db.query<{ at: string }>(
        `SELECT to_char(legacy_reset_at, 'YYYY-MM-DD') AS at FROM appointments
          WHERE tenant_id = $1 AND external_id = 'ev-already marked'`,
        [tenantId],
      );
      expect(kept.rows[0]?.at).toBe("2026-01-01");
      const got = await db.query<{
        external_id: string;
        marked: boolean;
        same: boolean;
      }>(
        `SELECT external_id, legacy_reset_at IS NOT NULL AS marked,
                legacy_reset_at IS NOT DISTINCT FROM cancelled_at AS same
           FROM appointments WHERE tenant_id = $1`,
        [tenantId],
      );
      const byId = new Map(got.rows.map((r) => [r.external_id, r]));
      for (const [label, , , , marked] of rows) {
        expect([label, byId.get(`ev-${label}`)?.marked]).toEqual([
          label,
          marked,
        ]);
      }
      expect(byId.get("ev-closed ahead")?.same).toBe(true);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
