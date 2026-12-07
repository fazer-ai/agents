import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { dbProbeFailed } from "@/tests/db-gate";

// Runs the ACTUAL migration that moves a custom tool off the new `set_conversation_priority` native
// name. What it pins past the shared body (tests/prisma/native-tool-name-rename-migration.test.ts):
// a row is matched by the name the model sees, not its stored spelling, a free `_N` is judged the
// same way, and the settings that name the tool follow it for an agent that grants the row (a
// Decisions rule's action, a grounding source), while an agent that does not grant it is untouched.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261207160000_rename_http_tools_named_after_natives/migration.sql";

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

let tenantId = 0n;
const ids: Record<string, bigint> = {};

async function tool(name: string, label = name): Promise<bigint> {
  const r = await suDb.query(
    `INSERT INTO "tool_definitions" (tenant_id, name, label, url_template, allowed_hosts, created_at, updated_at)
     VALUES ($1, $2, $3, 'https://api.example.com/x', '{api.example.com}', NOW(), NOW()) RETURNING id`,
    [String(tenantId), name, label],
  );
  return BigInt(r.rows[0].id);
}

async function nameOf(id: bigint): Promise<string> {
  const r = await suDb.query(
    'SELECT name FROM "tool_definitions" WHERE id = $1',
    [String(id)],
  );
  return r.rows[0]?.name;
}

const SETTINGS = {
  toolGuidance: { set_conversation_priority: "Only for clinical cases." },
  monitoring: {
    decisions: {
      rules: [
        { when: [], action: { tool: "lookup_order", args: {} } },
        { when: [], action: { tool: "set_conversation_priority", args: {} } },
      ],
    },
  },
  guardrails: {
    factualGrounding: {
      sourceTools: ["lookup_order", "set_conversation_priority"],
    },
  },
};

async function agent(name: string): Promise<bigint> {
  const r = await suDb.query(
    `INSERT INTO "agents" (tenant_id, name, system_prompt, model_config, settings, created_at, updated_at)
     VALUES ($1, $2, 'p', '{}'::jsonb, $3::jsonb, NOW(), NOW()) RETURNING id`,
    [String(tenantId), name, JSON.stringify(SETTINGS)],
  );
  return BigInt(r.rows[0].id);
}

async function settingsOf(id: bigint): Promise<typeof SETTINGS> {
  const r = await suDb.query('SELECT settings FROM "agents" WHERE id = $1', [
    String(id),
  ]);
  return r.rows[0].settings;
}

describe.skipIf(!dbUp)(
  "migration: move a custom tool off set_conversation_priority",
  () => {
    beforeAll(async () => {
      const t = await suDb.query(
        "INSERT INTO tenants (name, slug, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id",
        ["PRIOMIG", `priomig-${process.pid}`],
      );
      tenantId = BigInt(t.rows[0].id);
      // A legacy spelling the model sees as the native name, and a legacy spelling of `_2` in the way.
      ids.legacy = await tool("Set_Conversation_Priority", "Priority hook");
      ids.taken = await tool("Set_Conversation_Priority_2");
      ids.granted = await agent("granted");
      ids.bystander = await agent("bystander");
      await suDb.query(
        `INSERT INTO "agent_tool_selections" (tenant_id, agent_id, source, tool_definition_id, knowledge_base_ids, enabled_tools, created_at, updated_at)
         VALUES ($1, $2, 'HTTP', $3, '{}', '{}', NOW(), NOW())`,
        [String(tenantId), String(ids.granted), String(ids.legacy)],
      );
    });

    afterAll(async () => {
      await suDb.query('DELETE FROM "audit_logs" WHERE tenant_id = $1', [
        String(tenantId),
      ]);
      await suDb.query('DELETE FROM "agents" WHERE tenant_id = $1', [
        String(tenantId),
      ]);
      await suDb.query('DELETE FROM "tool_definitions" WHERE tenant_id = $1', [
        String(tenantId),
      ]);
      await suDb.query("DELETE FROM tenants WHERE id = $1", [String(tenantId)]);
      await suDb.end();
    });

    test("a row matched by the name the model sees moves past a suffix held under another spelling", async () => {
      await suDb.query(sql);
      expect(await nameOf(ids.legacy as bigint)).toBe(
        "set_conversation_priority_3",
      );
      expect(await nameOf(ids.taken as bigint)).toBe(
        "Set_Conversation_Priority_2",
      );
    });

    test("the granting agent's rule, grounding source and note follow the row", async () => {
      const s = await settingsOf(ids.granted as bigint);
      expect(s.monitoring.decisions.rules.map((r) => r.action.tool)).toEqual([
        "lookup_order",
        "set_conversation_priority_3",
      ]);
      expect(s.guardrails.factualGrounding.sourceTools).toEqual([
        "lookup_order",
        "set_conversation_priority_3",
      ]);
      expect(s.toolGuidance).toEqual({
        set_conversation_priority_3: "Only for clinical cases.",
      });
    });

    test("an agent that does not grant the row keeps its settings, which now mean the native", async () => {
      expect(await settingsOf(ids.bystander as bigint)).toEqual(SETTINGS);
    });

    test("a second run moves nothing", async () => {
      const before = await settingsOf(ids.granted as bigint);
      await suDb.query(sql);
      expect(await nameOf(ids.legacy as bigint)).toBe(
        "set_conversation_priority_3",
      );
      expect(await settingsOf(ids.granted as bigint)).toEqual(before);
    });
  },
);
