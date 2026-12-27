import { appendFileSync } from "node:fs";
import pg from "pg";
// @ts-expect-error pg ships no types for its utils
import { prepareValue } from "pg/lib/utils";

// With SCOPED_PLANS_FILE set (the CI shards do), writes each statement a test sends under the tenant
// policy to that file, once per text. `scripts/scoped-plans.ts` reads their plans afterwards and fails
// on a read that only an enum narrows (docs/tenancy.md, "A scoped read cannot index an enum column").
const file = process.env.SCOPED_PLANS_FILE;

interface Scoped {
  scopedTenant?: string;
}

if (file) {
  const seen = new Set<string>();
  const proto = pg.Client.prototype as unknown as {
    query: (...args: unknown[]) => unknown;
  };
  const query = proto.query;
  proto.query = function (this: Scoped, ...args: unknown[]) {
    const first = args[0] as string | { text?: string; values?: unknown[] };
    const text = typeof first === "string" ? first : first?.text;
    const values =
      (typeof first === "string" ? (args[1] as unknown[]) : first?.values) ??
      [];
    if (typeof text === "string") {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK\s*$)/i.test(text))
        this.scopedTenant = undefined;
      else if (text.includes("set_config('app.tenant_id'"))
        this.scopedTenant = String(values[0] ?? "");
      else if (text.includes("set_config('role'"))
        this.scopedTenant = undefined;
      else if (
        this.scopedTenant &&
        !seen.has(text) &&
        /^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(text)
      ) {
        seen.add(text);
        appendFileSync(
          file,
          `${JSON.stringify({
            text,
            values: (Array.isArray(values) ? values : []).map((v) => {
              const p = prepareValue(v);
              return Buffer.isBuffer(p) ? `\\x${p.toString("hex")}` : p;
            }),
            tenant: this.scopedTenant,
            from: new Error().stack
              ?.split("\n")
              .find(
                (l) => l.includes("/src/modules/") || l.includes("/src/graph/"),
              )
              ?.trim(),
          })}\n`,
        );
      }
    }
    return query.apply(this, args);
  };
}
