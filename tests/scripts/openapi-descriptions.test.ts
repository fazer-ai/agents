import { describe, expect, test } from "bun:test";
import {
  countSentences,
  countWords,
  descriptionProblems,
  gitRepoSlug,
  gitTrackedFiles,
  MAX_SENTENCES,
  MAX_WORDS,
  NO_DESCRIPTION,
  operationDescriptionProblems,
  repoFiles,
} from "../../scripts/lib/openapi-descriptions";

// A small tracked tree for the file-reference cases.
const FILES = repoFiles(
  [
    "app/lib/rules.ts",
    "app/config.ts",
    "guide/setup.md",
    "public/index.css",
    "package.json",
    "bunfig.toml",
    "openapi.json",
    ".env.example",
    "Dockerfile",
    "NOTICE",
    "README.md",
  ],
  "o/r",
);

describe("countSentences", () => {
  test("counts the sentences of plain prose", () => {
    expect(countSentences("Lists agents.")).toBe(1);
    expect(countSentences("Lists agents. Newest first! Paged?")).toBe(3);
    expect(countSentences("")).toBe(0);
  });

  test("an abbreviation, a decimal or a dot inside code does not end a sentence", () => {
    expect(countSentences("Reads a key, e.g. the token. Then stops.")).toBe(2);
    expect(countSentences("Retries after 1.5 seconds.")).toBe(1);
    expect(
      countSentences("Answers `{ ok: false }. Then.` when it fails. Done."),
    ).toBe(2);
  });
});

describe("countWords", () => {
  test("words are pieces between spaces, code included", () => {
    expect(countWords("Same as `GET /v1/agents/{id}/call-floor` here.")).toBe(
      5,
    );
    expect(countWords("  ")).toBe(0);
  });
});

describe("descriptionProblems", () => {
  test("a short description passes", () => {
    expect(
      descriptionProblems(
        "Returns a single agent by id. `effective.limits` is read-only.",
      ),
    ).toEqual([]);
  });

  test("more than three sentences fails", () => {
    const problems = descriptionProblems("One. Two. Three. Four.");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`at most ${MAX_SENTENCES}`);
  });

  test("more than 60 words fails, and 60 passes", () => {
    // The literal 60, not MAX_WORDS: the test pins the rule, so a change to the constant fails here.
    expect(MAX_WORDS).toBe(60);
    const sixty = `${Array(60).fill("word").join(" ")}.`;
    expect(descriptionProblems(sixty)).toEqual([]);
    const problems = descriptionProblems(`word ${sixty}`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`at most ${MAX_WORDS}`);
  });

  for (const [what, text] of [
    ["an issue number", "Fixed in #697."],
    ["an issue number in parentheses", "Kept for clients (#804)."],
    ["an issue number in code", "Fixed in `#12`."],
    ["an issue of another repository", "See fazer-ai/projects#697."],
    ["a PR", "Added in PR 12."],
    ["an issue spelled out", "Fixed in issue 1966."],
    ["a pull request spelled out", "Added in Pull Request 12."],
    ["an issue link", "See https://github.com/fazer-ai/agents/issues/771."],
    [
      "a PR link in Markdown",
      "See [the change](https://github.com/o/r/pull/771).",
    ],
    ["a Forgejo PR link", "See https://git.fazer.ai/o/r/pulls/12."],
    ["a repository path", "As described in docs/saas.md."],
    ["a source path in code", "Set in `src/config.ts`."],
    ["a public asset path", "Served from public/assets/logo.svg."],
  ] as const)
    test(`a description citing ${what} fails`, () => {
      expect(descriptionProblems(text).join(" ")).toContain("cites");
    });

  for (const [what, text] of [
    ["a tracked source file by name", "The rule lives in rules.ts now."],
    ["the package manifest", "See package.json."],
    ["the bun configuration", "See bunfig.toml."],
    ["the committed spec", "See openapi.json."],
    ["the example environment", "Listed in .env.example."],
    ["a tracked asset", "See public/index.css."],
    ["a tracked directory", "Everything under public/ is served."],
    ["the Dockerfile", "Built by the Dockerfile."],
    ["a tracked file in code", "Set in `bunfig.toml`."],
    ["a Markdown link to a tracked file", "See [the manifest](package.json)."],
    [
      "an anchored link to a tracked file",
      "See [setup](guide/setup.md#generic).",
    ],
    ["a tracked file with a line", "Set at app/config.ts:23."],
    [
      "a repository URL to a tracked file",
      "See https://github.com/o/r/blob/main/guide/setup.md for the steps.",
    ],
    [
      "a Forgejo URL to a tracked file",
      "See https://git.fazer.ai/o/r/src/branch/main/app/config.ts.",
    ],
  ] as const)
    test(`a description citing ${what} fails against the tracked files`, () => {
      expect(descriptionProblems(text, FILES).join(" ")).toContain(
        "cites a repository file",
      );
    });

  for (const text of [
    "As described in docs/saas.md.",
    "Detalhes em `docs/saas.md`.",
    "Set in src/missing.ts.",
  ])
    test(`a documentation or source path fails even against the tracked files: ${text}`, () => {
      expect(descriptionProblems(text, FILES).join(" ")).toContain(
        "a repository path",
      );
    });

  test("a file name the repository does not track is not a reference", () => {
    expect(
      descriptionProblems("Upload a file such as notes.md.", FILES),
    ).toEqual([]);
    expect(descriptionProblems("Usable from Node.js clients.", FILES)).toEqual(
      [],
    );
    expect(descriptionProblems("Read the NOTICE first.", FILES)).toEqual([]);
    expect(
      descriptionProblems("Send an example such as docs/invoice.pdf.", FILES),
    ).toEqual([]);
    expect(
      descriptionProblems(
        "See https://github.com/other/project/blob/main/README.md.",
        FILES,
      ),
    ).toEqual([]);
  });

  test("an empty or blank description fails", () => {
    expect(descriptionProblems("")).toEqual([NO_DESCRIPTION]);
    expect(descriptionProblems("   ")).toEqual([NO_DESCRIPTION]);
  });

  test("a number, a hash in a URL fragment or a JSON media type is not a reference", () => {
    expect(
      descriptionProblems(
        "Returns up to 100 items as application/json, linked from /docs#limits.",
      ),
    ).toEqual([]);
  });
});

