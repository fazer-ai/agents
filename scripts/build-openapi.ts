// Generate the published OpenAPI document from the live REST route schemas and keep the committed
// `openapi.json` in sync. It boots the app in-process, fetches the document the server publishes
// (normalized in src/api/lib/openapi-document.ts, host-agnostic), then either writes
// the file (`--write`, wired as `bun openapi:generate`) or verifies the committed copy matches and fails
// on drift (default, wired into `bun check` + CI). GitHub Pages serves the committed file (see
// `.github/workflows/deploy-swagger.yml`), so this is the single source of truth for the public docs.

// NOTE: The `@elysiajs/openapi` plugin is `enabled: env !== "production"` (src/api/index.ts), and
// config reads NODE_ENV at module-eval time. Force development BEFORE anything imports config: this
// assignment must run before the dynamic `@/app` import evaluates, so `@/app`/`@/config` are imported
// dynamically below (a static import would be hoisted above this line and read the ambient NODE_ENV).
// A pure module with no import of its own, so importing it statically reads no config before the
// assignment below.
import {
  gitRepoSlug,
  gitTrackedFiles,
  MAX_WORDS,
  operationDescriptionProblems,
  repoFiles,
} from "./lib/openapi-descriptions";

process.env.NODE_ENV = "development";
process.env.LOG_LEVEL ??= "warn";
// The published spec is the default install's: a route behind a switch that is off by default
// (CLIENT_CHANNEL_ENABLED) stays out of it whatever the developer's own environment says.
process.env.CLIENT_CHANNEL_ENABLED = "false";

const OUTPUT_PATH = "openapi.json";
const DOCS_JSON_PATH = "/api/docs/json";

async function generate(): Promise<string> {
  const { default: app } = await import("@/app");
  const { OPENAPI_PUBLISH_HEADER } = await import("@/api/lib/openapi");
  return new Promise((resolve, reject) => {
    app.listen(0, async (server) => {
      try {
        const res = await fetch(
          `http://localhost:${server.port}${DOCS_JSON_PATH}`,
          { headers: { [OPENAPI_PUBLISH_HEADER]: "1" } },
        );
        if (res.status !== 200) {
          throw new Error(
            `GET ${DOCS_JSON_PATH} returned ${res.status} (expected 200). The openapi plugin is dev-only; is NODE_ENV=production?`,
          );
        }
        // already normalized by the server (src/api/lib/openapi-document.ts): the file is what it serves
        resolve(`${JSON.stringify(await res.json(), null, 2)}\n`);
      } catch (error) {
        reject(error);
      } finally {
        server.stop(true);
      }
    });
  });
}

// A description that breaks the rule of scripts/lib/openapi-descriptions.ts fails both modes, after
// the file is written, so `--write` still leaves the spec in sync with the routes.
// A file reference is checked against the files git tracks. Without git the list is empty, which
// leaves the file check off and says so, while the other checks still run.
function trackedFiles(): string[] {
  const files = gitTrackedFiles();
  if (files) return files;
  console.warn(
    "openapi: no git to list the tracked files, so descriptions are not checked for file references",
  );
  return [];
}

function reportDescriptions(generated: string): number {
  const problems = operationDescriptionProblems(
    JSON.parse(generated),
    repoFiles(trackedFiles(), gitRepoSlug()),
  );
  if (problems.length === 0) return 0;
  console.error(
    `Error: ${problems.length} description(s) break the rule (a route in one to three sentences, every description in at most ${MAX_WORDS} words, no issue, PR or file):`,
  );
  for (const { method, path, where, problems: list } of problems)
    console.error(
      `  ${method} ${path}${where ? ` (${where})` : ""}: ${list.join("; ")}`,
    );
  return 1;
}

async function main() {
  const write = process.argv.includes("--write");
  const generated = await generate();
  const descriptions = reportDescriptions(generated);

  const outFile = Bun.file(OUTPUT_PATH);
  const existing = (await outFile.exists()) ? await outFile.text() : "";

  if (generated === existing) {
    if (write) console.error(`${OUTPUT_PATH} is up to date.`);
    return descriptions;
  }

  await Bun.write(OUTPUT_PATH, generated);
  if (write) {
    console.error(`${OUTPUT_PATH} written.`);
    return descriptions;
  }

  console.error(
    `Error: ${OUTPUT_PATH} is out of date and has been regenerated. Stage it and commit (or run \`bun openapi:generate\`).`,
  );
  return 1;
}

process.exit(await main());
