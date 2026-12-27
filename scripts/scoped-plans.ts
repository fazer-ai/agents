import { readFileSync } from "node:fs";
import { Client } from "pg";

interface Plan {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
  Plans?: Plan[];
}
interface Recorded {
  text: string;
  values: unknown[];
  tenant: string;
  from?: string;
}

const url = process.env.TEST_APP_DATABASE_URL as string;
const [file] = process.argv.slice(2);
const client = new Client({ connectionString: url });
await client.connect();
const { rows: enumTypes } = await client.query(
  `SELECT DISTINCT t.typname FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid`,
);
const enumNames = new Set(enumTypes.map((r) => r.typname as string));

// A partial index whose predicate holds an enum is that enum reaching an index.
const { rows: partials } = await client.query(
  `SELECT c.relname, pg_get_expr(i.indpred, i.indrelid) AS pred
     FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indpred IS NOT NULL`,
);
const byEnum = new Set(
  partials
    .filter((r) =>
      [...r.pred.matchAll(/::"(\w+)"/g)].some((m) => enumNames.has(m[1])),
    )
    .map((r) => r.relname as string),
);

const byText = new Map<string, Recorded>();
for (const line of readFileSync(file as string, "utf8").split("\n")) {
  if (!line) continue;
  const r = JSON.parse(line) as Recorded;
  if (!byText.has(r.text)) byText.set(r.text, r);
}

// The columns an index can find under the policy: the first of each index, or the one after the
// workspace. The database of a test run is nearly empty, so the planner may well filter by one of them
// after reading by workspace; on a real table it would take the index. What no index serves is a read
// whose only other conditions are an enum, a LIKE or a JSON field.
const { rows: keys } = await client.query(
  `SELECT t.relname AS table, array_agg(a.attname::text ORDER BY k.ord) AS cols,
          array_agg(a.atttypid IN (SELECT enumtypid FROM pg_enum) ORDER BY k.ord) AS enums
     FROM pg_index i
     JOIN pg_class t ON t.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = 'public'
     JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indpred IS NULL
    GROUP BY t.relname, i.indexrelid`,
);
const reachable = new Map<string, Set<string>>();
for (const { table, cols, enums } of keys as {
  table: string;
  cols: string[];
  enums: boolean[];
}[]) {
  const at = cols[0] === "tenant_id" ? 1 : 0;
  const col = cols[at];
  if (!col || enums[at]) continue;
  const set = reachable.get(table) ?? new Set<string>();
  reachable.set(table, set.add(col));
}

const own = (p: Plan, key: "Index Cond" | "Index Name"): string[] => [
  ...(p[key] ? [p[key] as string] : []),
  ...(p["Node Type"].startsWith("Bitmap")
    ? (p.Plans ?? []).flatMap((c) => own(c, key))
    : []),
];
// The columns a condition compares with an operator an index can use under the policy.
function compared(condition: string): string[] {
  return [
    ...condition.matchAll(/\(?(\w+)\)?(?:::\w+)? (?:=|<|>|<=|>=|~>=~|~<~) /g),
    ...condition.matchAll(/starts_with\((\w+),/g),
  ].map((m) => m[1] as string);
}

function offenders(p: Plan): Plan[] {
  const table = p["Relation Name"];
  const filter = p.Filter ?? "";
  const byEnumOnly =
    table !== undefined &&
    p["Node Type"] !== "ModifyTable" &&
    [...filter.matchAll(/::"(\w+)"/g)].some((m) =>
      enumNames.has(m[1] as string),
    ) &&
    !own(p, "Index Name").some((i) => byEnum.has(i)) &&
    ![filter, ...own(p, "Index Cond")]
      .flatMap(compared)
      .some((c) => reachable.get(table)?.has(c));
  return [...(byEnumOnly ? [p] : []), ...(p.Plans ?? []).flatMap(offenders)];
}

let failed = 0;
let explained = 0;
const found = new Map<string, number>();
for (const r of byText.values()) {
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('enable_seqscan', 'off', true)",
      [r.tenant],
    );
    const { rows } = await client.query(
      `EXPLAIN (FORMAT JSON) ${r.text}`,
      r.values,
    );
    explained++;
    for (const o of offenders(rows[0]["QUERY PLAN"][0].Plan)) {
      const key = `${o["Relation Name"]} ${r.text}`;
      if (!found.has(key))
        console.log(
          `${key}\n   ${o["Index Name"] ?? o["Node Type"]} cond=${own(o, "Index Cond").join(" ").slice(0, 120)}\n   filter=${(o.Filter ?? "").slice(0, 200)}\n   ${r.text.replace(/\s+/g, " ").slice(0, 260)}`,
        );
      found.set(key, (found.get(key) ?? 0) + 1);
    }
  } catch (err) {
    failed++;
    if (failed < 6)
      console.log("FALHOU", (err as Error).message, r.text.slice(0, 120));
  } finally {
    await client.query("ROLLBACK");
  }
}
console.log({ textos: byText.size, explained, failed, lugares: found.size });
await client.end();
