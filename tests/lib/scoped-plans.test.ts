import { describe, expect, test } from "bun:test";
import { type Catalog, type Plan, readsNoIndexNarrows } from "./scoped-plans";

const catalog: Catalog = {
  policed: new Set(["jobs"]),
  enums: new Set(["JobStatus"]),
  partial: new Set(["jobs_open_idx"]),
  predicates: new Map([
    [
      "jobs",
      [
        "(cleared_at IS NULL)",
        `(status = ANY (ARRAY['QUEUED'::"JobStatus", 'RUNNING'::"JobStatus"]))`,
      ],
    ],
  ]),
  reachable: new Map([["jobs", new Set(["id", "dedupe_key"])]]),
};
const status = `(status = 'PENDING'::"JobStatus")`;
const scan = (p: Partial<Plan>): Plan => ({
  "Node Type": "Index Scan",
  "Relation Name": "jobs",
  "Index Name": "jobs_tenant_id_idx",
  "Index Cond": "(tenant_id = '1'::bigint)",
  ...p,
});
const flagged = (p: Plan) => readsNoIndexNarrows(p, catalog).length;

describe("the reads no index narrows", () => {
  test("an enum alone, or beside a LIKE or a JSON field, is one", () => {
    expect(flagged(scan({ Filter: status }))).toBe(1);
    expect(
      flagged(scan({ Filter: `((dedupe_key ~~ 'a:%'::text) AND ${status})` })),
    ).toBe(1);
    expect(
      flagged(
        scan({
          Filter: `(((payload ->> 'id'::text) = '1'::text) AND ${status})`,
        }),
      ),
    ).toBe(1);
    expect(
      flagged(scan({ Filter: `((id <> '1'::bigint) AND ${status})` })),
    ).toBe(1);
  });

  test("a column an index finds clears it, in the condition or still in the filter", () => {
    expect(
      flagged(scan({ Filter: `((id = '1'::bigint) AND ${status})` })),
    ).toBe(0);
    expect(
      flagged(
        scan({ Filter: `(starts_with(dedupe_key, 'a:'::text) AND ${status})` }),
      ),
    ).toBe(0);
    expect(
      flagged(
        scan({
          "Index Cond":
            "((tenant_id = '1'::bigint) AND (dedupe_key ~>=~ 'a:'::text))",
          Filter: status,
        }),
      ),
    ).toBe(0);
  });

  test("a partial index on the enum clears it, under a bitmap too", () => {
    expect(
      flagged(scan({ "Index Name": "jobs_open_idx", Filter: status })),
    ).toBe(0);
    expect(
      flagged(
        scan({
          "Node Type": "Bitmap Heap Scan",
          "Index Name": undefined,
          "Index Cond": undefined,
          Filter: status,
          Plans: [
            { "Node Type": "Bitmap Index Scan", "Index Name": "jobs_open_idx" },
          ],
        }),
      ),
    ).toBe(0);
  });

  test("the predicate of a partial index in the filter clears it, whichever index was read", () => {
    expect(
      flagged(scan({ Filter: `((cleared_at IS NULL) AND ${status})` })),
    ).toBe(0);
    expect(
      flagged(scan({ Filter: `((cleared_at IS NOT NULL) AND ${status})` })),
    ).toBe(1);
  });

  test("so does an enum asked for only by values that index holds, as literals", () => {
    const by = (filter: string) => flagged(scan({ Filter: filter }));
    expect(by(`(status = 'QUEUED'::"JobStatus")`)).toBe(0);
    expect(
      by(
        `((status = 'QUEUED'::"JobStatus") OR ((status = 'RUNNING'::"JobStatus") AND (attempts = 0)))`,
      ),
    ).toBe(0);
    expect(by(`(status = ANY ('{QUEUED,RUNNING}'::"JobStatus"[]))`)).toBe(0);
    expect(by(`(status = ANY ('{QUEUED,DONE}'::"JobStatus"[]))`)).toBe(1);
    expect(by(`(status <> 'QUEUED'::"JobStatus")`)).toBe(1);
    expect(by(`(status <> ALL ('{QUEUED,RUNNING}'::"JobStatus"[]))`)).toBe(1);
    expect(by(`(status = ('QUEUED'::cstring)::"JobStatus")`)).toBe(1);
  });

  test("a join on a column an index finds clears it, unless the other side is computed", () => {
    const join = (p: Partial<Plan>, alias = "j") =>
      flagged({
        "Node Type": "Nested Loop",
        ...p,
        Plans: [
          {
            "Node Type": "Materialize",
            Plans: [scan({ Alias: alias, Filter: status })],
          },
        ],
      });
    expect(join({ "Join Filter": "(j.id = a.job_id)" })).toBe(0);
    expect(join({ "Hash Cond": "(a.key = j.dedupe_key)" })).toBe(0);
    expect(join({ "Merge Cond": "(j.id = a.job_id)" })).toBe(0);
    expect(join({ "Join Filter": "(j.dedupe_key = (a.id)::text)" })).toBe(1);
    expect(join({ "Join Filter": "(j.attempts = a.n)" })).toBe(1);
    expect(join({ "Join Filter": "(j.id = a.job_id)" }, "other")).toBe(1);
  });

  test("so does the lookup an inner nested loop makes from it, the join read from the other end", () => {
    const loop = (cond: string, p: Partial<Plan> = {}, inner = {}) =>
      flagged({
        "Node Type": "Nested Loop",
        "Join Type": "Inner",
        ...p,
        Plans: [
          scan({ Alias: "j", Filter: status }),
          {
            "Node Type": "Memoize",
            Plans: [
              {
                "Node Type": "Index Scan",
                "Relation Name": "notes",
                Alias: "n",
                "Index Cond": cond,
                ...inner,
              },
            ],
          },
        ],
      });
    expect(loop("(job_id = j.id)")).toBe(0);
    expect(loop("((tenant_id = '1'::bigint) AND (job_id = j.id))")).toBe(0);
    expect(loop("(job_id = j.attempts)")).toBe(1);
    expect(loop("(job_id = other.id)")).toBe(1);
    expect(loop("(job_key = (j.id)::text)")).toBe(1);
    // Every row of the outer side is wanted there, or the lookup is not the join.
    expect(loop("(job_id = j.id)", { "Join Type": "Left" })).toBe(1);
    expect(
      loop("(job_id = j.id)", {}, { "Parent Relationship": "SubPlan" }),
    ).toBe(1);
  });

  test("a LIKE or a JSON field alone is one too", () => {
    const by = (filter: string) => flagged(scan({ Filter: filter }));
    expect(by("(dedupe_key ~~ 'a:%'::text)")).toBe(1);
    expect(by("(name ~~* '%a%'::text)")).toBe(1);
    expect(by("((payload ->> 'id'::text) = '1'::text)")).toBe(1);
    expect(by("((payload #> '{a,b}'::text[]) = '1'::jsonb)")).toBe(1);
    expect(
      by("((id = '1'::bigint) AND ((payload ->> 'id'::text) = '1'::text))"),
    ).toBe(0);
  });

  test("the rest of a partial predicate is asked for too, not only its enum", () => {
    const by = (filter: string) =>
      readsNoIndexNarrows(scan({ Filter: filter }), {
        ...catalog,
        predicates: new Map([
          ["jobs", [`((status = 'QUEUED'::"JobStatus") AND (cause IS NULL))`]],
        ]),
      }).length;
    const queued = `(status = 'QUEUED'::"JobStatus")`;
    expect(by(`((cause IS NULL) AND ${queued})`)).toBe(0);
    expect(by(queued)).toBe(1);
  });

  test("a table with no tenant policy is not its business", () => {
    expect(flagged(scan({ "Relation Name": "users", Filter: status }))).toBe(0);
  });

  test("a filter with none of them is not its business, and a read under a write is", () => {
    expect(flagged(scan({ Filter: "(attempts = 0)" }))).toBe(0);
    expect(
      flagged({
        "Node Type": "ModifyTable",
        "Relation Name": "jobs",
        Plans: [scan({ Filter: status })],
      }),
    ).toBe(1);
  });
});
