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
  "prisma/migrations/20261203200000_grounding_scope_guidance/migration.sql";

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

async function settingsOf(name: string): Promise<Record<string, unknown>> {
  const r = await suDb.query('SELECT "settings" FROM "agents" WHERE id = $1', [
    String(ids[name]),
  ]);
  return r.rows[0]?.settings ?? {};
}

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
         VALUES ($1, $2, 'p', '{}'::jsonb, $3::jsonb, NOW(), NOW()) RETURNING id`,
        [String(tenantId), `agent-${name}`, JSON.stringify(settings)],
      );
      ids[name] = BigInt(r.rows[0].id);
      before[name] = settings;
    }
    try {
      await suDb.query(sql);
    } catch (e) {
      migrationError = e instanceof Error ? e.message : String(e);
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
      const s = await settingsOf(name);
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
    expect(await settingsOf("own-scope")).toEqual(before["own-scope"] as never);
    expect(await settingsOf("blank-scope")).toEqual(
      before["blank-scope"] as never,
    );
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
      const s = await settingsOf(name);
      expect(s).toEqual(before[name] as never);
      expect(systemFor(s)).toContain(GROUNDING_DEFAULT_SCOPE);
    }
  });

  test("a second run changes nothing", async () => {
    const first = await settingsOf("grounding-on");
    await suDb.query(sql);
    expect(await settingsOf("grounding-on")).toEqual(first);
  });
});
