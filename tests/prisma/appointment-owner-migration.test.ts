import { describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// The owner backfill of 20261220180000_appointment_owner_and_google_mcp_calls, run VERBATIM inside
// a rolled-back transaction against rows shaped like production's. The thread id is free text on
// old rows, so a value that does not parse, or whose numbers do not fit the column types, must
// leave the owner NULL instead of raising, which would abort `migrate deploy` and keep the
// container from starting. Foreign keys are switched off for the transaction only, so the seeded
// conversations need no instance, contact or deployment behind them.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261220180000_appointment_owner_and_google_mcp_calls/migration.sql";
// The account and legacy-reset columns, and the marking, come in the migration after it.
const MARKING =
  "prisma/migrations/20261221120000_appointment_google_account_and_legacy_reset/migration.sql";

let dbUp = false;
let sql = "";
let marking = "";
let su: Client | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    sql = await Bun.file(MIGRATION).text();
    marking = await Bun.file(MARKING).text();
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const db = su as Client;

function backfillStatement(text: string): string {
  const start = text.indexOf('UPDATE "appointments"');
  const end = text.indexOf(";", start);
  if (start < 0 || end < 0) throw new Error("backfill statement not found");
  return text.slice(start, end + 1);
}

// The marking, with the bound it reads first: the whole DO block.
function markingBlock(text: string): string {
  const start = text.indexOf("DO $$");
  const close = "END $$;";
  const end = text.indexOf(close, start);
  if (start < 0 || end < 0) throw new Error("marking block not found");
  return text.slice(start, end + close.length);
}

describe.skipIf(!dbUp)("migration: the appointment owner backfill", () => {
  test("the casts are fenced by a CASE, not by an AND chain", () => {
    const stmt = backfillStatement(sql);
    expect(
      stmt.match(/WHEN[\s\S]{0,120}THEN[\s\S]{0,80}::(bigint|integer)/g),
    ).toHaveLength(2);
    expect(stmt).not.toMatch(/AND\s+a\."thread_id"\s*~/);
  });

  test("each record gets its thread's contact, and an unparsable or unmatched thread keeps none", async () => {
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL session_replication_role = replica");
      const t = await db.query<{ id: string }>(
        "INSERT INTO tenants (name, slug, updated_at) VALUES ($1, $2, now()) RETURNING id",
        [`ApOwner ${process.pid}`, `apowner-${process.pid}`],
      );
      const tenantId = t.rows[0]?.id as string;
      const other = await db.query<{ id: string }>(
        "INSERT INTO tenants (name, slug, updated_at) VALUES ($1, $2, now()) RETURNING id",
        [`ApOwner2 ${process.pid}`, `apowner2-${process.pid}`],
      );
      const otherId = other.rows[0]?.id as string;
      const conv = (
        tenant: string,
        inst: number,
        cv: number,
        contact: number | null,
      ) =>
        db.query(
          `INSERT INTO conversations (tenant_id, chatwoot_instance_id, chatwoot_conversation_id, contact_id, status, thread_id, updated_at)
           VALUES ($1, $2, $3, $4, 'open', $5, now())`,
          [tenant, inst, cv, contact, `${tenant}:${inst}:${cv}`],
        );
      await conv(tenantId, 1, 10, 501);
      await conv(tenantId, 1, 11, null);
      // Same instance and conversation numbers in another tenant: never a match across tenants.
      await conv(otherId, 1, 12, 777);
      const rows: Array<[string, string, number | null]> = [
        ["matched", `${tenantId}:1:10`, 501],
        ["already owned", `${tenantId}:1:10`, 999],
        ["no contact on the conversation", `${tenantId}:1:11`, null],
        ["no conversation", `${tenantId}:1:99`, null],
        ["another tenant's conversation", `${tenantId}:1:12`, null],
        ["playground thread", `${tenantId}:playground:abc`, null],
        ["conversation id past int4", `${tenantId}:1:99999999999`, null],
        ["instance id past int8", `${tenantId}:99999999999999999999:10`, null],
        ["garbage", "not-a-thread", null],
      ];
      for (const [label, thread] of rows) {
        await db.query(
          `INSERT INTO appointments (tenant_id, thread_id, external_id, start_at, start_iso, provider, contact_id, updated_at)
           VALUES ($1, $2, $3, now(), '2099-01-01T10:00:00Z', 'google', $4, now())`,
          [
            tenantId,
            thread,
            `ev-${label}`,
            label === "already owned" ? 999 : null,
          ],
        );
      }
      await db.query(backfillStatement(sql));
      const got = await db.query<{
        external_id: string;
        contact_id: string | null;
      }>(
        "SELECT external_id, contact_id FROM appointments WHERE tenant_id = $1",
        [tenantId],
      );
      const byId = new Map(
        got.rows.map((r) => [
          r.external_id,
          r.contact_id === null ? null : Number(r.contact_id),
        ]),
      );
      for (const [label, , want] of rows) {
        expect([label, byId.get(`ev-${label}`)]).toEqual([label, want]);
      }

      // The repair docs/deploy.md gives for a rollback and re-upgrade: a record the earlier
      // release wrote without an owner after the backfill ran is owned by a second run of the
      // same statement, and the rows already settled do not move.
      await db.query(
        `INSERT INTO appointments (tenant_id, thread_id, external_id, start_at, start_iso, provider, contact_id, updated_at)
         VALUES ($1, $2, 'ev-written by the earlier release', now(), '2099-01-01T10:00:00Z', 'google', NULL, now())`,
        [tenantId, `${tenantId}:1:10`],
      );
      await db.query(backfillStatement(sql));
      const again = await db.query<{
        external_id: string;
        contact_id: string | null;
      }>(
        "SELECT external_id, contact_id FROM appointments WHERE tenant_id = $1",
        [tenantId],
      );
      const after = new Map(
        again.rows.map((r) => [
          r.external_id,
          r.contact_id === null ? null : Number(r.contact_id),
        ]),
      );
      expect(after.get("ev-written by the earlier release")).toBe(501);
      for (const [label, , want] of rows) {
        expect([label, after.get(`ev-${label}`)]).toEqual([label, want]);
      }
    } finally {
      await db.query("ROLLBACK");
    }
  });

  // Additive on top of 20261220180000: run again over a schema that already has its columns, the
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
              WHERE migration_name = '20261220180000_appointment_owner_and_google_mcp_calls'`,
          );
        } else {
          await db.query(
            `DELETE FROM _prisma_migrations
              WHERE migration_name = '20261220180000_appointment_owner_and_google_mcp_calls'`,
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
          WHERE migration_name = '20261220180000_appointment_owner_and_google_mcp_calls'`,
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
