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

// Stands for a field's value while the template is read. No text can carry it: a template and a value
// are both stored where Postgres refuses it.
const HELD = "\u0000";

const WORD_RE = /[\p{L}\p{N}_]/u;
const isWord = (ch: string) => WORD_RE.test(ch);
const isDigit = (ch: string) => /\p{N}/u.test(ch);
const isInk = (ch: string) => /\S/.test(ch);
// What a marker can stand against with no space and still be inside an expression rather than at the
// edge of a word: a word, a field, and what ends or starts an amount ("(2+3)*4*(5)", "10%*20%*$5").
const endsTerm = (ch: string) =>
  ch === HELD || isWord(ch) || /[)\]%°]/.test(ch);
const startsTerm = (ch: string) =>
  ch === HELD || isWord(ch) || /[([\p{Sc}]/u.test(ch);

function isEscaped(text: string, at: number): boolean {
  let slashes = 0;
  while (text[at - 1 - slashes] === "\\") slashes += 1;
  return slashes % 2 === 1;
}

// The asterisks standing together at a position. An escaped one is a character of the text and belongs
// to no run. They are read in pairs, so an italic one is the odd one of its run and never half of a
// "**", and four or more are a masked number or a rule.
function starsAt(text: string, at: number): { start: number; end: number } {
  let start = at;
  while (text[start - 1] === "*" && !isEscaped(text, start - 1)) start -= 1;
  let end = at;
  while (text[end] === "*") end += 1;
  return { start, end };
}

function isMarkerAt(text: string, at: number, token: string): boolean {
  if (!text.startsWith(token, at) || isEscaped(text, at)) return false;
  if (token === "_") return text[at - 1] !== "_" && text[at + 1] !== "_";
  const { start, end } = starsAt(text, at);
  if (end - start > 3) return false;
  return token === "**"
    ? end - start > 1 && at === start
    : end - start !== 2 && at === end - 1;
}

// Where the emphasis opened at `at` ends, or -1 when the marker there is text.
//
// One rule decides for the italic: a pair with a word or a field against BOTH of its outer sides is in
// the middle of an expression, and is text ("2*3*4", "10cm*20cm*30cm", "{{a}}*{{b}}*{{c}}",
// "{{a}}_{{b}}_{{c}}", and "/_next_/" in a link). Against one side only it is emphasis ("*Nome*{{nome}}").
// Around it: a marker beside a space on its inner side is text ("2 * 3 * 4"), and an underscore takes no
// letter or digit against either side, since an e-mail or a file name can start or end with one.
function closerOf(text: string, at: number, token: string): number {
  if (!isMarkerAt(text, at, token)) return -1;
  const before = text[at - 1] ?? "";
  const first = text[at + token.length] ?? "";
  if (token === "**") {
    for (let to = at + 2; to < text.length; to += 1) {
      if (!isMarkerAt(text, to, token)) continue;
      // A space on one inner side is a loose "**Nome: **Ana"; on both it is "a ** b ** c".
      const loose = isInk(first) || isInk(text[to - 1] ?? "");
      const power = isDigit(before) && isDigit(text[to + 2] ?? "");
      return loose && !power ? to : -1;
    }
    return -1;
  }
  if (!isInk(first) || (token === "_" && isWord(before))) return -1;
  if (isDigit(before) && isDigit(first)) return -1;
  // The closer against a word, which stands only when none at the edge of a word comes first.
  let against = -1;
  for (let to = at + 1; to < text.length; to += 1) {
    if (!isMarkerAt(text, to, token)) continue;
    const last =
      text[token === "*" ? starsAt(text, to).start - 1 : to - 1] ?? "";
    const after = text[to + 1] ?? "";
    if (!isInk(last)) {
      if (!isInk(after)) continue;
      // Another marker opens here, unless it is what closes a label: "*Nome: *{{nome}}".
      const label =
        after === HELD || text.slice(at, to).trimEnd().endsWith(":");
      const closes =
        against === -1 &&
        !endsTerm(before) &&
        label &&
        closerOf(text, to, token) === -1;
      return closes ? to : against;
    }
    if (token === "_" && isWord(after)) continue;
    if (before === "/" && after === "/" && token === "_") return -1;
    if (!startsTerm(after)) return to;
    if (endsTerm(before)) return -1;
    if (against === -1 && !(isDigit(last) && isDigit(after))) against = to;
  }
  return against;
}

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let buffer = "";
  // Where the open bold and the open italic end, or -1. While an italic is open the other italic
  // marker is literal, since nested emphasis has no representation and guessing wrong would change
  // the text itself.
  let boldEnd = -1;
  let italicEnd = -1;

  const flush = () => {
    if (!buffer) return;
    spans.push({
      text: buffer,
      ...(boldEnd !== -1 ? { bold: true } : {}),
      ...(italicEnd !== -1 ? { italic: true } : {}),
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
    if (i === boldEnd) {
      flush();
      boldEnd = -1;
      i += 2;
      continue;
    }
    if (i === italicEnd) {
      flush();
      italicEnd = -1;
      i += 1;
      continue;
    }
    if (boldEnd === -1) {
      const end = closerOf(text, i, "**");
      if (end !== -1) {
        flush();
        boldEnd = end;
        i += 2;
        continue;
      }
    }
    if (italicEnd === -1 && (ch === "*" || ch === "_")) {
      const end = closerOf(text, i, ch);
      if (end !== -1) {
        flush();
        italicEnd = end;
        i += 1;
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
