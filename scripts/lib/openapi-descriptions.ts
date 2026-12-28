// The rule for an operation's description in the published spec: it says what the route does and what the rest of the definition does not make obvious, in one to
// three sentences. A parameter, a field, a response or an error carries its own description, so what
// belongs to it lives there. A description never cites an issue, a PR or a file of this repository,
// which mean nothing to a reader of the reference. `bun openapi:check` and `bun openapi:generate`
// fail on a description that breaks it (scripts/build-openapi.ts).

import { inlinedComponents } from "@/api/lib/openapi";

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

// An inline code span never ends a sentence: a `.` inside `{ ok: false }` or a path is not a full
// stop.
function withoutCode(text: string): string {
  return text.replace(/`[^`]*`/g, "CODE");
}

// Words are what whitespace separates, inside code spans too: `{ ok: false }` is three, as a reader
// counts it.
export function countWords(text: string): number {
  const words = text.trim().split(/\s+/);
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
// A path into one of the source directories to a source or documentation file (`docs/x.md`,
// `src/y.ts`) is a reference whether or not the checkout tracks it, since the public repository
// lacks files the private one has. Any other path there stands in for the tracked files only when
// there are none to compare with: `docs/invoice.pdf` can be an example of a caller's own file.
const SOURCE_DIRS =
  "(?:src|docs|scripts|tests|prisma|tooling|workers|generated|public)";
const REFERENCES: readonly {
  pattern: RegExp;
  what: string;
  onlyWithoutFiles?: boolean;
}[] = [
  { pattern: /(?:^|[\s(`[])#\d+\b/, what: "an issue or PR number" },
  { pattern: /\b[\w-]+\/[\w-]+#\d+\b/, what: "an issue or PR of a repository" },
  { pattern: /\bPR\s*#?\d+\b/, what: "a PR" },
  {
    pattern: /\b(?:issue|pull\s+request)\s+#?\d+\b/i,
    what: "an issue or PR by number",
  },
  {
    pattern: /\/(?:issues|pulls?)\/\d+\b/,
    what: "an issue or PR link",
  },
  {
    pattern: new RegExp(
      `(?:^|[\\s(\`])${SOURCE_DIRS}/[\\w./-]*\\.(?:mdx?|tsx?|[cm]?js|json|prisma|sql|ya?ml|sh|css|html|toml)\\b`,
    ),
    what: "a repository path",
  },
  {
    pattern: new RegExp(`(?:^|[\\s(\`])${SOURCE_DIRS}/[\\w./-]+`),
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
  // `owner/repo` of this repository, lowercased: a URL to a file of another project is not a
  // reference to one of these, even when the path matches.
  slug: string | null;
}

export function repoFiles(
  tracked: Iterable<string>,
  slug: string | null = null,
): RepoFiles {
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
  return { paths, names, dirs, slug: slug?.toLowerCase() ?? null };
}

// The candidates a description can name a file by: each word and the destination of a Markdown
// link, without a `#fragment` or a `:line` suffix, and the path inside a URL of this repository
// (`/blob/<ref>/...`, `/src/branch/<ref>/...`, `/tree/<ref>/...`). A URL of any other project is
// left alone.
function fileCandidates(description: string, slug: string | null): string[] {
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
    if (token.includes("://")) {
      const inRepo = token.match(
        /^[a-z]+:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:blob|tree|raw|src\/(?:branch|commit|tag))\/[^/]+\/(.+)$/i,
      );
      if (inRepo?.[1] && inRepo[2] && inRepo[1].toLowerCase() === slug)
        out.push(inRepo[2].replace(/[#?].*$/, ""));
      continue;
    }
    out.push(token.replace(/#.*$/, "").replace(/(?::\d+){1,2}$/, ""));
  }
  return out;
}

function citesRepoFile(description: string, files: RepoFiles): boolean {
  for (const token of fileCandidates(description, files.slug)) {
    if (files.names.has(token)) return true;
    if (/[./]/.test(token) && files.paths.has(token)) return true;
    if (token.includes("/") && files.dirs.has(token.replace(/\/$/, "")))
      return true;
  }
  return false;
}

// The files git tracks in the working directory, or null when there is no git to ask (a source
// archive, an image without it): the file check is then off, and the other checks still run.
type GitRun = (cmd: string[]) => { exitCode: number | null; stdout: Buffer };
const runGit: GitRun = (cmd) =>
  Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });

function git(args: string[], run: GitRun): string | null {
  try {
    const out = run(["git", ...args]);
    return out.exitCode === 0 ? out.stdout.toString() : null;
  } catch {
    return null;
  }
}

export function gitTrackedFiles(run: GitRun = runGit): string[] | null {
  const out = git(["ls-files"], run);
  return out === null ? null : out.split("\n").filter(Boolean);
}

// `owner/repo` of the origin remote, from an ssh or https URL, or null without one.
export function gitRepoSlug(run: GitRun = runGit): string | null {
  const url = git(["remote", "get-url", "origin"], run)?.trim();
  const match = url?.match(/[/:]([^/:]+\/[^/]+?)(?:\.git)?$/);
  return match?.[1] ?? null;
}

export const NO_DESCRIPTION =
  "no description: say what the route does in at least one sentence";

// The description of a parameter, a body, a response or a field of one is held to the word limit and the reference rule, not to the
// sentence limit: the sentence limit is what pushes detail out of a route description into these.
export function descriptionProblems(
  description: string,
  files?: RepoFiles,
  { sentenceLimit = true }: { sentenceLimit?: boolean } = {},
): string[] {
  if (description.trim() === "") return sentenceLimit ? [NO_DESCRIPTION] : [];
  const problems: string[] = [];
  const sentences = countSentences(description);
  if (sentenceLimit && sentences > MAX_SENTENCES)
    problems.push(
      `${sentences} sentences (at most ${MAX_SENTENCES}): move what belongs to a parameter, field, response or error to its own description`,
    );
  const words = countWords(description);
  if (words > MAX_WORDS) problems.push(`${words} words (at most ${MAX_WORDS})`);
  const cited = [
    ...new Set(
      REFERENCES.filter(
        ({ pattern, onlyWithoutFiles }) =>
          !(files && onlyWithoutFiles) && pattern.test(description),
      ).map(({ what }) => what),
    ),
  ];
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
  // The parameter, body, response or field the problems are about, absent for the route's own description.
  where?: string;
  problems: string[];
}

export function operationDescriptionProblems(
  spec: { paths?: unknown },
  files?: RepoFiles,
): DescriptionProblem[] {
  // a shared error or parameter is checked where each operation points at it
  const doc = inlinedComponents(spec);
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
      for (const [where, text] of partDescriptions(operation)) {
        const partProblems = descriptionProblems(text, files, {
          sentenceLimit: false,
        });
        if (partProblems.length > 0)
          out.push({
            method: method.toUpperCase(),
            path,
            where,
            problems: partProblems,
          });
      }
    }
  }
  return out;
}

// The keys whose children are named by the caller's vocabulary, so a field called `description` or
// `example` is a field.
const NAMED = new Set(["properties", "patternProperties", "headers"]);
// Payloads, not schema: a `description` in one is data of the caller's.
const PAYLOADS = new Set(["example", "examples", "default", "const", "enum"]);

// Every description of an operation below its own, each with where it is: a parameter, the request
// body or a response, and the field inside it (`request body field settings.mode`). The openapi
// plugin writes a parameter's text on its schema and a body's on its fields, so both are read at any
// depth.
function partDescriptions(operation: object): [string, string][] {
  const { parameters, requestBody, responses } = operation as {
    parameters?: unknown;
    requestBody?: unknown;
    responses?: unknown;
  };
  const out: [string, string][] = [];
  // A body declared for several media types carries the same field once in each.
  const seen = new Set<string>();
  const read = (node: unknown, part: string, field: string) => {
    if (Array.isArray(node)) {
      for (const item of node) read(item, part, field);
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (PAYLOADS.has(key)) continue;
      if (key === "description" && typeof value === "string") {
        const where = field ? `${part} field ${field}` : part;
        if (seen.has(`${where} ${value}`)) continue;
        seen.add(`${where} ${value}`);
        out.push([where, value]);
      } else if (NAMED.has(key) && value && typeof value === "object")
        for (const [name, child] of Object.entries(value))
          read(child, part, field ? `${field}.${name}` : name);
      else read(value, part, field);
    }
  };
  if (Array.isArray(parameters))
    for (const parameter of parameters)
      read(
        parameter,
        `parameter ${String((parameter as { name?: unknown } | null)?.name)}`,
        "",
      );
  read(requestBody, "request body", "");
  if (responses && typeof responses === "object")
    for (const [status, response] of Object.entries(responses))
      read(response, `response ${status}`, "");
  return out;
}
