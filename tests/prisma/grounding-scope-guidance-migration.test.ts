import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { groundingMessages } from "@/modules/guardrails/grounding";
import {
  GROUNDING_DEFAULT_SCOPE,
  GROUNDING_LEGACY_STORE_SCOPE,
  readGuardrailsConfig,
} from "@/modules/guardrails/settings";
import { dbProbeFailed } from "@/tests/db-gate";

// Runs the migration file from disk over the settings shapes an install can hold. The agents that
// store a factual-grounding block get the previous store text as their business scope, so their
// reviews read what they read before the core lost its examples. Every other row is left as it was.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261204200000_grounding_scope_guidance/migration.sql";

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

const OWN = "Explicar como pedir retorno é orientação geral.";
const SHAPES: Array<[name: string, settings: unknown]> = [
  [
    "grounding-on",
    { guardrails: { factualGrounding: { enabled: true, sourceTools: ["c"] } } },
  ],
  ["grounding-off", { guardrails: { factualGrounding: { enabled: false } } }],
  [
    "own-scope",
    { guardrails: { factualGrounding: { enabled: true, scopeGuidance: OWN } } },
  ],
  [
    "blank-scope",
    { guardrails: { factualGrounding: { enabled: true, scopeGuidance: "" } } },
  ],
  ["guardrails-without-grounding", { guardrails: { enabled: true } }],
  ["creation-default", { guardrails: { input: { contextMessages: 4 } } }],
  ["no-guardrails", { split: { enabled: false } }],
  ["empty-settings", {}],
  ["grounding-is-a-string", { guardrails: { factualGrounding: "on" } }],
  ["grounding-is-an-array", { guardrails: { factualGrounding: ["x"] } }],
  ["guardrails-is-an-array", { guardrails: [1, 2] }],
];

let tenantId = 0n;
const ids: Record<string, bigint> = {};
const before: Record<string, unknown> = {};
let migrationError: string | null = null;
// Fixed stamps, far from NOW(): whether the migration moved `updated_at` is then a comparison with a
// known value, not with a clock read a millisecond before it.
const SEEDED = new Date("2020-01-01T00:00:00Z");
const BETWEEN = new Date("2020-01-02T00:00:00Z");
// Read inside the replay, before its rollback: after one run, and after a second one.
type Row = { settings: Record<string, unknown>; moved: boolean };
const first = new Map<string, Row>();
const second = new Map<string, Row>();

// One statement at a time, as `migrate deploy` runs them. The comments are dropped first and the
// split is at a semicolon that ends a line: the store text has none.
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
const settingsOf = (name: string, run = first) => run.get(name)?.settings ?? {};

const systemFor = (settings: unknown) =>
  String(
    groundingMessages({
      conversation: [],
      calls: [],
      reply: "Entre na sua conta.",
      scopeGuidance:
        readGuardrailsConfig(settings).factualGrounding.scopeGuidance,
    })[0]?.content,
  );

describe.skipIf(!dbUp)("migration: grounding scope guidance", () => {
  beforeAll(async () => {
    const t = await suDb.query(
      "INSERT INTO tenants (name, slug, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id",
      ["SCOPEMIG", `scopemig-${process.pid}`],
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
    // Replayed inside a transaction that is rolled back once this suite has read what it wrote: the
    // migration updates every agent in the database, and another suite's fixtures share it. Its own
    // BEGIN and COMMIT are left out so the rollback covers every statement.
    await suDb.query("BEGIN");
    try {
      const statements = statementsOf(sql).filter(
        (x) => !/^(BEGIN|COMMIT);$/.test(x),
      );
      for (const x of statements) await suDb.query(x);
      await readAll(first, SEEDED);
      // A known stamp again, so a second write shows whatever NOW() the transaction holds.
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

  test("an agent with a grounding block, on or off, keeps the store examples its reviewer read", async () => {
    for (const name of ["grounding-on", "grounding-off"]) {
      const s = settingsOf(name);
      expect(first.get(name)?.moved).toBe(true);
      const fg = (s.guardrails as Record<string, unknown>)
        .factualGrounding as Record<string, unknown>;
      expect(fg.scopeGuidance).toBe(GROUNDING_LEGACY_STORE_SCOPE);
      const sys = systemFor(s);
      expect(sys).toContain("the orders area");
      expect(sys).toContain("The checkout page is not a SOURCE");
      expect(sys).not.toContain(GROUNDING_DEFAULT_SCOPE);
      // Nothing else in the block moved.
      const { scopeGuidance: _s, ...rest } = fg;
      expect({ guardrails: { factualGrounding: rest } }).toEqual(
        before[name] as never,
      );
    }
  });

  test("a scope already stored, blank included, is left as it is", async () => {
    for (const name of ["own-scope", "blank-scope"]) {
      expect(settingsOf(name)).toEqual(before[name] as never);
      expect(first.get(name)?.moved).toBe(false);
    }
  });

  test("an agent that never stored a grounding block gains no key and reviews under the default", async () => {
    for (const name of [
      "guardrails-without-grounding",
      "creation-default",
      "no-guardrails",
      "empty-settings",
      "grounding-is-a-string",
      "grounding-is-an-array",
      "guardrails-is-an-array",
    ]) {
      const s = settingsOf(name);
      expect(s).toEqual(before[name] as never);
      expect(first.get(name)?.moved).toBe(false);
      expect(systemFor(s)).toContain(GROUNDING_DEFAULT_SCOPE);
    }
  });

  test("a second run changes nothing", () => {
    for (const name of Object.keys(ids)) {
      expect([name, settingsOf(name, second)]).toEqual([
        name,
        settingsOf(name),
      ]);
      expect([name, second.get(name)?.moved]).toEqual([name, false]);
    }
  });
});
