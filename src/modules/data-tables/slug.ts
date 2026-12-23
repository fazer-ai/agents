import { isNativeToolName, RAG_TOOL_NAMES } from "@/graph/tools/catalog";

// The slug rules of a data table, free of the database so the console can show the name the server
// will pick. A table answers for THREE tool names (`query_<slug>` and the two write names), all of
// them held from the day it is created, so a tool added later never finds its name taken.

export const DATA_TABLE_SLUG_MAX = 40;
export const DATA_TABLE_TOOL_PREFIXES = [
  "query_",
  "insert_",
  "update_",
] as const;

// Single inner underscores only: a tool name is stored with runs collapsed and the ends trimmed, so
// any other slug would hold names no tool can be compared with.
const SHAPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

export function isDataTableSlug(slug: string): boolean {
  return SHAPE.test(slug) && slug.length <= DATA_TABLE_SLUG_MAX;
}

export function slugifyDataTableName(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const named = slug === "" ? "tabela" : slug;
  return (/^[a-z]/.test(named) ? named : `t_${named}`)
    .slice(0, DATA_TABLE_SLUG_MAX)
    .replace(/_+$/, "");
}

export function dataTableToolNames(slug: string): string[] {
  return DATA_TABLE_TOOL_PREFIXES.map((p) => `${p}${slug}`);
}

export function dataTableQueryToolName(slug: string): string {
  return `query_${slug}`;
}

// `slug`, then `slug_2`, `slug_3`, cut so the suffix always fits.
export function numberedSlug(slug: string, n: number): string {
  if (n < 2) return slug;
  const suffix = `_${n}`;
  const cut = slug.slice(0, DATA_TABLE_SLUG_MAX - suffix.length);
  return `${cut.replace(/_+$/, "")}${suffix}`;
}

export function slugUsesBuiltInName(slug: string): boolean {
  return dataTableToolNames(slug).some(
    (n) =>
      isNativeToolName(n) || (RAG_TOOL_NAMES as readonly string[]).includes(n),
  );
}
