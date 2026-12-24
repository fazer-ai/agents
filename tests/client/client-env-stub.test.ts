import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as env from "@/client/lib/env";
import { stubClientEnv } from "@/tests/utils/client-env";

const TESTS = join(import.meta.dir, "..");
const edition = process.env.BUN_PUBLIC_EDITION || "full";

describe("a stubbed client env", () => {
  stubClientEnv({ IS_FREE: edition !== "free", APP_VERSION: "9.9.9" });

  test("answers with the stub, the rest as it was", () => {
    expect(env.IS_FREE).toBe(edition !== "free");
    expect(env.APP_VERSION).toBe("9.9.9");
    expect(env.EDITION).toBe(edition);
  });
});

test("after it, the client is back on the edition the process runs as", () => {
  expect(env.IS_FREE).toBe(edition === "free");
  expect(env.APP_VERSION).not.toBe("9.9.9");
});

test("no test replaces the module by hand", () => {
  // A glob skips dot directories, where the lint suites write and delete their probe files.
  const byHand = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(TESTS)]
    .filter((file) => file !== "utils/client-env.ts")
    .filter((file) =>
      /mock\.module\(\s*["'][^"']*client\/lib\/env["']/.test(
        readFileSync(join(TESTS, file), "utf8"),
      ),
    );
  expect(byHand).toEqual([]);
});
