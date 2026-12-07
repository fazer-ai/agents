// The rule for an operation's description in the published spec (fazer-ai/fullstack-master#771): it
// says what the route does and what the rest of the definition does not make obvious, in one to
// three sentences. A parameter, a field, a response or an error carries its own description, so what
// belongs to it lives there. A description never cites an issue, a PR or a file of this repository,
// which mean nothing to a reader of the reference. `bun openapi:check` and `bun openapi:generate`
// fail on a description that breaks it (scripts/build-openapi.ts).

export const MAX_SENTENCES = 3;
export const MAX_WORDS = 60;

const METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;

// An inline code span counts as one word and never ends a sentence: `GET /v1/agents/{id}` or
// `{ ok: false }` is one thing the reader looks up, whatever is inside it.
function withoutCode(text: string): string {
  return text.replace(/`[^`]*`/g, "CODE");
}

export function countWords(text: string): number {
  const words = withoutCode(text).trim().split(/\s+/);
  return words[0] === "" ? 0 : words.length;
}

// A sentence ends at `.`, `!` or `?` followed by a space and the next sentence's first character.
// The usual abbreviations and a decimal number do not end one.
export function countSentences(text: string): number {
  const plain = withoutCode(text)
    .replace(/\b(?:e\.g|i\.e|etc|vs|cf)\./gi, "ABBR")
    .trim();
  if (plain === "") return 0;
  return plain.split(/(?<=[.!?])\s+(?=\S)/).length;
}

// A reference to the project's own history or files: an issue or PR number, a repository path or a
// source file name.
const REFERENCES: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /(?:^|[\s(`[])#\d+\b/, what: "an issue or PR number" },
  { pattern: /\b[\w-]+\/[\w-]+#\d+\b/, what: "an issue or PR of a repository" },
  { pattern: /\bPR\s*#?\d+\b/, what: "a PR" },
  {
    pattern: /\/(?:issues|pulls?)\/\d+\b/,
    what: "an issue or PR link",
  },
  {
    pattern:
      /(?:^|[\s(`])(?:src|docs|scripts|tests|prisma|tooling|workers|generated)\/[\w./-]+/,
    what: "a repository path",
  },
  // TypeScript sources and the repository's own documents and configuration. A `.js` name is left
  // out: in prose it is a technology (Node.js), and this repository has no JavaScript sources.
  {
    pattern:
      /\b[\w-]+\.(?:ts|tsx|mts|md|mdx|sql|prisma|ya?ml)\b|\b(?:package|tsconfig|biome|openapi)\.jsonc?\b|\bbun(?:fig\.toml|\.lock)\b|\bDockerfile\b|\.env\.example\b/,
    what: "a source file",
  },
];

export const NO_DESCRIPTION =
  "no description: say what the route does in at least one sentence";

export function descriptionProblems(description: string): string[] {
  if (description.trim() === "") return [NO_DESCRIPTION];
  const problems: string[] = [];
  const sentences = countSentences(description);
  if (sentences > MAX_SENTENCES)
    problems.push(
      `${sentences} sentences (at most ${MAX_SENTENCES}): move what belongs to a parameter, field, response or error to its own description`,
    );
  const words = countWords(description);
  if (words > MAX_WORDS) problems.push(`${words} words (at most ${MAX_WORDS})`);
  for (const { pattern, what } of REFERENCES)
    if (pattern.test(description))
      problems.push(
        `cites ${what}, which means nothing to a reader of the reference`,
      );
  return problems;
}

export interface DescriptionProblem {
  method: string;
  path: string;
  problems: string[];
}

export function operationDescriptionProblems(doc: {
  paths?: unknown;
}): DescriptionProblem[] {
  const out: DescriptionProblem[] = [];
  if (!doc.paths || typeof doc.paths !== "object") return out;
  for (const [path, item] of Object.entries(
    doc.paths as Record<string, unknown>,
  )) {
    if (!item || typeof item !== "object") continue;
    for (const method of METHODS) {
      const operation = (item as Record<string, unknown>)[method];
      if (!operation || typeof operation !== "object") continue;
      const description = (operation as { description?: unknown }).description;
      const problems =
        typeof description === "string"
          ? descriptionProblems(description)
          : [NO_DESCRIPTION];
      if (problems.length > 0)
        out.push({ method: method.toUpperCase(), path, problems });
    }
  }
  return out;
}