describe("operationDescriptionProblems", () => {
  test("names each operation that breaks the rule, by method and path", () => {
    const doc = {
      paths: {
        "/v1/a": {
          get: { description: "Fine." },
          post: { description: "One. Two. Three. Four." },
          parameters: [{ description: "One. Two. Three. Four." }],
        },
        "/v1/b": {
          delete: { summary: "No description" },
          patch: { description: "One. Two. Three. Four." },
          put: { description: "One. Two. Three. Four." },
        },
      },
    };
    const problems = operationDescriptionProblems(doc);
    expect(problems.map((p) => `${p.method} ${p.path}`)).toEqual([
      "POST /v1/a",
      "PUT /v1/b",
      "DELETE /v1/b",
      "PATCH /v1/b",
    ]);
    expect(problems.find((p) => p.method === "DELETE")?.problems).toEqual([
      NO_DESCRIPTION,
    ]);
  });

  test("a parameter or response description is held to the word limit and the references, not the sentences", () => {
    const long = Array.from({ length: 61 }, () => "word").join(" ");
    const doc = {
      paths: {
        "/v1/a": {
          get: {
            description: "Fine.",
            parameters: [
              { name: "since", description: "One. Two. Three. Four." },
              { name: "until", description: long },
              { name: "tz" },
            ],
            responses: {
              "200": { description: "" },
              "503": { description: "Explained in docs/metrics.md." },
            },
          },
        },
      },
    };
    const problems = operationDescriptionProblems(doc, FILES);
    expect(problems.map((p) => [p.where, p.problems])).toEqual([
      ["parameter until", ["61 words (at most 60)"]],
      [
        "response 503",
        [
          "cites a repository path, which means nothing to a reader of the reference",
        ],
      ],
    ]);
  });

  test("a field at any depth of a parameter, a body or a response is held to the same rule, by its path", () => {
    const long = Array.from({ length: 61 }, () => "word").join(" ");
    const words = ["61 words (at most 60)"];
    const issue = [
      "cites an issue or PR number, which means nothing to a reader of the reference",
    ];
    const doc = {
      paths: {
        "/v1/a": {
          post: {
            description: "Fine.",
            // The openapi plugin writes a parameter's text on its schema.
            parameters: [
              {
                name: "cursor",
                schema: { type: "string", description: "Changed in #530." },
              },
            ],
            requestBody: {
              description: long,
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      description: { description: long },
                      settings: {
                        anyOf: [
                          { properties: { mode: { description: long } } },
                          { type: "null" },
                        ],
                      },
                      rows: {
                        items: {
                          properties: { key: { description: "See #1." } },
                        },
                      },
                      short: { description: "One. Two. Three. Four." },
                    },
                    example: { description: "See #1.", text: long },
                  },
                  examples: { one: { value: { description: "See #1." } } },
                },
                // The same field in a second media type is one problem.
                "multipart/form-data": {
                  schema: {
                    properties: { description: { description: long } },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "Fine.",
                content: {
                  "application/json": {
                    schema: { properties: { outcome: { description: long } } },
                  },
                },
                headers: { "Retry-After": { description: "See #1." } },
              },
            },
          },
        },
      },
    };
    expect(
      operationDescriptionProblems(doc).map((p) => [p.where, p.problems]),
    ).toEqual([
      ["parameter cursor", issue],
      ["request body", words],
      ["request body field description", words],
      ["request body field settings.mode", words],
      ["request body field rows.key", issue],
      ["response 200 field outcome", words],
      ["response 200 field Retry-After", issue],
    ]);
  });

  test("the committed openapi.json follows the rule", async () => {
    const doc = await Bun.file("openapi.json").json();
    expect(
      operationDescriptionProblems(
        doc,
        repoFiles(gitTrackedFiles() ?? [], gitRepoSlug()),
      ),
    ).toEqual([]);
  });
});

describe("gitTrackedFiles", () => {
  test("lists the tracked files git prints", () => {
    const listing = () => ({
      exitCode: 0,
      stdout: Buffer.from("package.json\napp/main.ts\n"),
    });
    expect(gitTrackedFiles(listing)).toEqual(["package.json", "app/main.ts"]);
  });

  test("answers null, without throwing, where git cannot run or fails", () => {
    const missing = () => {
      throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    };
    expect(gitTrackedFiles(missing)).toBeNull();
    const notACheckout = () => ({ exitCode: 128, stdout: Buffer.from("") });
    expect(gitTrackedFiles(notACheckout)).toBeNull();
  });
});

describe("gitRepoSlug", () => {
  test("reads owner/repo from an ssh or an https origin", () => {
    const origin = (url: string) => () => ({
      exitCode: 0,
      stdout: Buffer.from(`${url}\n`),
    });
    expect(gitRepoSlug(origin("git@github.com:o/r.git"))).toBe("o/r");
    expect(gitRepoSlug(origin("ssh://git@host:2222/o/r.git"))).toBe("o/r");
    expect(gitRepoSlug(origin("https://github.com/o/r"))).toBe("o/r");
  });

  test("answers null without an origin", () => {
    const none = () => ({ exitCode: 2, stdout: Buffer.from("") });
    expect(gitRepoSlug(none)).toBeNull();
  });
});
