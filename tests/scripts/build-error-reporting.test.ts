import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The file that sends the page's errors, out of a real build (docs/error-reporting.md).

const ROOT = join(import.meta.dir, "..", "..");
let out = "";
let files: string[] = [];

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "build-error-reporting-"));
  const build = Bun.spawn(
    ["bun", "build.ts", `--outdir=${join(out, "dist")}`],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: "production",
        BUN_PUBLIC_CDN_URL: "https://cdn.example.com/app/",
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const stderr = await new Response(build.stderr).text();
  if ((await build.exited) !== 0) throw new Error(stderr);
  files = await readdir(join(out, "dist"));
});
afterAll(() => rm(out, { recursive: true, force: true }));

const read = (file = "") => Bun.file(join(out, "dist", file)).text();

test("is apart from the bundle, which knows only its address on the CDN", async () => {
  const sender = files.filter((file) => /^error-reporting-.*\.js$/.test(file));
  expect(sender).toHaveLength(1);
  const bundle = await read(files.find((file) => /^index-.*\.js$/.test(file)));
  expect(bundle).toContain(`https://cdn.example.com/app/${sender[0]}`);
  expect(await read(sender[0])).toContain("sentry_key");
  expect(bundle).not.toContain("sentry_key");
  expect(await read("index.html")).not.toContain("error-reporting-");
});
