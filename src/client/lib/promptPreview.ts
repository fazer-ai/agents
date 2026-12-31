// What only the prompt preview does to its Markdown: it shows section tags as text (remarkSectionTags)
// and highlights the interpolated variables. `interpolatePromptVars(..., { wrap })` wraps each resolved
// value in a private-use sentinel pair, and the rehype plugin turns those runs into
// <span class="prompt-var"> nodes, colored like the editor's {{token}}. Ordinary prompt text cannot
// collide with private-use code points, and the sentinels never reach the runtime prompt: only the
// preview passes `wrap`.

const VAR_START = "\uE000";
const VAR_END = "\uE001";

// Wrap a resolved value so the rehype plugin can find it. Empty resolutions are left bare so an unset
// variable leaves no stray (empty) highlight in the preview.
export function wrapPreviewVar(resolved: string): string {
  return resolved ? `${VAR_START}${resolved}${VAR_END}` : resolved;
}

// Minimal hast shape we touch. Kept local so the client doesn't depend on @types/hast.
type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const SPLIT = new RegExp(`${VAR_START}([\\s\\S]*?)${VAR_END}`, "g");

// Split a text node's value into plain text nodes and <span class="prompt-var"> element nodes around
// every sentinel-wrapped run.
function splitVarText(value: string): HastNode[] {
  const out: HastNode[] = [];
  let last = 0;
  for (const m of value.matchAll(SPLIT)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ type: "text", value: value.slice(last, idx) });
    out.push({
      type: "element",
      tagName: "span",
      properties: { className: ["prompt-var"] },
      children: [{ type: "text", value: m[1] ?? "" }],
    });
    last = idx + m[0].length;
  }
  if (last < value.length) out.push({ type: "text", value: value.slice(last) });
  return out;
}

function walk(node: HastNode): void {
  if (!node.children) return;
  const next: HastNode[] = [];
  for (const child of node.children) {
    // `raw` is a tag inside a line of text, which react-markdown turns into text after this plugin.
    if (/^(text|raw)$/.test(child.type) && child.value?.includes(VAR_START)) {
      next.push(...splitVarText(child.value));
    } else {
      walk(child);
      next.push(child);
    }
  }
  node.children = next;
}

// react-markdown rehype plugin: rewrites sentinel runs (added by wrapPreviewVar) into styled spans.
export function rehypeHighlightVars() {
  return (tree: HastNode): void => {
    walk(tree);
  };
}

// Minimal micromark shapes, local for the same reason as HastNode.
type Code = number | null;
type State = (code: Code) => State | undefined;
type Effects = {
  enter: (type: string) => void;
  exit: (type: string) => void;
  consume: (code: Code) => void;
};
type Token = object;
type CompileContext = {
  enter: (node: object, token: Token) => void;
  exit: (token: Token) => void;
  sliceSerialize: (token: Token) => string;
};

const char = (code: Code) =>
  code === null || code < 0 ? "" : String.fromCharCode(code);
const isLineEnd = (code: Code) => code === null || (code < -2 && code > -6);
const isSpace = (code: Code) => code === -2 || code === -1 || code === 32;
const isNameStart = (code: Code) => /[\p{L}_]/u.test(char(code));
// No ":", so `<https://example.com>` stays the autolink it is.
const isNamePart = (code: Code) => /[\p{L}\p{M}\p{N}_.-]/u.test(char(code));

// A line made only of tags (`<regras>`, `</tom></regras>`, `<exemplo tipo="bom">`) or a comment. It is a block of
// its own, as a heading is: it ends the paragraph or the list above it, and the next line starts a new
// block.
function tokenizeTagLine(effects: Effects, ok: State, nok: State): State {
  let quote: Code = null;
  let previous: Code = null;
  const to =
    (next: State): State =>
    (code) => {
      effects.consume(code);
      previous = code;
      return next;
    };
  const start: State = (code) => {
    effects.enter("sectionTagLine");
    return to(open)(code);
  };
  const open: State = (code) => {
    if (char(code) === "!") return to(comment)(code);
    return char(code) === "/" ? to(nameStart)(code) : nameStart(code);
  };
  // `<!--` up to the end of the line, whatever it holds.
  const comment: State = (code) =>
    char(code) === "-" ? to(commentText)(code) : nok(code);
  const commentText: State = (code) =>
    isLineEnd(code) ? after(code) : to(commentText)(code);
  const nameStart: State = (code) =>
    isNameStart(code) ? to(name)(code) : nok(code);
  const name: State = (code) => {
    if (isNamePart(code)) return to(name)(code);
    return isSpace(code) ? to(attributes)(code) : close(code);
  };
  const attributes: State = (code) => {
    if (isLineEnd(code)) return nok(code);
    if (/["']/.test(char(code)) && char(previous) === "=") {
      quote = code;
      return to(quoted)(code);
    }
    return /[/>]/.test(char(code)) ? close(code) : to(attributes)(code);
  };
  const quoted: State = (code) => {
    if (isLineEnd(code)) return nok(code);
    return to(code === quote ? attributes : quoted)(code);
  };
  const close: State = (code) => {
    if (char(code) === "/") return to(selfClose)(code);
    return char(code) === ">" ? to(after)(code) : nok(code);
  };
  // An unquoted value may hold a slash (`<a href=/x/y>`).
  const selfClose: State = (code) =>
    char(code) === ">" ? to(after)(code) : attributes(code);
  const after: State = (code) => {
    if (isLineEnd(code)) {
      effects.exit("sectionTagLine");
      return ok(code);
    }
    if (isSpace(code)) return to(after)(code);
    return char(code) === "<" ? to(open)(code) : nok(code);
  };
  return start;
}

// Not a paragraph, which a list item without blank lines unwraps, running the tag into the text beside
// it. The text is out of the Markdown tree, where a URL in an attribute would become a link.
const tagLineNode = (value: string) => ({
  type: "sectionTagLine",
  data: {
    hName: "div",
    hProperties: { className: ["whitespace-pre-wrap"] },
    hChildren: [{ type: "text", value }],
  },
});

// Prompts are organised with tags on their own lines, and CommonMark reads such a line as the start of
// raw HTML up to the next blank line, so the Markdown under it was not rendered. Here no line starts an
// HTML block, and a line of tags is a block with its text as written. Done in the parser rather
// than on the text, which knows what is inside a code block and changes nothing in the prompt. Indented
// lines are not code either, as in MDX: in a prompt they are the inside of a nested tag.
export function remarkSectionTags(this: unknown): void {
  const data = (
    this as { data: () => Record<string, unknown[] | undefined> }
  ).data();
  data.micromarkExtensions = [
    ...(data.micromarkExtensions ?? []),
    {
      disable: { null: ["htmlFlow", "codeIndented"] },
      flow: { 60: { name: "sectionTagLine", tokenize: tokenizeTagLine } },
    },
  ];
  data.fromMarkdownExtensions = [
    ...(data.fromMarkdownExtensions ?? []),
    {
      enter: {
        sectionTagLine(this: CompileContext, token: Token) {
          this.enter(tagLineNode(this.sliceSerialize(token)), token);
        },
      },
      exit: {
        sectionTagLine(this: CompileContext, token: Token) {
          this.exit(token);
        },
      },
    },
  ];
}
