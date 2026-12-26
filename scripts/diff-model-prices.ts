#!/usr/bin/env bun
// What a refresh of the price table changed, as the Markdown body of the scheduled refresh's pull
// request; by hand, run it against the table as it was before a refresh:
//
//   git show HEAD:src/modules/pricing/model-prices.json > old.json
//   bun scripts/diff-model-prices.ts [--changed] old.json src/modules/pricing/model-prices.json
//
// `--changed` prints only whether any rates moved (every refresh rewrites source commit and date).
// Provider defaults come first: they bill an operator who never picked a model.

import { PROVIDER_DEFAULT_MODEL } from "@/graph/model-defaults";
import { tableKeys } from "@/modules/pricing/price";

type Rates = {
  input: number;
  cachedInput?: number;
  cacheWrite?: number;
  output: number;
};
type Entry = Rates & {
  tiers?: (Rates & { above: number })[];
  // On a model its source no longer lists, whose last rates the table keeps (scripts/price-sources.ts).
  lastListed?: string;
};

export interface PriceTable {
  source: string;
  openrouter?: { source: string; hash: string };
  readAt: string;
  models: Record<string, Entry>;
}

export interface PriceDiff {
  changed: boolean;
  markdown: string;
}

// GitHub refuses a pull request body past 65,536 characters. The first refresh after a long gap can
// add a hundred models; the diff on the PR still has every row.
export const BODY_LIMIT = 60_000;

const RATE_FIELDS: [keyof Rates, string][] = [
  ["input", "input"],
  ["cachedInput", "cached input"],
  ["cacheWrite", "cache write"],
  ["output", "output"],
];

const usd = (v: number | undefined): string =>
  v === undefined ? "none" : `$${v}`;

const thousands = (above: number): string =>
  above % 1000 === 0 ? `${above / 1000}K` : String(above);

// Every rate a row carries, flattened to a label, so two rows compare field by field and a tier that
// appears or disappears reads as its rates going from "none" to a price or back.
function flatten(entry: Entry | undefined): Map<string, number | undefined> {
  const out = new Map<string, number | undefined>();
  if (!entry) return out;
  for (const [field, label] of RATE_FIELDS) out.set(label, entry[field]);
  for (const tier of entry.tiers ?? []) {
    for (const [field, label] of RATE_FIELDS) {
      out.set(`${label} above ${thousands(tier.above)}`, tier[field]);
    }
  }
  return out;
}

interface RateChange {
  rate: string;
  old: number | undefined;
  new: number | undefined;
}

function rateChanges(a: Entry | undefined, b: Entry | undefined): RateChange[] {
  const fa = flatten(a);
  const fb = flatten(b);
  const labels = [...new Set([...fa.keys(), ...fb.keys()])];
  return labels
    .filter((l) => fa.get(l) !== fb.get(l))
    .map((l) => ({ rate: l, old: fa.get(l), new: fb.get(l) }));
}

const rateList = (entry: Rates): string =>
  RATE_FIELDS.map(([f, label]) => `${label} ${usd(entry[f])}`).join(", ");

function rowCells(entry: Entry): string {
  const tiers = (entry.tiers ?? [])
    // All four rates: a long-context call is priced from the tier's own, cache included.
    .map((t) => `above ${thousands(t.above)}: ${rateList(t)}`)
    .join("; ");
  return `${RATE_FIELDS.map(([f]) => usd(entry[f])).join(" | ")} | ${tiers || "none"}`;
}

const ROW_HEADER = [
  "| Model | Input | Cached input | Cache write | Output | Long context |",
  "| --- | --- | --- | --- | --- | --- |",
];

const shortSource = (source: string): string =>
  /\/blob\/([0-9a-f]{12})/.exec(source)?.[1] ?? source;

// The reads a table was built from, as `PRICE_TABLE_VERSION` spells them.
const tableLabel = (t: PriceTable): string =>
  `litellm@${shortSource(t.source)}${t.openrouter ? `+openrouter@${t.openrouter.hash}` : ""}`;

