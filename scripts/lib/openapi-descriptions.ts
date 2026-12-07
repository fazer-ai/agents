// The rule for an operation's description in the published spec: it says what the route does and what the rest of the definition does not make obvious, in one to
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

// A reference to the project's own history: an issue or PR number or link, or a path into one of
// the repository's source directories.
// The path pattern stands in for the tracked files only when there are none to compare with.
const REFERENCES: readonly {
  pattern: RegExp;
  what: string;
  onlyWithoutFiles?: boolean;
}[] = [
  { pattern: /(?:^|[\s(`[])#\d+\b/, what: "an issue or PR number" },
  { pattern: /\b[\w-]+\/[\w-]+#\d+\b/, what: "an issue or PR of a repository" },
  { pattern: /\bPR\s*#?\d+\b/, what: "a PR" },
  {
    pattern: /\/(?:issues|pulls?)\/\d+\b/,
    what: "an issue or PR link",
  },
  {
    pattern:
      /(?:^|[\s(`])(?:src|docs|scripts|tests|prisma|tooling|workers|generated|public)\/[\w./-]+/,
    what: "a repository path",
    onlyWithoutFiles: true,
  },
];

// A file of this repository is recognized against the tracked files, not by its extension: a
// caller's own `notes.md` is not a reference, and `public/index.css` or `bunfig.toml` is one. A
// token counts when it is a tracked path, the directory of one, or the name of a tracked file that
// has an extension (so a word like NOTICE is never read as the file).
export interface RepoFiles {
  paths: ReadonlySet<string>;
  names: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

export function repoFiles(tracked: Iterable<string>): RepoFiles {
  const paths = new Set<string>();
  const names = new Set<string>();
  const dirs = new Set<string>();
  for (const path of tracked) {
    paths.add(path);
    const parts = path.split("/");
    const name = parts.at(-1) ?? "";
    if (name.includes(".") || name === "Dockerfile") names.add(name);
    for (let i = 1; i < parts.length; i++)
      dirs.add(parts.slice(0, i).join("/"));
  }
  return { paths, names, dirs };
}

// The candidates a description can name a file by: each word, the destination of a Markdown link,
// and the path inside a repository URL (`/blob/<ref>/...`, `/src/branch/<ref>/...`, `/tree/<ref>/...`).
function fileCandidates(description: string): string[] {
  const out: string[] = [];
  const words = description.split(/\s+/);
  for (const link of description.matchAll(/\]\(([^)\s]+)\)/g))
    if (link[1]) words.push(link[1]);
  for (const raw of words) {
    const token = raw
      .replace(/^[(`["'<]+/, "")
      .replace(/[)`\]"'>,;:!?.]+$/, "")
      .replace(/^\.\//, "");
    if (token === "") continue;
    out.push(token);
    const inRepo = token.match(
      /\/(?:blob|tree|raw|src\/(?:branch|commit|tag))\/[^/]+\/(.+)$/,
    );
    if (inRepo?.[1]) out.push(inRepo[1].replace(/[#?].*$/, ""));
  }
  return out;
}

function citesRepoFile(description: string, files: RepoFiles): boolean {
  for (const token of fileCandidates(description)) {
    if (files.names.has(token)) return true;
    if (/[./]/.test(token) && files.paths.has(token)) return true;
    if (token.includes("/") && files.dirs.has(token.replace(/\/$/, "")))
      return true;
  }
  return false;
}

// The files git tracks in the working directory, or null when there is no git to ask (a source
// archive, an image without it): the file check is then off, and the other checks still run.
export function gitTrackedFiles(
  run: (cmd: string[]) => { exitCode: number; stdout: Buffer } = (cmd) =>
    Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" }),
): string[] | null {
  try {
    const ls = run(["git", "ls-files"]);
    if (ls.exitCode !== 0) return null;
    return ls.stdout.toString().split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

export const NO_DESCRIPTION =
  "no description: say what the route does in at least one sentence";

export function descriptionProblems(
  description: string,
  files?: RepoFiles,
): string[] {
  if (description.trim() === "") return [NO_DESCRIPTION];
  const problems: string[] = [];
  const sentences = countSentences(description);
  if (sentences > MAX_SENTENCES)
    problems.push(
      `${sentences} sentences (at most ${MAX_SENTENCES}): move what belongs to a parameter, field, response or error to its own description`,
    );
  const words = countWords(description);
  if (words > MAX_WORDS) problems.push(`${words} words (at most ${MAX_WORDS})`);
  const cited = REFERENCES.filter(
    ({ pattern, onlyWithoutFiles }) =>
      !(files && onlyWithoutFiles) && pattern.test(description),
  ).map(({ what }) => what);
  if (files && citesRepoFile(description, files))
    cited.push("a repository file");
  for (const what of cited)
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

export function operationDescriptionProblems(
  doc: { paths?: unknown },
  files?: RepoFiles,
): DescriptionProblem[] {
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
          ? descriptionProblems(description, files)
          : [NO_DESCRIPTION];
      if (problems.length > 0)
        out.push({ method: method.toUpperCase(), path, problems });
    }
  }
  return out;
}
