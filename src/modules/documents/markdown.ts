import { DOCUMENT_TOKEN_RE, sanitizeDocumentValue } from "./tokens";

// The tiny markdown a `text` block understands, and nothing more: **bold**, *italic* / _italic_,
// line breaks, and `- ` bullets. Deliberately not a markdown library: @react-pdf/renderer has no
// HTML, and a construct with no layout would print as its own source text, so the set maps 1:1 onto
// primitives the renderer draws. Pure and total: nothing throws, and an unmatched marker stays literal.

export interface InlineSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
}

export interface MarkdownLine {
  kind: "paragraph" | "bullet";
  spans: InlineSpan[];
}

const MARKERS: { token: string; key: "bold" | "italic" }[] = [
  { token: "**", key: "bold" },
  { token: "*", key: "italic" },
  { token: "_", key: "italic" },
];

// Stands for a field's value while the template is read. No text can carry it: a template and a value
// are both stored where Postgres refuses it.
const HELD = "\u0000";

// A held value counts as a word, so `{{a}}_{{b}}` keeps its underscore whatever the values are. An
// underscore beside another counts as one too: a line to sign is text.
const WORD_RE = /[\p{L}\p{N}_]/u;
const isWord = (ch = "") => ch === HELD || WORD_RE.test(ch);

const isInk = (ch = "") => /\S/.test(ch);