export function diffModelPrices(
  oldTable: PriceTable,
  newTable: PriceTable,
  defaults: Record<string, string> = PROVIDER_DEFAULT_MODEL,
): PriceDiff {
  const a = oldTable.models;
  const b = newTable.models;
  const added = Object.keys(b)
    .filter((k) => !(k in a))
    .sort();
  const removed = Object.keys(a)
    .filter((k) => !(k in b))
    .sort();
  const changed = Object.keys(b)
    .filter((k) => k in a)
    .sort()
    .map((k) => ({ key: k, changes: rateChanges(a[k], b[k]) }))
    .filter((c) => c.changes.length > 0);
  const shared = Object.keys(b)
    .filter((k) => k in a)
    .sort();
  const kept = shared.filter((k) => b[k]?.lastListed && !a[k]?.lastListed);
  const back = shared.filter((k) => a[k]?.lastListed && !b[k]?.lastListed);

  if (
    [added, removed, changed, kept, back].every((group) => group.length === 0)
  ) {
    return {
      changed: false,
      markdown: `No model's price changed between ${tableLabel(oldTable)} and ${tableLabel(newTable)}.\n`,
    };
  }

  const lines: string[] = [
    `The price table was read again, OpenRouter's rows from OpenRouter's models API and the rest from LiteLLM: ${tableLabel(oldTable)} (${oldTable.readAt}) to ${tableLabel(newTable)} (${newTable.readAt}). Rates are USD per million tokens.`,
    "",
    `${changed.length} changed, ${added.length} added, ${removed.length} removed, ${kept.length} no longer listed (price kept), ${back.length} listed again.`,
  ];
  // Every row a provider's default could be priced from, the way the runtime looks it up, in
  // either table: a default's row is marked where it appears and listed first in each section, so
  // it stands out and each model is still told exactly once.
  const defaultKeys = new Set<string>();
  for (const [provider, model] of Object.entries(defaults)) {
    if (!model) continue;
    for (const k of tableKeys(provider, model))
      if (k in a || k in b) defaultKeys.add(k);
  }
  const mark = (k: string) => (defaultKeys.has(k) ? " (default)" : "");
  const defaultsFirst = (x: string, y: string) =>
    Number(defaultKeys.has(y)) - Number(defaultKeys.has(x)) ||
    x.localeCompare(y);
  if (defaultKeys.size > 0)
    lines.push(
      "",
      "Rows marked (default) are what an agent that never picked a model is billed at (`src/graph/model-defaults.ts`).",
    );

  if (changed.length > 0) {
    lines.push(
      "",
      "## Changed",
      "",
      "| Model | Rate | Old | New |",
      "| --- | --- | --- | --- |",
    );
    for (const c of [...changed].sort((x, y) => defaultsFirst(x.key, y.key))) {
      for (const r of c.changes) {
        lines.push(
          `| \`${c.key}\`${mark(c.key)} | ${r.rate} | ${usd(r.old)} | ${usd(r.new)} |`,
        );
      }
    }
  }
  if (added.length > 0) {
    lines.push("", "## Added", "", ...ROW_HEADER);
    for (const k of [...added].sort(defaultsFirst)) {
      lines.push(`| \`${k}\`${mark(k)} | ${rowCells(b[k] as Entry)} |`);
    }
  }
  if (back.length > 0) {
    lines.push(
      "",
      "## Listed again",
      "",
      "Their source lists these again, so they follow its price from now on. A rate that moved is under Changed.",
      "",
      ...[...back].sort(defaultsFirst).map((k) => `- \`${k}\`${mark(k)}`),
    );
  }
  if (kept.length > 0) {
    lines.push(
      "",
      "## No longer listed, price kept",
      "",
      "Their source dropped these. A call to one is still priced, at the last rates the table read.",
      "",
      ...ROW_HEADER,
    );
    for (const k of [...kept].sort(defaultsFirst)) {
      lines.push(`| \`${k}\`${mark(k)} | ${rowCells(b[k] as Entry)} |`);
    }
  }
  if (removed.length > 0) {
    lines.push(
      "",
      "## Removed",
      "",
      "Their source still lists these, but without a price. A call to one of these is priced as unknown (no cost) from the moment this merges, unless another row of the same model is added above.",
      "",
      ...ROW_HEADER,
    );
    for (const k of [...removed].sort(defaultsFirst)) {
      lines.push(`| \`${k}\`${mark(k)} | ${rowCells(a[k] as Entry)} |`);
    }
  }

  let markdown = `${lines.join("\n")}\n`;
  if (markdown.length > BODY_LIMIT) {
    const cut = markdown.lastIndexOf("\n", BODY_LIMIT);
    markdown = `${markdown.slice(0, cut)}\n\nThe summary stops here for length; the file diff has every row.\n`;
  }
  return { changed: true, markdown };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const onlyChanged = args[0] === "--changed";
  const [oldPath, newPath] = onlyChanged ? args.slice(1) : args;
  if (!oldPath || !newPath) {
    console.error(
      "usage: bun scripts/diff-model-prices.ts [--changed] <old.json> <new.json>",
    );
    process.exit(2);
  }
  const diff = diffModelPrices(
    (await Bun.file(oldPath).json()) as PriceTable,
    (await Bun.file(newPath).json()) as PriceTable,
  );
  process.stdout.write(onlyChanged ? `${diff.changed}\n` : diff.markdown);
}
