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

// What a customer copies or opens: a link, an e-mail address, a file name. Their underscores and asterisks
// belong to them, except the ones that wrap the whole of it. A run is matched from its first character
// only, so a long word costs one pass. The extensions are listed because "fim.Depois" is not a file.
const wrappedOr = (chars: string) =>
  `(?<![${chars}])(?:\\*[${chars}]+\\*|[${chars}]+)`;
const NAME = `\\p{L}\\p{N}_.${HELD}\\-`;
const LITERAL_RES = [
  /(?:https?:\/\/|www\.|(?<![\p{L}\p{N}.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?[/?])\S*/giu,
  new RegExp(`${wrappedOr(`${NAME}%+`)}@[a-z0-9-]+(?:\\.[a-z0-9-]+)+`, "giu"),
  new RegExp(
    `${wrappedOr(NAME)}\\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|txt|csv|md|json|xml|html?|zip|rar|7z|png|jpe?g|gif|webp|svg|heic|mp[34]|ogg|wav|mov)(?![\\p{L}\\p{N}])`,
    "giu",
  ),
];
const AFTER_LINK_RE = /[.,;:!?…)\]}"'”’»>]/u;

// A link takes everything up to a space, and so the punctuation and the bold marker after it.
function lastOf(text: string, from: number, end: number): number {
  let last = end - 1;
  for (;;) {
    if (AFTER_LINK_RE.test(text[last] ?? "")) last -= 1;
    else if (last > from && text.startsWith("**", last - 1)) last -= 2;
    else return last;
  }
}

// Where the italic markers of those are. The first and the last character of one may be the emphasis
// around it (`_ana@example.com_`), so each counts only when its pair is inside too (`_ana_@example.com`).
function literalMarkers(text: string): Set<number> {
  const literal = new Set<number>();
  for (const re of LITERAL_RES) {
    for (const match of text.matchAll(re)) {
      const from = match.index;
      const last = lastOf(text, from, from + match[0].length);
      for (let at = from; at <= last; at++) {
        const ch = text[at] as string;
        if (ch !== "_" && ch !== "*") continue;
        const inside = (holds: (at: number) => boolean) => {
          for (let i = from; i <= last; i++)
            if (i !== at && text[i] === ch && holds(i)) return true;
          return false;
        };
        const own =
          at === from
            ? inside((i) => canClose(text, i, ch))
            : at === last || AFTER_LINK_RE.test(text[at + 1] ?? "")
              ? inside((i) => startsItalic(text, i, ch))
              : true;
        if (own) literal.add(at);
      }
    }
  }
  return literal;
}

// An italic marker beside a space on its inner side is text ("2 * 3 * 4"), and so is an underscore
// between two letters or digits: an e-mail or a file name must print as it was written. Bold may have a
// space on one inner side, since a label is often written "**Nome: **Ana", and not on both.
function canOpen(
  text: string,
  at: number,
  token: string,
  literal: Set<number>,
): boolean {
  if (token === "**") {
    const closer = text.indexOf(token, at + 2);
    return closer !== -1 && (isInk(text[at + 2]) || isInk(text[closer - 1]));
  }
  return (
    startsItalic(text, at, token) && hasCloser(text, at + 1, token, literal)
  );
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

// An italic only opens when its closer exists later on the same line. Without that lookahead, a lone
// asterisk turns the rest of the line italic.
function hasCloser(
  text: string,
  from: number,
  token: string,
  literal: Set<number>,
): boolean {
  for (
    let at = text.indexOf(token, from);
    at !== -1;
    at = text.indexOf(token, at + 1)
  ) {
    if (!literal.has(at) && canClose(text, at, token)) return true;
  }
  return false;
}

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const literal = literalMarkers(text);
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
      const blocked =
        marker.key === "italic" &&
        (literal.has(i) || (italicToken !== null && !open));
      const applies =
        !blocked &&
        (open
          ? canClose(text, i, marker.token)
          : canOpen(text, i, marker.token, literal));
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
