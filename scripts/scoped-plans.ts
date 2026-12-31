#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { Client } from "pg";
import { checkoutRootFrom, testDbNameFor, withDbName } from "@/tests/db-name";
import {
  type Catalog,
  type Plan,
  readsNoIndexNarrows,
} from "@/tests/lib/scoped-plans";

// Fails on a read under the tenant policy that only an enum, a LIKE or a JSON field narrows: it walks every
// row the workspace has in the table (docs/tenancy.md). It reads what tests/scoped-plan-recorder.ts recorded, after the tests:
//   SCOPED_PLANS_FILE=plans.jsonl bun run test <files> && bun scripts/scoped-plans.ts plans.jsonl
// It does not see a read no test runs, one an indexed column narrows to too many rows, or a plan that only
// goes wrong with volume. tests/modules/scoped-index-plans.test.ts holds the known ones of the last two.

// Reads accepted as they are. `sql` is a piece of the statement, `why` says what it costs: the figures are
// one workspace with a million rows in the table, as the app role, on a busy machine.
const ACCEPTED: { table: string; sql: RegExp; why: string }[] = [
  {
    table: "approval_queue_items",
    sql: /^SELECT .*"reviewer_comment".* WHERE "public"\."approval_queue_items"\."status" .*ORDER BY "public"\."approval_queue_items"\."created_at" ASC/s,
    why: "The approval queue (listApprovals): 0.22 and 0.48 s, 0.74 s at worst.",
  },
  {
    table: "alert_deliveries",
    sql: /^\s*DELETE FROM alert_deliveries .*status IN \('DELIVERED', 'DEAD'\) AND created_at </s,
    why: "The daily retention of alerts, in batches: 0.25 and 0.43 s, 0.67 s at worst.",
  },
  {
    table: "scheduler_jobs",
    sql: /^\s*(DELETE FROM|SELECT EXISTS\(SELECT 1 FROM) scheduler_jobs .*status = 'DONE' AND attempts = 0/s,
    why: "The daily retention of finished jobs, in the background: 0.32 to 1.1 s, 1.6 s at worst.",
  },
  {
    table: "message_reply_claims",
    sql: /EXISTS \(\s*SELECT 1 FROM "message_reply_claims" r\s+WHERE r\."conversation_id" = c\."id"\s+AND r\."message_id" = m/,
    why: "Not a walk: with rows in the table the plan is a lookup by (conversation_id, message_id). The nearly empty one of a test run is hashed whole.",
  },
  {
    table: "handover_messages",
    sql: /"conversations"\."inbox_id" .*EXISTS\(SELECT "t\d"\."conversation_id" FROM "public"\."handover_messages"/s,
    why: "The conversations a handover left a message in, for the pass over held ones and its preview: 0.11 and 0.18 s. The table has a row only for a message of a conversation handed over.",
  },
  {
    table: "scheduler_jobs",
    sql: /^\s*SELECT c\.thread_id,.*jf\.dedupe_key = k\.dedupe_key.*AS finished,/s,
    why: "Not a walk either, for the same reason: the snoozed selection looks its jobs up by (tenant_id, dedupe_key) from a thousand jobs on, and takes 3.5 ms with 2,005 conversations and a million jobs.",
  },
  {
    table: "tenant_users",
    sql: /^SELECT COUNT\(\*\) .*"tenant_users"\."role" = .*"tenant_users"\."user_id" <> /s,
    why: "The administrators left when one leaves: the table holds a workspace's members, and 10 thousand of them take 2.5 ms.",
  },
  {
    table: "agents",
    sql: /^SELECT .* FROM "public"\."agents" WHERE \(\("public"\."agents"\."model_config"#>/s,
    why: "The agents that use a credential, by its paths in the settings: a thousand agents take 7.6 ms.",
  },
  {
    table: "occurrence_monitors",
    sql: /^SELECT COUNT\(\*\) .*"occurrence_monitors"\."config"#>/s,
    why: "The monitors that use a credential: a thousand of them take 2.8 ms.",
  },
  {
    table: "execution_logs",
    sql: /^SELECT .* FROM "public"\."execution_logs" WHERE .*"execution_logs"\."detail"#>/s,
    why: "The log page filtered by a tool or an observed guardrail: newest first, so a tool with lines takes 3.5 ms. One with none walks them all, 0.33 s, 0.44 s at worst.",
  },
  {
    table: "issued_documents",
    sql: /^\s*SELECT "id" FROM "issued_documents"\s.*"title" ILIKE/s,
    why: "The search of issued documents by title or number, which no index holds: 0.22 s, 0.25 s at worst.",
  },
];

interface Recorded {
  text: string;
  values: unknown[];
  tenant: string;
}

async function readCatalog(client: Client): Promise<Catalog> {
  const enums = await client.query<{ name: string }>(
    "SELECT DISTINCT enumtypid::regtype::text AS name FROM pg_enum",
  );
  const names = new Set(enums.rows.map((r) => r.name.replaceAll('"', "")));
  const partial = await client.query<{
    name: string;
    table: string;
    pred: string;
  }>(
    `SELECT indexrelid::regclass::text AS name, indrelid::regclass::text AS table,
            pg_get_expr(indpred, indrelid) AS pred
       FROM pg_index WHERE indpred IS NOT NULL`,
  );
  const predicates = new Map<string, string[]>();
  for (const { table, pred } of partial.rows)
    predicates.set(table, [...(predicates.get(table) ?? []), pred]);
  const keys = await client.query<{ table: string; cols: string[] }>(
    // An enum column is dropped: no read under the policy finds it.
    `SELECT t.relname AS table,
            array_agg(CASE WHEN a.atttypid IN (SELECT enumtypid FROM pg_enum) THEN '' ELSE a.attname::text END
                      ORDER BY k.ord) AS cols
       FROM pg_index i
       JOIN pg_class t ON t.oid = i.indrelid AND t.relnamespace = 'public'::regnamespace
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indpred IS NULL
      GROUP BY t.relname, i.indexrelid`,
  );
  const reachable = new Map<string, Set<string>>();
  for (const { table, cols } of keys.rows) {
    const col = cols[0] === "tenant_id" ? cols[1] : cols[0];
    if (!col) continue;
    reachable.set(table, (reachable.get(table) ?? new Set()).add(col));
  }
  const policed = await client.query<{ table: string }>(
    `SELECT relname AS table FROM pg_class
      WHERE relrowsecurity AND relnamespace = 'public'::regnamespace`,
  );
  return {
    policed: new Set(policed.rows.map((r) => r.table)),
    enums: names,
    partial: new Set(partial.rows.map((r) => r.name)),
    predicates,
    reachable,
  };
}

const file = process.argv[2];
const declared = process.env.TEST_APP_DATABASE_URL;
if (!file || !declared)
  throw new Error("usage: TEST_APP_DATABASE_URL=... scoped-plans.ts <file>");
if (!existsSync(file))
  throw new Error(`${file} does not exist: the tests recorded no statement`);
const url = declared.replace(
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder of .env, not a JS template.
  "${POSTGRES_PORT}",
  process.env.POSTGRES_PORT ?? "5432",
);
const name = new URL(url).pathname.slice(1);
const client = new Client({
  connectionString: withDbName(
    url,
    testDbNameFor(name, checkoutRootFrom(import.meta.url, "..")),
  ),
});
await client.connect();
const catalog = await readCatalog(client);

const statements = new Map<string, Recorded>();
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  const r = JSON.parse(line) as Recorded;
  if (!statements.has(r.text)) statements.set(r.text, r);
}

const problems: string[] = [];
let unread = 0;
for (const { text, values, tenant } of statements.values()) {
  let plan: Plan;
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('enable_seqscan', 'off', true)",
      [tenant],
    );
    const { rows } = await client.query(
      `EXPLAIN (FORMAT JSON) ${text}`,
      values,
    );
    plan = rows[0]["QUERY PLAN"][0].Plan;
  } catch (err) {
    unread++;
    console.log(`not read (${(err as Error).message}): ${text.slice(0, 160)}`);
    continue;
  } finally {
    await client.query("ROLLBACK");
  }
  for (const node of readsNoIndexNarrows(plan, catalog)) {
    const table = node["Relation Name"] as string;
    if (ACCEPTED.some((a) => a.table === table && a.sql.test(text))) continue;
    problems.push(
      `${table}\n  filter: ${node.Filter}\n  statement: ${text.replace(/\s+/g, " ").trim().slice(0, 600)}`,
    );
  }
}
await client.end();

console.log(
  `${statements.size} statements under the tenant policy, ${unread} not read, ${problems.length} that no index narrows`,
);
if (problems.length > 0) {
  console.error(
    `\n${problems.join("\n\n")}\n\nUnder the tenant policy an enum, a LIKE and a JSON field reach no index, so each read above walks every row the workspace has in that table. Narrow it by a text key (dedupeKeyStartsWith, src/modules/scheduler/service.ts), or by a partial index with the enum as a literal in the SQL. A read that stays goes to ACCEPTED in scripts/scoped-plans.ts with its cost measured. A read only a test makes, to look at what it wrote, goes as the fleet (asSuperAdminOn). docs/tenancy.md, "A scoped read cannot index an enum column".`,
  );
  process.exit(1);
}
