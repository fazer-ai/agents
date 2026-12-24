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

const WORD_RE = /[\p{L}\p{N}]/u;

// A marker beside a space on its inner side is text ("2 * 3 * 4"), and so is an underscore between two
// letters or digits: an e-mail, a link or a file name must print as it was written.
function canOpen(text: string, at: number, token: string): boolean {
  if (!/\S/.test(text[at + token.length] ?? "")) return false;
  return token !== "_" || !WORD_RE.test(text[at - 1] ?? "");
}

function canClose(text: string, at: number, token: string): boolean {
  if (!/\S/.test(text[at - 1] ?? "")) return false;
  return token !== "_" || !WORD_RE.test(text[at + token.length] ?? "");
}

// A marker only opens when its closer exists later on the same line. Without that lookahead, a lone
// asterisk turns the rest of the line italic.
function hasCloser(text: string, from: number, token: string): boolean {
  for (
    let at = text.indexOf(token, from);
    at !== -1;
    at = text.indexOf(token, at + 1)
  ) {
    if (canClose(text, at, token)) return true;
  }
  return false;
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
          hasCloser(text, i + marker.token.length, marker.token);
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

export function parseSimpleMarkdown(text: string): MarkdownLine[] {
  return text.split("\n").map((raw) => {
    const bullet = BULLET_RE.test(raw);
    const body = bullet ? raw.replace(BULLET_RE, "") : raw;
    return {
      kind: bullet ? ("bullet" as const) : ("paragraph" as const),
      spans: parseInline(body),
    };
  });
}
