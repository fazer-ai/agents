// A body the operator writes by hand, with the values in it. In a JSON template, a value whose
// placeholder is inside a string goes out as text of that string, whatever quotes, line breaks or
// backslashes it has. Outside a string it goes as it is (a number, a list, an object), and so does
// every value of a template that is not JSON. Rules and limits: docs/integrations.md, "A raw body".

// One placeholder of the template. `parts` is the template of a fixed field, whose own text the
// operator wrote too: it is read as part of the body.
export interface RawBodySlot {
  value: string;
  parts?: RawBodyPart[];
}
export type RawBodyPart = string | RawBodySlot;

// How many strings, one inside the other, are followed: a JSON or GraphQL text inside a JSON string.
// `credentialSpellings` (http.ts) covers a value written at any of these depths.
export const RAW_BODY_DEPTH = 3;

type Unit = string | RawBodySlot;

// The strings a placeholder is inside of, the innermost first. Each one says what the template left
// open right before the placeholder: nothing, or the start of an escape (`\` or `\u00`).
type Levels = string[];

type Reading = Map<RawBodyPart, Levels>;

export const jsonStringText = (text: string): string =>
  JSON.stringify(text).slice(1, -1);

// The media types whose body is JSON: `application/json`, `application/vnd.api+json`.
export function isJsonContentType(type: string): boolean {
  return /[/+]json$/i.test((type.split(";")[0] as string).trim());
}

export function renderRawBody(parts: RawBodyPart[], json: boolean): string {
  return render(parts, (text) =>
    json ? readText(text, 1, "json", true) : null,
  );
}

// The value of one key of a JSON body, or of one query parameter, which may be JSON or a GraphQL
// document of its own. It is not yet written as a string: the caller stringifies the whole body, or
// encodes the parameter.
export function renderKeyValue(parts: RawBodyPart[]): string {
  return render(parts, (text) => readInner(text, 2, true));
}

const FORM = "application/x-www-form-urlencoded";
export const isFormContentType = (type: string): boolean =>
  (type.split(";")[0] as string).trim().toLowerCase() === FORM;

// What separates one pair of a form from the next. Some servers also split on `;`.
export const formValue = (value: string): string =>
  value.replaceAll("&", "%26").replaceAll(";", "%3B");

// A form body, such as `name={{name}}&kind=1`. A value after the `=` of its pair stays in that pair,
// and the rest of it goes as written, since it may already be encoded. A placeholder with no `=`
// before it in its pair may bring whole pairs, so it goes as it is.
export function renderFormBody(parts: RawBodyPart[]): string {
  let afterEquals = false;
  return parts
    .flatMap((p) => withFixedText(p))
    .map((p) => {
      if (typeof p !== "string")
        return afterEquals ? formValue(p.value) : p.value;
      const pair = p.lastIndexOf("&");
      afterEquals = p.includes("=", pair + 1) || (pair < 0 && afterEquals);
      return p;
    })
    .join("");
}

function render(
  parts: RawBodyPart[],
  read: (text: Unit[]) => Reading | null,
): string {
  const first = read(toUnits(parts));
  const template = parts.flatMap((p) => withFixedText(p, first?.get(p)));
  const levels = first && read(toUnits(template));
  return template
    .map((p) => {
      if (typeof p === "string") return p;
      const at = levels?.get(p);
      return at ? insideStrings(p.value, at) : p.value;
    })
    .join("");
}

// A fixed field as the text of the template it stands for. Inside a string, text that is not valid
// content there (`Say "hi" to {{name}}`) is escaped, and the values in it are left to the reading.
function withFixedText(part: RawBodyPart, levels?: Levels): RawBodyPart[] {
  if (typeof part === "string" || !part.parts) return [part];
  if (!levels) return part.parts;
  // A plain letter stands for each value, so that the field's own text is judged alone.
  const text = part.parts
    .map((p) => (typeof p === "string" ? p : "n"))
    .join("");
  if (isContentOf(text, levels)) return part.parts;
  return part.parts.map((p, k) => {
    if (typeof p !== "string") return p;
    return escaped(p, k === 0 ? levels : levels.map(() => ""));
  });
}

