import { Liquid } from "liquidjs";
import { clipText } from "@/lib/text";
import { isOpenNow } from "@/modules/business-hours/announce";
import type { Schedule } from "@/modules/business-hours/hours";
import { DEFAULT_TIMEZONE, formatParts, partsInTimezone } from "./time";

// Conditional sections in operator text (`{% if contato.plataforma == "ios" %}…{% endif %}`), run
// through Liquid wired so that it can only CHOOSE text, never print it: the output delimiters are set
// to a string no stored text can hold (Postgres refuses NUL), so every `{{ }}` stays a literal for
// `interpolatePromptVars`, and every tag but `if`/`unless` is unregistered. A value therefore never
// reaches the prompt through a condition, which is what lets a customer-written attribute steer the
// choice without gaining the authority of an instruction. docs/prompt-conditions.md has the contract.

// The attribute scopes a condition reads, by the name the operator writes.
export const CONDITION_ATTRIBUTE_ROOTS = {
  contato: "contact",
  conversa: "conversation",
} as const;
export type ConditionAttributeRoot = keyof typeof CONDITION_ATTRIBUTE_ROOTS;

export const CONDITION_VARS = [
  "hoje",
  "agora",
  "canal",
  "dentro_do_horario",
] as const;
export type ConditionVar = (typeof CONDITION_VARS)[number];

// Every tag counts (`elsif`, `else` and the closers too). Far above any real prompt, low enough that
// nesting cannot exhaust the parser's stack.
export const CONDITION_TAGS_MAX = 200;
// A stored string is legitimately long (an address), but nothing compares against kilobytes.
const CONDITION_VALUE_MAX = 1000;

const BRANCH_TAGS = new Set(["if", "elsif", "else", "unless"]);
const ALLOWED_TAGS = new Set([...BRANCH_TAGS, "endif", "endunless"]);

const NEVER = "\u0000\u0001";
const liquid = new Liquid({
  outputDelimiterLeft: NEVER,
  outputDelimiterRight: NEVER,
  ownPropertyOnly: true,
  strictVariables: false,
  strictFilters: true,
  cache: false,
  parseLimit: 1_000_000,
  renderLimit: 200,
  memoryLimit: 10_000_000,
});
// NOTE: `if` and `unless` parse their own `elsif`/`else`/closers, so they are the only tags left.
for (const name of Object.keys(liquid.tags)) {
  if (name !== "if" && name !== "unless") delete liquid.tags[name];
}
for (const name of Object.keys(liquid.filters)) delete liquid.filters[name];

export type ConditionIssueCode =
  | "syntax"
  | "tag"
  | "expression"
  | "variable"
  | "attribute"
  | "unavailable"
  | "limit";

export interface ConditionIssue {
  code: ConditionIssueCode;
  // The tag or the dotted name at fault, when there is one.
  name?: string;
  line?: number;
}

export interface ConditionScope {
  // The keys this agent selects per scope. Omitted: any key (the runtime, where an unselected key is
  // simply empty). `null`: this text's surface has no attributes at all.
  attributes?: {
    contact: readonly string[];
    conversation: readonly string[];
  } | null;
  // The plain variables this text's surface can answer. Omitted: all of them.
  vars?: readonly ConditionVar[];
}

export interface ConditionValues {
  contato: Record<string, unknown>;
  conversa: Record<string, unknown>;
  hoje: string;
  agora: string;
  canal: string;
  // Absent where the caller has no schedule, which reads as false.
  dentro_do_horario?: boolean;
}

interface ScannedTag {
  name: string;
  args: string;
  // The trimmed inside of the tag, without whitespace control: what the editor shows.
  inner: string;
  start: number;
  end: number;
  line: number;
}

