import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

// A tree of its own per test: the selector greps `tests/` under its working directory, so each case
// lays out exactly the helpers and test files it is about.
let repo = "";

function write(path: string, body: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), body);
}

function select(staged: string[], extra: Record<string, string> = {}) {
  const out = Bun.spawnSync(["sh", "scripts/test-staged.sh"], {
    cwd: repo,
    env: {
      ...process.env,
      TEST_STAGED_FULL: "",
      ...extra,
      TEST_STAGED_LIST: "1",
      TEST_STAGED_FILES: staged.join("\n"),
    },
  });
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  return out.stdout.toString();
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "test-staged-"));
  mkdirSync(join(repo, "scripts"));
  cpSync(
    join(ROOT, "scripts/test-staged.sh"),
    join(repo, "scripts/test-staged.sh"),
  );
  write("app/a/service.ts", "export const a = 1;\n");
  write("app/b/other.ts", "export const b = 1;\n");
  write(
    "tests/db-gate.ts",
    [
      'import { readdirSync, readFileSync } from "node:fs";',
      "export const hash = (dir: string) =>",
      "  readdirSync(dir).map((e) => readFileSync(dir + e));",
      "",
    ].join("\n"),
  );
  write(
    "tests/utils/source-text.ts",
    'export const scan = () => new Glob("**/*.ts").scan("app");\n',
  );
  write(
    "tests/modules/db-backed.test.ts",
    'import { dbUp } from "@/tests/db-gate";\n',
  );
  write(
    "tests/modules/sweep.test.ts",
    'import { scan } from "../utils/source-text";\n',
  );
  write(
    "tests/modules/a-service.test.ts",
    'import { a } from "../../app/a/service";\n',
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("test-staged", () => {
  test("a source change does not select every test that opens a database", () => {
    const picked = select(["app/b/other.ts"]);

    expect(picked).not.toContain("tests/modules/db-backed.test.ts");
    expect(picked).toContain("tests/modules/sweep.test.ts");
  });

  test("a source change selects its importers and the tree sweeps", () => {
    const picked = select(["app/a/service.ts"]);

    expect(picked).toContain("tests/modules/a-service.test.ts");
    expect(picked).toContain("tests/modules/sweep.test.ts");
    expect(picked).not.toContain("tests/modules/db-backed.test.ts");
  });

  // The whole suite is the CI gate: on a developer machine it competes with every other session.
  // A hook that ran it again (or the ~500 importers of the database gate) would time UI tests out;
  // dropping the staged test or the sweeps with it would let the commit skip the test it touched.
  test("a change to the database gate leaves the whole suite and its importers to CI", () => {
    const out = select(["tests/db-gate.ts"]);

    expect(out).toContain(
      "tests/db-gate.ts changes every test file: the whole suite is left to CI",
    );
    expect(out).not.toContain("tests/modules/db-backed.test.ts");
    expect(out).not.toContain("bun test --parallel");
    expect(out).toContain("tests/modules/sweep.test.ts");
  });

  test("next to a path left to CI, the staged tests and the rest of the change still run", () => {
    const out = select([
      "prisma/schema.prisma",
      "app/a/service.ts",
      "tests/modules/db-backed.test.ts",
    ]);

    expect(out).toContain(
      "prisma/schema.prisma changes every test file: the whole suite is left to CI",
    );
    expect(out).toContain("tests/modules/db-backed.test.ts");
    expect(out).toContain("tests/modules/a-service.test.ts");
    expect(out).toContain("tests/modules/sweep.test.ts");
  });

  test("TEST_STAGED_FULL=1 still runs the whole suite on a database gate change", () => {
    expect(select(["tests/db-gate.ts"], { TEST_STAGED_FULL: "1" })).toContain(
      "changes every test file: running the whole suite",
    );
  });

  // Every local run goes through the launcher, with the deadline the timeouts module holds, so a change
  // to either reaches every test file too.
  test("TEST_STAGED_FULL=1 runs the whole suite on a change to the test launcher or its deadline", () => {
    for (const file of ["scripts/bun-test.ts", "tests/utils/timeouts.ts"])
      expect(select([file], { TEST_STAGED_FULL: "1" })).toContain(
        "changes every test file: running the whole suite",
      );
  });

  // One process holding every test file outgrows a developer machine's memory; each worker holds
  // only its share.
  test("the whole suite, when asked for, runs in parallel workers", () => {
    expect(
      select(["prisma/schema.prisma"], { TEST_STAGED_FULL: "1" }),
    ).toContain(
      "running the whole suite (bun --no-env-file scripts/bun-test.ts --parallel)",
    );
  });

  // husky puts node_modules/.bin first, and its `bun` would run the hook's tests past the machine's
  // own `bun` (a queue that caps concurrent runs); a filter that dropped more would lose the
  // developer's tools, a failing machine bun must still fail the commit, and a machine bun of another
  // version than the pinned one would run the tests on a runtime `bun run test` does not use.
  function fakeBuns(
    machineVersion: string,
    staged = ["tests/modules/a-service.test.ts"],
  ) {
    const local = join(repo, "node_modules/.bin");
    const machine = join(repo, "machine-bin");
    for (const [dir, version, code] of [
      [local, "1.4.4", 5],
      [machine, machineVersion, 3],
    ] as const) {
      write(
        join(dir.slice(repo.length + 1), "bun"),
        `#!/bin/sh\n[ "$1" = "--version" ] && { echo ${version}; exit 0; }\necho "$@" >> "${dir}/calls"\nexit ${code}\n`,
      );
      chmodSync(join(dir, "bun"), 0o755);
    }
    const out = Bun.spawnSync(["sh", "scripts/test-staged.sh"], {
      cwd: repo,
      env: {
        ...process.env,
        TEST_STAGED_FULL: "",
        TEST_STAGED_LIST: "",
        TEST_STAGED_FILES: staged.join("\n"),
        PATH: `${local}:${machine}:${process.env.PATH ?? ""}`,
      },
    });
    return { out, local, machine };
  }

  test("the tests run with the machine's bun when it is the pinned version", () => {
    const { out, local, machine } = fakeBuns("1.4.4");

    expect(out.exitCode).toBe(3);
    expect(existsSync(join(local, "calls"))).toBe(false);
    expect(readFileSync(join(machine, "calls"), "utf8")).toContain(
      "--no-env-file scripts/bun-test.ts tests/modules/a-service.test.ts",
    );
  });

  test("a machine bun of another version leaves the tests on the pinned one", () => {
    const { out, local, machine } = fakeBuns("1.4.3");

    expect(out.exitCode).toBe(5);
    expect(existsSync(join(machine, "calls"))).toBe(false);
    expect(readFileSync(join(local, "calls"), "utf8")).toContain(
      "--no-env-file scripts/bun-test.ts tests/modules/a-service.test.ts",
    );
  });

  function manyTests(count: number, body = "") {
    const files = Array.from(
      { length: count },
      (_, i) => `tests/many/case-${i}.test.ts`,
    );
    for (const file of files) write(file, body);
    // Without the sweep every case would select, so the count is exactly the staged files.
    rmSync(join(repo, "tests/utils/source-text.ts"));
    return files;
  }

  test.each([
    [100, "bun-test.ts tests/"],
    [101, "bun-test.ts --parallel=4 tests/"],
  ])("%i selected files run as `%s`", (count, run) => {
    const files = manyTests(count);
    const { machine } = fakeBuns("1.4.4", files);

    const calls = readFileSync(join(machine, "calls"), "utf8");
    expect(calls).toContain(`--no-env-file scripts/${run}`);
    expect(calls.trim().split(" ").slice(-count)).toEqual(files);
  });

  test("a failure in one worker of a large selection refuses the commit, with every file run", async () => {
    const files = manyTests(
      101,
      'import { test } from "bun:test";\ntest("ok", () => {});\n',
    );
    write(
      "tests/many/case-57.test.ts",
      'import { test } from "bun:test";\ntest("bad", () => { throw new Error("bad"); });\n',
    );
    for (const file of ["scripts/bun-test.ts", "tests/utils/timeouts.ts"])
      cpSync(join(ROOT, file), join(repo, file));
    mkdirSync(join(repo, "bin"));
    symlinkSync(process.execPath, join(repo, "bin/bun"));

    // Awaited, not `spawnSync`, which can hang inside a `bun test --parallel` worker (tests/db-clone.ts).
    const proc = Bun.spawn(["sh", "scripts/test-staged.sh"], {
      cwd: repo,
      env: {
        ...process.env,
        TEST_STAGED_FULL: "",
        TEST_STAGED_LIST: "",
        TEST_STAGED_FILES: files.join("\n"),
        PATH: `${join(repo, "bin")}:${process.env.PATH ?? ""}`,
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(code).not.toBe(0);
    expect(err).toContain("Ran 101 tests across 101 files");
  });
});