const toUnits = (parts: RawBodyPart[]): Unit[] =>
  parts.flatMap((p): Unit[] => (typeof p === "string" ? [...p] : [p]));

const SCALAR = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const CLOSES: Record<string, string> = { "}": "{", "]": "[", ")": "(" };

// The placeholders that are inside a string, or null for a text that is not of this language. Reads
// tokens and brackets, not the whole grammar: what a placeholder outside a string brings is not
// known here, so `{"a":1{{more}}}` is a JSON template too. GraphQL writes its strings as JSON does.
function readText(
  text: Unit[],
  depth: number,
  language: "json" | "graphql",
  // Whether a fixed field is replaced by its text. Inside a string that text is not yet as the string
  // writes it, so there the field stays one value.
  fixed: boolean,
): Reading | null {
  const found: Reading = new Map();
  const open: string[] = [];
  let units = text;
  let i = 0;
  // Whether a GraphQL definition has just closed: only another one may follow it, and the text ends
  // on one.
  let ended = false;
  // The last token read, by its last character. A placeholder is `\0`.
  let last = "";

  const expandFixed = (): boolean => {
    const u = units[i];
    if (typeof u !== "object" || !u.parts || !fixed) return false;
    units = [...units.slice(0, i), ...toUnits(u.parts), ...units.slice(i + 1)];
    return true;
  };

  // A number or a word. Next to a placeholder it may be a piece of a number.
  const readScalar = (): boolean => {
    let touching = typeof units[i - 1] === "object";
    let word = "";
    while (i < units.length) {
      const u = units[i] as Unit;
      if (typeof u !== "string") {
        if (expandFixed()) continue;
        touching = true;
        break;
      }
      if (/[\s{}[\]:,"]/.test(u)) break;
      word += u;
      i++;
    }
    return SCALAR.test(word) || (touching && /^[-+.\deE]+$/.test(word));
  };

  // From past the opening quote to past the closing one, keeping the text the string stands for.
  const readString = (): boolean => {
    const inside: Unit[] = [];
    let pending = "";
    while (i < units.length) {
      const u = units[i++] as Unit;
      if (typeof u !== "string") {
        found.set(u, [pending]);
        inside.push(u);
        pending = "";
      } else if (pending !== "") {
        pending += u;
        if (pending[1] === "u" && pending.length < 6) continue;
        inside.push(...unescaped(pending));
        pending = "";
      } else if (u === "\\") {
        pending = u;
      } else if (u === '"') {
        if (depth >= RAW_BODY_DEPTH) return true;
        for (const [slot, levels] of readInner(inside, depth + 1, false) ?? [])
          found.set(slot, [...levels, ...(found.get(slot) as Levels)]);
        return true;
      } else {
        inside.push(u);
      }
    }
    return false;
  };

  // Whether a string that starts here has a place in the language: in GraphQL, a value between
  // parentheses, and in a JSON object, a key or what follows one. `{"{{x}}","vip"}` and
  // `{job="{{x}}"}` are other texts.
  const isPlaced = (): boolean => {
    const within = open[open.length - 1];
    if (language === "graphql") {
      if (!open.includes("(")) return false;
      if (last === "=") return open[0] === "(";
      return last === ":" || last === "\0" || within === "[";
    }
    return within !== "{" || last === ":" || last === "\0" || isKey();
  };
  const isKey = (): boolean => {
    let k = i + 1;
    while (k < units.length && units[k] !== '"') k += units[k] === "\\" ? 2 : 1;
    do k++;
    while (/^\s$/.test(`${units[k]}`));
    return units[k] === ":" || typeof units[k] === "object";
  };

  while (i < units.length) {
    const u = units[i] as Unit;
    if (typeof u !== "string") {
      if (expandFixed()) continue;
      last = "\0";
      i++;
      continue;
    }
    if (/\s/.test(u)) {
      i++;
      continue;
    }
    if (ended && !DEFINITION.test(textFrom(units, i))) {
      // `{Email}=LOWER("{{x}}")` is a formula.
      return null;
    } else if (u === '"') {
      // Inside a string, a text with quotes outside any bracket is a sentence: `[new] "{{x}}"`.
      if (depth > 1 && open.length === 0) return null;
      if (!isPlaced()) return null;
      i++;
      if (!readString()) return null;
    } else if (u === "{" || u === "[" || (u === "(" && language !== "json")) {
      open.push(u);
      i++;
    } else if (CLOSES[u] && (u !== ")" || language !== "json")) {
      if (open.pop() !== CLOSES[u]) return null;
      ended = language === "graphql" && u === "}" && open.length === 0;
      i++;
    } else if (language === "graphql") {
      // A comment may hold a quote that opens nothing.
      if (u === "#") return null;
      ended = false;
      i++;
    } else if (u === "," || u === ":") {
      if (open.length === 0) return null;
      i++;
    } else if (!readScalar()) return null;
    last = u;
  }
  if (language === "graphql" && !ended) return null;
  return open.length === 0 ? found : null;
}

const DEFINITION = /^(?:query|mutation|subscription|fragment)\b/;
const textFrom = (units: Unit[], i: number): string =>
  units
    .slice(i, i + 13)
    .map((u) => (typeof u === "string" ? u : "\0"))
    .join("");

// A document starts with a keyword and its header (a name, then variables, a directive or the
// selection), or with a selection: a field, a spread or a placeholder (`\0`).
const GRAPHQL =
  /^[\s\0]*(?:(?:query|mutation|subscription|fragment)\b[\w\s\0]*(?:\(\s*[$\0]|[@{])|\{\s*(?:\w|\.\.\.|\0))/;

// The text a string stands for, when it is JSON or a GraphQL document of its own. A block string
// (`"""`) has other escapes, so a document with one is not read.
function readInner(
  inside: Unit[],
  depth: number,
  fixed: boolean,
): Reading | null {
  const text = inside
    .flatMap((u) => (typeof u === "object" && fixed && u.parts) || [u])
    .map((u) => (typeof u === "string" ? u : "\0"))
    .join("");
  if (!/^\s*[{[]/.test(text) && !GRAPHQL.test(text)) return null;
  const json = readText(inside, depth, "json", fixed);
  if (json || !GRAPHQL.test(text) || text.includes('"""')) return json;
  return readText(inside, depth, "graphql", fixed);
}

function unescaped(text: string): string {
  try {
    return JSON.parse(`"${text}"`) as string;
  } catch {
    return text;
  }
}

// `value` as text of the strings it is inside of. A value that already is the content of those
// strings (plain text, or text someone escaped) goes as it is.
function insideStrings(value: string, levels: Levels): string {
  return isContentOf(value, levels) ? value : escaped(value, levels);
}

function escaped(text: string, levels: Levels): string {
  // Backslashes the template left open right before the placeholder are a character of the text: one
  // backslash takes 2^depth of them, so the ones that are missing go first.
  const depth = levels.length;
  const written = levels.reduce(
    (n, pending, k) => (pending === "\\" ? n + 2 ** (depth - 1 - k) : n),
    0,
  );
  const missing = written === 0 ? 0 : 2 ** depth - written;
  return "\\".repeat(missing) + levels.reduce((t) => jsonStringText(t), text);
}

function isContentOf(value: string, levels: Levels): boolean {
  try {
    levels.reduceRight(
      (text, pending) => JSON.parse(`"${pending}${text}"`) as string,
      value,
    );
    return true;
  } catch {
    return false;
  }
}
