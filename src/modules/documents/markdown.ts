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

// What may stand between a word's own letters and the space around it: "(*a*),", "⚠️*a*". A slash is not
// here, so a step of a path is never the edge of a word.
const BEFORE_WORD_RE = /[\p{Ps}\p{Pi}\p{Pd}\p{So}"'¡¿*_\\]|\u{fe0f}|\u{200d}/u;
const AFTER_WORD_RE =
  /[\p{Pe}\p{Pf}\p{Pd}\p{So}"'.,;:!?…*_\\]|\u{fe0f}|\u{200d}/u;
const INSIDE_RE = /[\p{L}\p{N}\p{Pe}]|(?!\u{fe0f})\p{M}/u;
const CLOSING_RE = /[\p{Pe}\p{Pf}.,;:!?…]/u;
const OPENING_RE = /[\p{Ps}\p{Pi}¡¿]/u;
const isInk = (ch = "") => /\S/.test(ch);

// The positions of a line where a word starts, and where one ends. `stops` keeps where the last search for
// each kind of closer stopped, so a line full of markers is read once instead of once per marker.
interface Edges {
  starts: boolean[];
  ends: boolean[];
  stops: Map<string, number>;
}

function edgesOf(text: string): Edges {
  const starts: boolean[] = [];
  const ends: boolean[] = [];
  let open = true;
  let at = 0;
  for (const ch of text) {
    starts[at] = open;
    open = !isInk(ch) || (open && BEFORE_WORD_RE.test(ch));
    at += ch.length;
  }
  open = true;
  ends[text.length] = true;
  for (const ch of [...text].reverse()) {
    at -= ch.length;
    open = !isInk(ch) || (open && AFTER_WORD_RE.test(ch));
    ends[at] = open;
  }
  return { starts, ends, stops: new Map() };
}

function isEscaped(text: string, at: number): boolean {
  let slashes = 0;
  while (text[at - 1 - slashes] === "\\") slashes += 1;
  return slashes % 2 === 1;
}

// The run of equal characters a marker belongs to, or null when the one at `at` is text. "***" is a bold
// and an italic; four asterisks or two underscores are a masked number, a rule or a line to sign.
function markerAt(
  text: string,
  at: number,
  token: string,
): { start: number; end: number } | null {
  const ch = token[0];
  if (text[at] !== ch || isEscaped(text, at)) return null;
  let start = at;
  while (
    at - start < 3 &&
    text[start - 1] === ch &&
    !isEscaped(text, start - 1)
  )
    start -= 1;
  let end = at;
  while (end - at < 4 && text[end] === ch) end += 1;
  const length = end - start;
  if (length > (ch === "*" ? 3 : 1)) return null;
  const mine =
    token === "**"
      ? length > 1 && at === start
      : length !== 2 && at === end - 1;
  return mine ? { start, end } : null;
}

// Where the emphasis opened at `at` ends, or -1 when the marker there is text.
//
// Italic opens at the start of a word and closes at the end of one, and a field may stand against ONE of
// its outer sides. Everything else is inside a word, so a calculation, a link, an e-mail and a footnote
// mark print as written. Bold is looser, since a label is often glued to what follows ("**Nome: **Ana"):
// it opens anywhere but after a letter, a digit or a closing bracket, and closes at the next "**".
function closerOf(
  text: string,
  edges: Edges,
  at: number,
  token: string,
): number {
  const opener = markerAt(text, at, token);
  if (!opener) return -1;
  const bold = token === "**";
  const before = text[opener.start - 1] ?? "";
  const first = text[opener.end] ?? "";
  const afterField = before === HELD;
  if (CLOSING_RE.test(first)) return -1;
  if (bold) {
    if (INSIDE_RE.test(before)) return -1;
    // Of "***", the italic has to close too: "***123.456-**" is a masked number.
    if (
      opener.end - opener.start === 3 &&
      closerOf(text, edges, opener.end - 1, "*") === -1
    )
      return -1;
  } else if (!isInk(first) || !(afterField || edges.starts[opener.start])) {
    return -1;
  }

  // The first marker that decides the search: a closer, or an opener that proves this one had none.
  const key = `${token}${afterField}`;
  let to = edges.stops.get(key) ?? 0;
  if (to <= opener.end) {
    for (to = opener.end + 1; to < text.length; to += 1) {
      const closer = markerAt(text, to, token);
      if (!closer) continue;
      const last = text[closer.start - 1] ?? "";
      const after = text[closer.end] ?? "";
      if (OPENING_RE.test(last)) continue;
      if (bold || (!isInk(last) && isInk(after))) break;
      if (!isInk(last)) continue;
      if (after === HELD ? !afterField : edges.ends[closer.end]) break;
    }
    edges.stops.set(key, to);
  }
  if (to >= text.length) return -1;
  const hasInk = isInk(text[(markerAt(text, to, token)?.start ?? to) - 1]);
  return hasInk || (bold && isInk(first)) ? to : -1;
}

export function parseInline(text: string): InlineSpan[] {
  const edges = edgesOf(text);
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
      const end = closerOf(text, edges, i, "**");
      if (end !== -1) {
        flush();
        boldEnd = end;
        i += 2;
        continue;
      }
    }
    if (italicEnd === -1 && (ch === "*" || ch === "_")) {
      const end = closerOf(text, edges, i, ch);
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