export function hasConditionalBlocks(text: string): boolean {
  return text.includes("{%");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

// Liquid's own rule for where a tag ends (the first `%}`, quotes or not), so the scan and the parser
// agree about every tag.
function scanTags(text: string): ScannedTag[] | ConditionIssue {
  const out: ScannedTag[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf("{%", from);
    if (start < 0) return out;
    const close = text.indexOf("%}", start + 2);
    if (close < 0) return { code: "syntax", line: lineAt(text, start) };
    if (out.length >= CONDITION_TAGS_MAX) return { code: "limit" };
    let inner = text.slice(start + 2, close);
    if (inner.startsWith("-")) inner = inner.slice(1);
    if (inner.endsWith("-")) inner = inner.slice(0, -1);
    inner = inner.trim();
    const m = /^(#|[A-Za-z_]\w*)/.exec(inner);
    const name = m?.[1] ?? "";
    out.push({
      name,
      args: inner.slice(name.length).trim(),
      inner,
      start,
      end: close + 2,
      line: lineAt(text, start),
    });
    from = close + 2;
  }
}

const CONDITION_TAGS = new Set(["if", "elsif", "unless"]);
const COMPARATORS = new Set(["==", "!=", "<", ">", "<=", ">=", "contains"]);
const CONDITION_TOKEN =
  /\s*("[^"]*"|'[^']*'|==|!=|<>|<=|>=|<|>|-?\d+(?:\.\d+)?|[A-Za-z_][\w.-]*)/y;

// Liquid parses `hoje ==`, a trailing `or` and an unterminated quote without complaint, and renders
// them as a branch nobody wrote. A condition is operand (comparator operand)? joined by and/or.
function isCompleteCondition(args: string): boolean {
  const tokens: string[] = [];
  CONDITION_TOKEN.lastIndex = 0;
  let at = 0;
  while (at < args.length) {
    CONDITION_TOKEN.lastIndex = at;
    const m = CONDITION_TOKEN.exec(args);
    if (!m) return args.slice(at).trim() === "";
    tokens.push(m[1] as string);
    at = CONDITION_TOKEN.lastIndex;
  }
  let i = 0;
  const operand = () => {
    const t = tokens[i];
    if (t === undefined || COMPARATORS.has(t) || t === "and" || t === "or") {
      return false;
    }
    i++;
    return true;
  };
  for (;;) {
    if (!operand()) return false;
    if (COMPARATORS.has(tokens[i] ?? "")) {
      i++;
      if (!operand()) return false;
    }
    if (i === tokens.length) return true;
    if (tokens[i] !== "and" && tokens[i] !== "or") return false;
    i++;
  }
}

function lineOfError(e: unknown): number | undefined {
  const m = /line:(\d+)/.exec(e instanceof Error ? e.message : String(e));
  return m ? Number(m[1]) : undefined;
}

// Whether `text` is a valid conditional text for `scope`; null when it is (a text without any tag
// always is). The first problem found, in source order for tags and expressions.
export function checkConditionalBlocks(
  text: string,
  scope: ConditionScope = {},
): ConditionIssue | null {
  if (!hasConditionalBlocks(text)) return null;
  const tags = scanTags(text);
  if (!Array.isArray(tags)) return tags;
  for (const tag of tags) {
    if (!tag.name) return { code: "syntax", line: tag.line };
    if (!ALLOWED_TAGS.has(tag.name)) {
      return { code: "tag", name: tag.name, line: tag.line };
    }
    const bare = tag.args.replace(/"[^"]*"|'[^']*'/g, '""');
    if (/[|[\]()]|\.\./.test(bare)) {
      return { code: "expression", name: tag.name, line: tag.line };
    }
    if (CONDITION_TAGS.has(tag.name) && !isCompleteCondition(tag.args)) {
      return { code: "syntax", line: tag.line };
    }
  }
  let parsed: ReturnType<Liquid["parse"]>;
  try {
    parsed = liquid.parse(text);
  } catch (e) {
    return { code: "syntax", line: lineOfError(e) };
  }
  let segments: Array<Array<string | number | unknown>>;
  try {
    segments = liquid.globalVariableSegmentsSync(parsed) as typeof segments;
  } catch (e) {
    return { code: "syntax", line: lineOfError(e) };
  }
  const vars = scope.vars ?? CONDITION_VARS;
  // The variable walk carries no position: the first tag naming the variable is where it is.
  const at = (name: string) => {
    const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^\\w.])${quoted}(?![\\w.])`);
    return tags.find((t) => re.test(t.args))?.line;
  };
  for (const path of segments) {
    if (!path.every((s) => typeof s === "string")) {
      return { code: "expression", line: at(String(path[0])) };
    }
    const name = (path as string[]).join(".");
    const [root = "", key] = path as string[];
    if (root in CONDITION_ATTRIBUTE_ROOTS && path.length === 2 && key) {
      if (scope.attributes === null) {
        return { code: "unavailable", name, line: at(name) };
      }
      const selected =
        scope.attributes?.[
          CONDITION_ATTRIBUTE_ROOTS[root as ConditionAttributeRoot]
        ];
      if (selected && !selected.includes(key)) {
        return { code: "attribute", name, line: at(name) };
      }
      continue;
    }
    if ((CONDITION_VARS as readonly string[]).includes(root)) {
      if (path.length !== 1) return { code: "variable", name, line: at(name) };
      if (!vars.includes(root as ConditionVar)) {
        return { code: "unavailable", name, line: at(name) };
      }
      continue;
    }
    return { code: "variable", name, line: at(name) };
  }
  return null;
}

// The text with each block resolved. A text the checker refuses renders exactly as written: that is
// a prompt saved before conditions existed, or one written for Chatwoot's own Liquid, and either
// keeps its behavior. The save path refuses such a text, so only a stored one reaches here.
// Liquid answers `size` from the object itself (its key count) unless the object owns that key, so
// an attribute that is not set would read as a number. Owning it, even unset, reads as missing.
function attributeBag(
  values: Record<string, unknown>,
): Record<string, unknown> {
  return { size: undefined, ...values };
}

function renderScope(values: ConditionValues): Record<string, unknown> {
  return {
    ...values,
    contato: attributeBag(values.contato),
    conversa: attributeBag(values.conversa),
  };
}

// The customer sees nothing when a text falls back to the literal, so the operator learns it from
// the server log. This module also runs in the browser (the editor's preview), so the log is
// injected by the server at boot (`installPromptConditionsLog`). It hears each distinct text once
// per process (every turn renders the same prompt), with the problem and the line, never the text.
// The set is bounded and simply starts over when full.
export interface LiteralFallback {
  issue: ConditionIssue["code"] | "render";
  line?: number;
  length: number;
}
let literalReporter: ((f: LiteralFallback) => void) | null = null;
export function setLiteralFallbackReporter(
  report: ((f: LiteralFallback) => void) | null,
): void {
  literalReporter = report;
}

const warnedTexts = new Set<string>();
const WARNED_TEXTS_MAX = 500;

function warnLiteral(
  text: string,
  issue: LiteralFallback["issue"],
  line?: number,
): void {
  if (!literalReporter) return;
  const key = `${issue}\u0000${text}`;
  if (warnedTexts.has(key)) return;
  if (warnedTexts.size >= WARNED_TEXTS_MAX) warnedTexts.clear();
  warnedTexts.add(key);
  literalReporter({ issue, line, length: text.length });
}

export function renderConditionalBlocks(
  text: string,
  values: ConditionValues,
): string {
  if (!hasConditionalBlocks(text)) return text;
  const issue = checkConditionalBlocks(text);
  if (issue) {
    warnLiteral(text, issue.code, issue.line);
    return text;
  }
  try {
    return liquid.parseAndRenderSync(text, renderScope(values));
  } catch {
    warnLiteral(text, "render");
    return text;
  }
}

function conditionValue(v: unknown): unknown {
  if (typeof v === "string") {
    return v.trim() ? clipText(v, CONDITION_VALUE_MAX) : undefined;
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "boolean") return v;
  if (Array.isArray(v)) {
    const items = v
      .filter(
        (i) =>
          (typeof i === "string" && i.trim() !== "") ||
          (typeof i === "number" && Number.isFinite(i)) ||
          typeof i === "boolean",
      )
      .map((i) =>
        typeof i === "string" ? clipText(i, CONDITION_VALUE_MAX) : i,
      );
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function conditionBag(bag: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) return out;
  for (const [k, raw] of Object.entries(bag)) {
    const v = conditionValue(raw);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface ConditionSource {
  now: Date;
  timezone?: string;
  canal?: string;
  // The SELECTED attributes' stored values, per scope. Anything else is absent, so it reads empty.
  attributes?: { contact?: unknown; conversation?: unknown };
  // Omitted: the caller has no notion of a schedule. A null schedule is always open.
  availability?: { schedule: Schedule | null };
}

export function conditionValuesFor(src: ConditionSource): ConditionValues {
  const parts = partsInTimezone(src.now, src.timezone || DEFAULT_TIMEZONE);
  return {
    contato: conditionBag(src.attributes?.contact),
    conversa: conditionBag(src.attributes?.conversation),
    hoje: formatParts(parts, "YYYY-MM-DD"),
    agora: formatParts(parts, "HH:mm"),
    canal: src.canal ?? "",
    ...(src.availability
      ? { dentro_do_horario: isOpenNow(src.availability.schedule, src.now) }
      : {}),
  };
}

export interface ConditionBlockReport {
  line: number;
  branches: Array<{ condition: string; kept: boolean }>;
}

// Which branch of every block (nested ones included, in source order) these values keep. Marks each
// branch with a token and renders: a branch is kept when its token survives. Empty for a text the
// checker refuses, which renders as written.
export function explainConditionalBlocks(
  text: string,
  values: ConditionValues,
): ConditionBlockReport[] {
  if (!hasConditionalBlocks(text) || checkConditionalBlocks(text)) return [];
  const tags = scanTags(text);
  if (!Array.isArray(tags)) return [];
  const blocks: ConditionBlockReport[] = [];
  const stack: ConditionBlockReport[] = [];
  const marks: Array<{ at: number; token: string }> = [];
  const owners: Array<{ block: ConditionBlockReport; index: number }> = [];
  for (const tag of tags) {
    if (tag.name === "if" || tag.name === "unless") {
      const block: ConditionBlockReport = { line: tag.line, branches: [] };
      blocks.push(block);
      stack.push(block);
    }
    const top = stack[stack.length - 1];
    if (top && BRANCH_TAGS.has(tag.name)) {
      top.branches.push({ condition: tag.inner, kept: false });
      const token = `${owners.length}`;
      marks.push({ at: tag.end, token });
      owners.push({ block: top, index: top.branches.length - 1 });
    }
    if (tag.name === "endif" || tag.name === "endunless") stack.pop();
  }
  let marked = "";
  let from = 0;
  for (const m of marks) {
    marked += text.slice(from, m.at) + m.token;
    from = m.at;
  }
  marked += text.slice(from);
  let rendered: string;
  try {
    rendered = liquid.parseAndRenderSync(marked, renderScope(values));
  } catch {
    return [];
  }
  owners.forEach(({ block, index }, i) => {
    const branch = block.branches[index];
    if (branch && rendered.includes(`${i}`)) branch.kept = true;
  });
  return blocks;
}

const DATE_LITERAL = `["'](\\d{4}-\\d{2}-\\d{2})["']`;
const HOJE_FIRST = new RegExp(`\\bhoje\\s*(==|<=|<)\\s*${DATE_LITERAL}`, "g");
const DATE_FIRST = new RegExp(`${DATE_LITERAL}\\s*(==|>=|>)\\s*hoje\\b`, "g");

// The `if`/`elsif` conditions that compare `hoje` with a date such that they can no longer hold on
// `today` or after: an equality with a past date, or an upper bound already passed. The editor warns
// about them, since a seasonal block left behind keeps costing nothing and doing nothing.
export function findPastDateConditions(
  text: string,
  today: string,
): Array<{ line: number; date: string }> {
  if (!hasConditionalBlocks(text)) return [];
  const tags = scanTags(text);
  if (!Array.isArray(tags)) return [];
  const out: Array<{ line: number; date: string }> = [];
  const dead = (op: string, date: string) =>
    op === "<" ? date <= today : date < today;
  for (const tag of tags) {
    if (tag.name !== "if" && tag.name !== "elsif") continue;
    for (const m of tag.args.matchAll(HOJE_FIRST)) {
      const [, op = "", date = ""] = m;
      if (dead(op, date)) out.push({ line: tag.line, date });
    }
    for (const m of tag.args.matchAll(DATE_FIRST)) {
      const [, date = "", op = ""] = m;
      const flipped = op === ">" ? "<" : op === ">=" ? "<=" : "==";
      if (dead(flipped, date)) out.push({ line: tag.line, date });
    }
  }
  return out;
}
