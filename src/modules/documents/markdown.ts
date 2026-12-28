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

// A word with one of these is a link, an e-mail address or a file name: "://", an "@", a dot with a letter
// after it, or a field with a path after it. A looser test than any of the three on purpose: a customer
// copies the word, and an emphasis that prints its markers costs less than an address missing one.
const ADDRESS_RE = new RegExp(
  `://|[\\p{L}\\p{N}_*${HELD}]@[\\p{L}\\p{N}${HELD}]|[^\\s.]\\.[\\p{L}${HELD}]|${HELD}[/?]`,
  "u",
);
// What may come before the emphasis around one ("(", "Site:"), and after it.
const BEFORE_RE = /^(?:[^*_/@.\\]*[^*_/@.\\\p{L}\p{N}])?(?=[*_])/u;
const AFTER_RE = /[.,;:!?…)\]}"'”’»>]/u;

type Role = "text" | "opens" | "closes";

// What each italic marker of those words may be, by position. One inside is a character of the word. One at
// the start may only open the emphasis around it and one at the end may only close it
// (`_ana@example.com_`), and neither does when it pairs with one inside (`_ana_@example.com`). Bold is
// read as in any other word.
function markerRoles(text: string): Map<number, Role> {
  const roles = new Map<number, Role>();
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0];
    if (!ADDRESS_RE.test(word)) continue;
    const isMarker = (at: number) => word[at] === "*" || word[at] === "_";
    let head = BEFORE_RE.exec(word)?.[0].length ?? 0;
    while (isMarker(head)) head += 1;
    let tail = word.length;
    while (tail > head && AFTER_RE.test(word[tail - 1] ?? "")) tail -= 1;
    while (tail > head && isMarker(tail - 1)) tail -= 1;

    const first = new Map<string, number>();
    const open = new Set<string>();
    for (let i = 0; i < word.length; ) {
      const at = match.index + i;
      const token = MARKERS.find((m) => word.startsWith(m.token, i))?.token;
      if (word[i] === "\\") i += 2;
      else if (!token) i += 1;
      else {
        const pair = first.get(token);
        if (i < head) {
          roles.set(at, "opens");
          first.set(token, at);
        } else if (i >= tail)
          roles.set(at, open.has(token) ? "text" : "closes");
        else {
          roles.set(at, "text");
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

// An italic only opens when its closer exists later on the same line. Without that lookahead, a lone
// asterisk turns the rest of the line italic. The last one of the line answers it for every opener.
function lastCloserOf(
  text: string,
  token: string,
  roles: Map<number, Role>,
): number {
  for (let at = text.length - 1; at >= 0; at--) {
    if (text[at] !== token || (roles.get(at) ?? "closes") !== "closes")
      continue;
    if (canClose(text, at, token)) return at;
  }
  return -1;
}

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const roles = markerRoles(text);
  const lastCloser: Record<string, number> = {
    "*": lastCloserOf(text, "*", roles),
    _: lastCloserOf(text, "_", roles),
  };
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
          : canOpen(text, i, marker.token, lastCloser[marker.token] ?? -1));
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
