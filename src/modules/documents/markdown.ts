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
// The same for a value that is an address of a site, since a path may come after it. Half of a surrogate
// pair, which Postgres refuses too.
const HELD_SITE = "\ud800";
const SITE_VALUE_RE =
  /^(?:https?:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?![a-z0-9]))\S*$/i;

// A held value counts as a word, so `{{a}}_{{b}}` keeps its underscore whatever the values are. An
// underscore beside another counts as one too: a line to sign is text.
const WORD_RE = /[\p{L}\p{N}_]/u;
const isWord = (ch = "") => ch === HELD || ch === HELD_SITE || WORD_RE.test(ch);

const HELD_RE = new RegExp(`[${HELD}${HELD_SITE}]`, "gu");

const isInk = (ch = "") => /\S/.test(ch);

// What a customer copies or opens: a link, an e-mail address, a file name. Their markers belong to them,
// except the ones of an emphasis around the whole. A run is matched from its first character only, so a
// long word costs one pass. The extensions are listed because "fim.Depois" is not a file.
const H = `${HELD}${HELD_SITE}`;
const PATH = `(?::[\\d${H}]+)?(?:/|\\?(?=[\\p{L}\\p{N}_${H}]{1,64}=))`;
const LINK_RE = new RegExp(
  `https?://|(?<![\\p{L}\\p{N}.${H}\\-])(?:[a-z0-9${H}\\-]+\\.)+(?:[a-z]{2,}|[${H}])${PATH}|${HELD_SITE}${PATH}`,
  "giu",
);
const wrappedOr = (chars: string) =>
  `(?<![${chars}])(?:\\*[${chars}]+\\*|[${chars}]+)`;
const NAME = `\\p{L}\\p{N}_.${H}\\-`;
const NAME_RES = [
  new RegExp(
    `${wrappedOr(`${NAME}%+`)}@(?:[a-z0-9${H}\\-]+(?:\\.[a-z0-9${H}\\-]+)+|[${H}])`,
    "giu",
  ),
  new RegExp(
    `${wrappedOr(NAME)}\\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|txt|csv|md|json|xml|html?|zip|rar|7z|png|jpe?g|gif|webp|svg|heic|mp[34]|ogg|wav|mov)(?![\\p{L}\\p{N}])`,
    "giu",
  ),
];

// What follows the closer of an emphasis around a link. A link takes everything up to a space, so
// `https://example.com/*.js` goes on after its asterisk and `*https://example.com*, ` does not.
const AFTER_CLOSER_RE =
  /^(?:$|[\s,;!…()[\]{}"'“”‘’«»<>—–|*_]|[.:?](?![\p{L}\p{N}/_*=&%]))/u;

const markerAt = (text: string, at: number) =>
  MARKERS.find((m) => text.startsWith(m.token, at))?.token;

// Which markers of the text are characters of one of those, by position.
function literalMarkers(text: string): Map<number, string> {
  const literal = new Map<number, string>();
  for (const re of NAME_RES) {
    for (const match of text.matchAll(re)) {
      const from = match.index;
      const to = from + match[0].length;
      for (let at = from; at < to; at++) {
        const ch = text[at] as string;
        if (ch !== "_" && ch !== "*") continue;
        // The first one may be the emphasis around it (`_ana@example.com_`), so it counts only when
        // its pair is inside too (`_ana_@example.com`).
        let own = at > from;
        for (let i = from + 1; i < to && !own; i++)
          own = text[i] === ch && canClose(text, i, ch);
        if (own) literal.set(at, ch);
      }
    }
  }

  // The emphasis open at this point of the line, and the pairs open inside the link being read.
  const around = new Set<string>();
  const inside = new Set<string>();
  const toggle = (open: Set<string>, at: number, token: string) => {
    if (open.has(token) && canClose(text, at, token)) open.delete(token);
    else if (starts(text, at, token)) open.add(token);
  };
  LINK_RE.lastIndex = 0;
  let link = LINK_RE.exec(text);
  let inLink = false;
  let i = 0;
  while (i < text.length) {
    if (!inLink && link && i >= link.index) {
      inLink = true;
      inside.clear();
    }
    if (inLink && !isInk(text[i])) inLink = false;
    const token = markerAt(text, i);
    if (text[i] === "\\") i += 2;
    else if (!token) i += 1;
    else {
      const closes =
        around.has(token) &&
        !inside.has(token) &&
        canClose(text, i, token) &&
        AFTER_CLOSER_RE.test(
          text.slice(i + token.length, i + token.length + 2),
        );
      if (inLink && closes) inLink = false;
      if (inLink) {
        toggle(inside, i, token);
        literal.set(i, token);
      } else if (literal.get(i) !== token) toggle(around, i, token);
      i += token.length;
    }
    if (!inLink && link && i > link.index) {
      LINK_RE.lastIndex = i;
      link = LINK_RE.exec(text);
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
  literal: Map<number, string>,
): boolean {
  if (token !== "**" && !starts(text, at, token)) return false;
  const closer = closerOf(text, at + token.length, token, literal);
  if (closer === -1) return false;
  return token !== "**" || isInk(text[at + 2]) || isInk(text[closer - 1]);
}

function starts(text: string, at: number, token: string): boolean {
  const inner = text[at + token.length] ?? "";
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
function closerOf(
  text: string,
  from: number,
  token: string,
  literal: Map<number, string>,
): number {
  for (
    let at = text.indexOf(token, from);
    at !== -1;
    at = text.indexOf(token, at + token.length)
  ) {
    if (literal.get(at) !== token && canClose(text, at, token)) return at;
  }
  return -1;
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
        literal.get(i) === marker.token ||
        (marker.key === "italic" && italicToken !== null && !open);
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
      if (literal.get(i) === marker.token) {
        buffer += marker.token;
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
    const value = sanitizeDocumentValue(vars[name] ?? "");
    values.push(value);
    return SITE_VALUE_RE.test(value.trim()) ? HELD_SITE : HELD;
  });
  let next = 0;
  const fill = (text: string) =>
    text.replace(HELD_RE, () => values[next++] ?? "");
  return held
    .split("\n")
    .flatMap((line) =>
      line.trim() === HELD || line.trim() === HELD_SITE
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
