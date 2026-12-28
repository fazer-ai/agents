// Which reads of a plan only an enum, a LIKE or a JSON field narrows (docs/tenancy.md, "A scoped read
// cannot index an enum column"). Used by `scripts/scoped-plans.ts`, which reads the plans of the
// statements a test run sent.

export interface Plan {
  "Node Type": string;
  "Relation Name"?: string;
  Alias?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
  "Join Filter"?: string;
  "Hash Cond"?: string;
  "Merge Cond"?: string;
  "Join Type"?: string;
  "Parent Relationship"?: string;
  Plans?: Plan[];
}

export interface Catalog {
  // The tables with a tenant policy: on any other, such as `users`, the condition does reach an index.
  policed: Set<string>;
  // Every enum type.
  enums: Set<string>;
  // The partial indexes, whose rows are few by design: a predicate on an enum is proved when the query is
  // planned, so it does reach one.
  partial: Set<string>;
  // Per table, their predicates, as a plan writes them.
  predicates: Map<string, string[]>;
  // Per table, the columns an index finds: the first of each, or the one after the workspace.
  reachable: Map<string, Set<string>>;
}

const own = (p: Plan, key: "Index Cond" | "Index Name"): string[] => [
  ...(p[key] ? [p[key] as string] : []),
  ...(p["Node Type"].startsWith("Bitmap")
    ? (p.Plans ?? []).flatMap((c) => own(c, key))
    : []),
];

// The columns a condition compares with an operator an index can use under the policy. A `LIKE` (`~~`),
// a JSON field and `<>` are not among them.
function compared(condition: string): string[] {
  return [
    ...condition.matchAll(/\(?\b(\w+)\)?(?:::\w+)? (?:=|<|>|<=|>=|~>=~|~<~) /g),
    ...condition.matchAll(/starts_with\((\w+),/g),
  ].map((m) => m[1] as string);
}

// A LIKE or an ILIKE, and the operators that take a field out of a JSON column.
const LIKE_OR_JSON = / ~~\*? | -> | ->> | #> | #>> /;

// The values of each enum type a condition asks for, by type. Null for one it negates or gets from a
// parameter cast in the SQL: no predicate is proved from those.
function enumValues(condition: string, enums: Set<string>) {
  const out = new Map<string, Set<string> | null>();
  for (const [, before, literal, type] of condition.matchAll(
    /(<> (?:ALL )?\(?)?'([^']*)'::(?:cstring\)::)?"(\w+)"/g,
  )) {
    if (!enums.has(type as string)) continue;
    const seen = out.get(type as string);
    if (before || condition.includes(`::cstring)::"${type}"`) || seen === null)
      out.set(type as string, null);
    else
      out.set(
        type as string,
        new Set([
          ...(seen ?? []),
          ...(literal as string).replace(/[{}]/g, "").split(","),
        ]),
      );
  }
  return out;
}

// Whether the condition holds the predicate of a partial index: the same text or, for one on an enum,
// no value outside it and the rest of the predicate as it is.
function holds(filter: string, predicate: string, enums: Set<string>): boolean {
  const wanted = enumValues(predicate, enums);
  if (wanted.size === 0) return filter.includes(predicate);
  const rest = predicate.split(" AND ").filter((t) => !t.includes('::"'));
  if (!rest.every((t) => filter.includes(t.replace(/^\(+|\)+$/g, ""))))
    return false;
  const asked = enumValues(filter, enums);
  return [...wanted].every(([type, values]) => {
    const got = asked.get(type);
    return !!values && !!got && [...got].every((v) => values.has(v));
  });
}

// The lookups under the inner side of a nested loop, written as a join: `(job_id = j.id)`. The planner of a
// nearly empty table may walk one side and look the other up, where a full one is read from the other end.
function lookups(p?: Plan): string[] {
  if (!p || p["Parent Relationship"] === "SubPlan") return [];
  return [
    ...(p["Index Cond"] ? [p["Index Cond"]] : []),
    ...(p.Plans ?? []).flatMap(lookups),
  ];
}

// The columns of `alias` a join compares bare. A cast or a concatenation on the other side is not
// leakproof, so it does not count (docs/tenancy.md, "a key built from an outer row").
function joined(alias: string | undefined, conditions: string[]): string[] {
  return conditions.flatMap((c) => [
    ...[...c.matchAll(/\((\w+)\.(\w+) = (\w+)\.(\w+)\)/g)].flatMap((m) => [
      ...(m[1] === alias ? [m[2] as string] : []),
      ...(m[3] === alias ? [m[4] as string] : []),
    ]),
    ...[...c.matchAll(/\(\w+ = (\w+)\.(\w+)\)/g)].flatMap((m) =>
      m[1] === alias ? [m[2] as string] : [],
    ),
  ]);
}

// The database of a test run is nearly empty, so the planner may filter by an indexed column after
// reading by workspace. On a real table it would take that index, so a column an index can find clears
// the read, whichever plan was picked here: in the scan, or in a join above it.
export function readsNoIndexNarrows(
  p: Plan,
  catalog: Catalog,
  joins: string[] = [],
): Plan[] {
  const table = p["Relation Name"];
  const filter = p.Filter ?? "";
  const hit =
    table !== undefined &&
    catalog.policed.has(table) &&
    ([...filter.matchAll(/::"(\w+)"/g)].some((m) =>
      catalog.enums.has(m[1] as string),
    ) ||
      LIKE_OR_JSON.test(filter)) &&
    !own(p, "Index Name").some((i) => catalog.partial.has(i)) &&
    !catalog.predicates
      .get(table)
      ?.some((pred) => holds(filter, pred, catalog.enums)) &&
    ![
      ...[filter, ...own(p, "Index Cond")].flatMap(compared),
      ...joined(p.Alias, joins),
    ].some((c) => catalog.reachable.get(table)?.has(c));
  const above = [
    ...joins,
    ...(["Join Filter", "Hash Cond", "Merge Cond"] as const).flatMap(
      (k) => p[k] ?? [],
    ),
    ...(p["Join Type"] === "Inner" ? lookups(p.Plans?.[1]) : []),
  ];
  return [
    ...(hit ? [p] : []),
    ...(p.Plans ?? []).flatMap((c) => readsNoIndexNarrows(c, catalog, above)),
  ];
}
