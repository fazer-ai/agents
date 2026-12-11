import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import {
  readGuardrailsConfig,
  turnReviewJudges,
} from "@/modules/guardrails/settings";
import { dbProbeFailed } from "@/tests/db-gate";

// Runs the migration file from disk over the turn-review shapes an install can hold. An agent whose
// turn review is switched on without a stored `judge` ran the model reviewer under the old default,
// and keeps it; every other row is left as it was and reads the new default.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261211120000_turn_review_judge_kept/migration.sql";

let dbUp = false;
let sql = "";
let su: Client | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    sql = await Bun.file(MIGRATION).text();
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as Client;

const SHAPES: Array<[name: string, settings: unknown]> = [
  [
    "on-without-judge",
    {
      guardrails: {
        enabled: true,
        turnReview: { enabled: true, action: "revise", maxAttempts: 2 },
      },
    },
  ],
  [
    "on-guardrails-off",
    { guardrails: { enabled: false, turnReview: { enabled: true } } },
  ],
  [
    "on-judge-false",
    {
      guardrails: {
        enabled: true,
        turnReview: { enabled: true, judge: false },
      },
    },
  ],
  [
    "on-judge-true",
    {
      guardrails: { enabled: true, turnReview: { enabled: true, judge: true } },
    },
  ],
  [
    "off-without-judge",
    {
      guardrails: {
        enabled: true,
        turnReview: { enabled: false, action: "observe" },
      },
    },
  ],
  ["no-turn-review", { guardrails: { enabled: true } }],
  ["no-guardrails", { split: { enabled: false } }],
  ["empty-settings", {}],
  ["enabled-is-a-string", { guardrails: { turnReview: { enabled: "true" } } }],
  ["turn-review-is-an-array", { guardrails: { turnReview: [1] } }],
  ["guardrails-is-an-array", { guardrails: [1, 2] }],
];

let tenantId = 0n;
const ids: Record<string, bigint> = {};
const before: Record<string, unknown> = {};
let migrationError: string | null = null;
const SEEDED = new Date("2020-01-01T00:00:00Z");
const BETWEEN = new Date("2020-01-02T00:00:00Z");
type Row = { settings: Record<string, unknown>; moved: boolean };
const first = new Map<string, Row>();
const second = new Map<string, Row>();

function statementsOf(text: string): string[] {
  return text
    .replace(/^\s*--.*$/gm, "")
    .split(/;\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => `${x};`);
}

async function readAll(into: Map<string, Row>, since: Date): Promise<void> {
  for (const [name, id] of Object.entries(ids)) {
    const r = await suDb.query(
      'SELECT "settings", "updated_at" FROM "agents" WHERE id = $1',
      [String(id)],
    );
    into.set(name, {
      settings: r.rows[0]?.settings ?? {},
      moved:
        (r.rows[0]?.updated_at as Date | undefined)?.getTime() !==
        since.getTime(),
    });
  }
}

describe.skipIf(!dbUp)("migration: turn review judge kept", () => {
  beforeAll(async () => {
    const t = await suDb.query(
      "INSERT INTO tenants (name, slug, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id",
      ["JUDGEMIG", `judgemig-${process.pid}`],
    );
    tenantId = BigInt(t.rows[0].id);
    for (const [name, settings] of SHAPES) {
      const r = await suDb.query(
        `INSERT INTO "agents" (tenant_id, name, system_prompt, model_config, settings, created_at, updated_at)
         VALUES ($1, $2, 'p', '{}'::jsonb, $3::jsonb, NOW(), $4) RETURNING id`,
        [String(tenantId), `agent-${name}`, JSON.stringify(settings), SEEDED],
      );
      ids[name] = BigInt(r.rows[0].id);
      before[name] = settings;
    }
    // Replayed inside a transaction rolled back once read: the migration updates every agent in the
    // database, and other suites' fixtures share it. Its own BEGIN and COMMIT are left out.
    await suDb.query("BEGIN");
    try {
      const statements = statementsOf(sql).filter(
        (x) => !/^(BEGIN|COMMIT);$/.test(x),
      );
      for (const x of statements) await suDb.query(x);
      await readAll(first, SEEDED);
      await suDb.query(
        'UPDATE "agents" SET "updated_at" = $1 WHERE tenant_id = $2',
        [BETWEEN, String(tenantId)],
      );
      for (const x of statements) await suDb.query(x);
      await readAll(second, BETWEEN);
    } catch (e) {
      migrationError = e instanceof Error ? e.message : String(e);
    } finally {
      await suDb.query("ROLLBACK");
    }
  });

  afterAll(async () => {
    if (tenantId) {
      await suDb.query('DELETE FROM "agents" WHERE tenant_id = $1', [
        String(tenantId),
      ]);
      await suDb.query("DELETE FROM tenants WHERE id = $1", [String(tenantId)]);
    }
    await suDb.end();
  });

  test("runs over every settings shape", () => {
    expect(migrationError).toBeNull();
  });

  test("a turn review switched on with no judge stored keeps the model reviewer, and nothing else moves", () => {
    for (const name of ["on-without-judge", "on-guardrails-off"]) {
      const s = first.get(name)?.settings ?? {};
      expect([name, first.get(name)?.moved]).toEqual([name, true]);
      const g = s.guardrails as Record<string, unknown>;
      const { judge, ...rest } = g.turnReview as Record<string, unknown>;
      expect([name, judge]).toEqual([name, true]);
      expect({ guardrails: { ...g, turnReview: rest } }).toEqual(
        before[name] as never,
      );
    }
    expect(
      turnReviewJudges(
        readGuardrailsConfig(first.get("on-without-judge")?.settings),
      ),
    ).toBe(true);
  });

  test("every other row is left as it was, and reads the new default", () => {
    for (const [name] of SHAPES) {
      if (name === "on-without-judge" || name === "on-guardrails-off") continue;
      expect([name, first.get(name)?.settings]).toEqual([
        name,
        before[name] as never,
      ]);
      expect([name, first.get(name)?.moved]).toEqual([name, false]);
    }
    expect(
      readGuardrailsConfig(first.get("off-without-judge")?.settings).turnReview
        .judge,
    ).toBe(false);
  });

  test("a second run writes nothing", () => {
    for (const [name] of SHAPES) {
      expect([name, second.get(name)?.moved]).toEqual([name, false]);
      expect([name, second.get(name)?.settings]).toEqual([
        name,
        first.get(name)?.settings,
      ]);
    }
  });
});
