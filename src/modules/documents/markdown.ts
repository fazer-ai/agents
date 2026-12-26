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

const DIGIT_RE = /\p{N}/u;
const isTimes = (text: string, at: number) =>
  DIGIT_RE.test(text[at - 1] ?? "") && DIGIT_RE.test(text[at + 1] ?? "");

// A marker beside a space on its inner side is text ("2 * 3 * 4"), and so is an underscore between two
// letters or digits: an e-mail, a link or a file name must print as it was written. So are an asterisk
// between two digits ("2*3*4"), and a pair of underscores that fills a step of a path
// ("/_next_/"), while "e/_ou_" is still emphasis.
function canOpen(text: string, at: number, token: string): boolean {
  const inner = text[at + token.length] ?? "";
  if (!/\S/.test(inner)) return false;
  if (token === "*") return !isTimes(text, at);
  if (token !== "_") return true;
  if (inner === "_" || isWord(text[at - 1])) return false;
  return (
    text[at - 1] !== "/" || text[closerAt(text, at + 1, token) + 1] !== "/"
  );
}

function canClose(text: string, at: number, token: string): boolean {
  const inner = text[at - 1] ?? "";
  if (!/\S/.test(inner)) return false;
  if (token === "*") return !isTimes(text, at);
  return token !== "_" || !(inner === "_" || isWord(text[at + token.length]));
}

// A marker only opens when its closer exists later on the same line. Without that lookahead, a lone
// asterisk turns the rest of the line italic.
function closerAt(text: string, from: number, token: string): number {
  for (
    let at = text.indexOf(token, from);
    at !== -1;
    at = text.indexOf(token, at + 1)
  ) {
    if (canClose(text, at, token)) return at;
  }
  return -1;
}

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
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
      const blocked = marker.key === "italic" && italicToken !== null && !open;
      const applies = open
        ? canClose(text, i, marker.token)
        : canOpen(text, i, marker.token) &&
          closerAt(text, i + marker.token.length, marker.token) !== -1;
      if (!blocked && applies) {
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