// A word with one of these is a link, an e-mail address or a file name: "://", an "@" or a dot with a letter
// after it, or a field with a path after it. A looser test than any of the three on purpose: a customer
// copies the word, and an emphasis that prints its markers costs less than an address missing one.
const ADDRESS_RE = new RegExp(
  `://|@[\\p{L}\\p{N}_${HELD}]|[^\\s.]\\.\\d?[\\p{L}${HELD}]|${HELD}(?:[/?#]|:\\d)`,
  "u",
);
// What may come before the emphasis around one ("(", "Site:", "**Site:**"), and after it.
const BEFORE_RE =
  /^(?:[^*_/@.?#=\\]*\*\*)*(?:[^*_/@.?#=\\]*[^*_/@.?#=\\\p{L}\p{N}])?(?=[*_])/u;
const OPENING_RE = /[([{"'“‘«<]/u;
const AFTER_RE = /[.,;:!?…)\]}"'”’»>]/u;

// The asterisk of "*.pdf", "*@example.com" and "*://example.com", which opens nothing beyond its own word,
// nor in it when the word ends as "*.example.com/*".
const WILDCARD_RE = new RegExp(
  `^\\*(?:\\.|://|@(?:${HELD}|\\S*\\.[\\p{L}${HELD}]))`,
  "u",
);

type Role = "text" | "opens" | "closes";

const tokenAt = (text: string, at: number) =>
  MARKERS.find((m) => text.startsWith(m.token, at))?.token;

// What each italic marker of those words may be, by position. One inside is a character of the word. One at
// the start may only open the emphasis around it and one at the end may only close it
// (`_ana@example.com_`), and neither does when it pairs with one inside (`_ana_@example.com`). Bold is
// read as in any other word.
function markerRoles(text: string): Map<number, Role> {
  const roles = new Map<number, Role>();
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0];
    if (!ADDRESS_RE.test(word)) continue;
    const isEdge = (at: number, around: RegExp) =>
      word[at] === "*" || word[at] === "_" || around.test(word[at] ?? "");
    let head = BEFORE_RE.exec(word)?.[0].length ?? 0;
    while (isEdge(head, OPENING_RE)) head += 1;
    let tail = word.length;
    while (tail > head && isEdge(tail - 1, AFTER_RE)) tail -= 1;

    const first = new Map<string, number>();
    const open = new Set<string>();
    for (let i = 0; i < word.length; ) {
      const at = match.index + i;
      const token = tokenAt(word, i);
      if (word[i] === "\\") i += 2;
      else if (!token) i += 1;
      else {
        const pair = first.get(token);
        // Both halves of a bold marker, which prints as two characters when it has no pair.
        roles.set(at, "text").set(at + token.length - 1, "text");
        if (i < head) {
          const wildcard =
            WILDCARD_RE.test(word.slice(i)) &&
            (word[tail - 1] === "/" ||
              !word.slice(tail).replaceAll("**", "").includes(token));
          if (!wildcard) roles.set(at, "opens");
          first.set(token, at);
        } else if (i >= tail) {
          if (!open.has(token)) roles.set(at, "closes");
        } else {
          const closes = canClose(text, at, token);
          if (closes && open.has(token)) open.delete(token);
          else if (closes && pair !== undefined) roles.set(pair, "text");
          else if (startsItalic(text, at, token)) open.add(token);
        }
        i += token.length;
      }
    }
  }
  return roles;
}

// Where the italic markers of a line stop closing one, by token: without a closer after it, a lone asterisk
// would turn the rest of the line italic. On the way back from the end, a marker that may open an emphasis
// around an address becomes text when the markers after it pair without it (`_ana@example.com e _isto_`),
// and so does one that may close it (`_Siga example.com/ana_ hoje_`). An asterisk does only after a "/", as
// the wildcard of a link: the one after it is often of a note (`*example.com* e frete*`).
function settleRoles(
  text: string,
  roles: Map<number, Role>,
): Map<string, number> {
  const markers: { at: number; token: string }[] = [];
  for (let at = 0; at < text.length; ) {
    const token = tokenAt(text, at);
    if (token === "*" || token === "_") markers.push({ at, token });
    at += text[at] === "\\" ? 2 : (token?.length ?? 1);
  }
  const lastCloser = new Map<string, number>();
  const next = new Map<string, { closes: boolean; edge: boolean }>();
  for (const { at, token } of markers.reverse()) {
    const role = roles.get(at);
    const after = next.get(token);
    if (
      role === "text" ||
      (role === "opens" && !after?.closes) ||
      (role === "closes" &&
        (token === "_" || text[at - 1] === "/") &&
        after?.closes &&
        !after.edge)
    ) {
      roles.set(at, "text");
      continue;
    }
    const closes = role !== "opens" && canClose(text, at, token);
    const opens = startsItalic(text, at, token);
    if (!closes && !opens) continue;
    // After a "(" it is the start of another emphasis. A straight quote may also end a quotation.
    const before = text[at - 1] ?? "";
    const beside = text[at + 1] ?? "";
    const starts =
      OPENING_RE.test(before) &&
      (!/["']/.test(before) || (isInk(beside) && !AFTER_RE.test(beside)));
    next.set(token, { closes: closes && !starts, edge: role !== undefined });
    if (closes && !lastCloser.has(token)) lastCloser.set(token, at);
  }
  return lastCloser;
}

// An italic marker beside a space on its inner side is text ("2 * 3 * 4"), and so is an underscore
// between two letters or digits: an e-mail or a file name must print as it was written. Bold may have a
// space on one inner side, since a label is often written "**Nome: **Ana", and not on both.
function canOpen(
  text: string,
  at: number,
  token: string,
  lastCloser: number,
): boolean {
  if (token === "**") {
    const closer = text.indexOf(token, at + 2);
    return closer !== -1 && (isInk(text[at + 2]) || isInk(text[closer - 1]));
  }
  return startsItalic(text, at, token) && at < lastCloser;
}

function startsItalic(text: string, at: number, token: string): boolean {
  const inner = text[at + 1] ?? "";
  if (!isInk(inner)) return false;
  return token !== "_" || !(inner === "_" || isWord(text[at - 1]));
}

function canClose(text: string, at: number, token: string): boolean {
  if (token === "**") return true;
  const inner = text[at - 1] ?? "";
  if (!isInk(inner)) return false;
  return token !== "_" || !(inner === "_" || isWord(text[at + 1]));
}

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const roles = markerRoles(text);
  const lastCloser = settleRoles(text, roles);
  let buffer = "";
  let bold = false;
  // The TOKEN that opened the current italic, not a boolean: in `_3 * 4_` the asterisk must
  // not close the underscore. While an italic is open the OTHER token is literal, since nested
  // emphasis has no representation and guessing wrong would change the text itself.
  let italicToken: string | null = null;

  const flush = () => {
    if (!buffer) return;
    spans.push({
      text: buffer,
      ...(bold ? { bold: true } : {}),
      ...(italicToken !== null ? { italic: true } : {}),
    });
    buffer = "";
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    // A backslash escapes the next character, which is the only way to write a literal marker.
    if (ch === "\\" && i + 1 < text.length) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    const marker = MARKERS.find((m) => text.startsWith(m.token, i));
    if (marker) {
      // Open only against the SAME token: an italic opened with `_` is closed by `_` and by nothing
      // else, and while it is open an asterisk is just an asterisk.
      const open: boolean =
        marker.key === "bold" ? bold : italicToken === marker.token;
      const role = open ? "closes" : "opens";
      const blocked =
        marker.key === "italic" &&
        ((roles.get(i) ?? role) !== role || (italicToken !== null && !open));
      const applies =
        !blocked &&
        (open
          ? canClose(text, i, marker.token)
          : canOpen(text, i, marker.token, lastCloser.get(marker.token) ?? -1));
      if (applies) {
        flush();
        if (marker.key === "bold") bold = !bold;
        else italicToken = open ? null : marker.token;
        i += marker.token.length;
        continue;
      }
    }
    buffer += ch;
    i += 1;
  }
  flush();
  return spans;
}

const BULLET_RE = /^\s*[-*•]\s+/;

function parseLines(text: string): MarkdownLine[] {
  return text.split("\n").map((raw) => {
    const bullet = BULLET_RE.test(raw);
    const body = bullet ? raw.replace(BULLET_RE, "") : raw;
    return {
      kind: bullet ? ("bullet" as const) : ("paragraph" as const),
      spans: parseInline(body),
    };
  });
}

// A `text` block with its values in it. Only the TEMPLATE is formatted: each token is held as one
// character while the markers are read, and its value goes in afterwards as text, so a value prints as it
// was given and cannot undo the bold around it. The exception is a line that is one token and nothing
// else: there the value is the whole text (a proposal's scope), and its own formatting applies.
export function parseTemplateMarkdown(
  template: string,
  vars: Record<string, string>,
): MarkdownLine[] {
  const values: string[] = [];
  const held = template.replace(DOCUMENT_TOKEN_RE, (_match, name: string) => {
    values.push(sanitizeDocumentValue(vars[name] ?? ""));
    return HELD;
  });
  let next = 0;
  const fill = (text: string) =>
    text.replaceAll(HELD, () => values[next++] ?? "");
  return held
    .split("\n")
    .flatMap((line) =>
      line.trim() === HELD
        ? parseLines(fill(line))
        : parseLines(line).flatMap((parsed) => fillLine(parsed, fill)),
    );
}

// A value of several lines breaks the line it is in, and each piece keeps the formatting around it.
function fillLine(
  line: MarkdownLine,
  fill: (text: string) => string,
): MarkdownLine[] {
  const lines: MarkdownLine[] = [{ kind: line.kind, spans: [] }];
  for (const span of line.spans) {
    for (const [i, text] of fill(span.text).split("\n").entries()) {
      if (i > 0) lines.push({ kind: "paragraph", spans: [] });
      if (text) lines.at(-1)?.spans.push({ ...span, text });
    }
  }
  return lines;
}
