import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "../..");
const LANGFUSE = ".claude/skills/agents-onboarding/templates/langfuse";

// Every compose file of the repository, found rather than listed, so a new one is held to the limit too.
const files = [
  ...new Bun.Glob("**/*compose*.{yml,yaml}").scanSync({ cwd: ROOT, dot: true }),
].filter(
  (f) => !/(^|\/)(node_modules|dist|\.git|\.claude\/worktrees)\//.test(f),
);

// An optional service ships commented out, and its block is read as if someone had turned it on.
const load = (file: string) =>
  parse(
    readFileSync(join(ROOT, file), "utf8").replace(
      /^ {2}# [\w-]+:\n(?: {2}# {3}.*\n)+/gm,
      (block) => block.replace(/^ {2}# /gm, "  "),
    ),
    { merge: true },
  );

type Service = {
  logging?: { driver?: string; options?: Record<string, string> };
};

function unlimited(services: Record<string, Service>) {
  return Object.entries(services)
    .filter(([, { logging }]) => {
      const size = /^([1-9]\d*)m$/.exec(logging?.options?.["max-size"] ?? "");
      const count = Number(logging?.options?.["max-file"]);
      const total = Number(size?.[1]) * count;
      return !(logging?.driver === "json-file" && total > 0 && total <= 100);
    })
    .map(([name]) => name);
}

describe("container logs", () => {
  test("the compose files of the app and of the templates are all found", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "docker-compose.yml",
        "docker-compose.prod.yml",
        `${LANGFUSE}/docker-compose.yml`,
        `${LANGFUSE}/docker-compose.coolify.yml`,
      ]),
    );
  });

  test("the services that ship commented out are read too", () => {
    expect(Object.keys(load("docker-compose.prod.yml").services)).toContain(
      "audio-check",
    );
  });

  test.each(files)("every service of %s has a log limit", (file) => {
    expect(unlimited(load(file).services)).toEqual([]);
  });

  test("a service without one is reported", () => {
    const capped = {
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "3" },
    };
    expect(
      unlimited({
        ok: { logging: capped },
        none: {},
        noSize: { logging: { ...capped, options: { "max-file": "3" } } },
        noDriver: { logging: { options: capped.options } },
      }),
    ).toEqual(["none", "noSize", "noDriver"]);
  });
});

// The `minio` service runs its own start script: here it runs whole against a fake `mc` and `minio`.
describe.each([
  `${LANGFUSE}/docker-compose.yml`,
  `${LANGFUSE}/docker-compose.coolify.yml`,
])("raw events in %s", (file) => {
  let dir: string;
  let log: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compose-limits-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const NONE = `{"status":"error","error":{"cause":{"error":{"Code":"NoSuchLifecycleConfiguration"}}}}`;
  const listing = (...rules: object[]) =>
    JSON.stringify({ status: "success", config: { Rules: rules } });
  const rule = (prefix?: string, extra: object = {}) =>
    listing({
      Expiration: { Days: 90 },
      ID: "x",
      ...(prefix === undefined ? {} : { Filter: { Prefix: prefix } }),
      Status: "Enabled",
      ...extra,
    });
  const DOWN = `{"status":"error","error":{"message":"connection refused"}}`;

  /** Starts the service with `mc ilm rule ls` answering `lists` in turn (the last one repeats). */
  async function start(lists: string[], days = "30", add = "ok", refused = 1) {
    const bin = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    rmSync(join(dir, "n"), { force: true });
    rmSync(join(dir, "sleeps"), { force: true });
    rmSync(join(dir, "calls"), { force: true });
    rmSync(join(dir, "server"), { force: true });
    rmSync(join(dir, "tried"), { force: true });
    rmSync(join(dir, "logged"), { force: true });
    lists.forEach((l, i) => {
      writeFileSync(join(dir, `list.${i}`), l);
    });
    // A script that never settles is stopped here, so it fails the test instead of outliving it.
    bin(
      "sleep",
      `echo >> "${dir}/sleeps"; [ $(wc -l < "${dir}/sleeps") -gt 50 ] && kill -9 $PPID; exec /bin/sleep 0.01`,
    );
    bin("mkdir", "");
    // MinIO refuses the first logins, and any login before it is up.
    bin(
      "mc",
      `cd "${dir}"
case "$*" in
  "alias set"*) echo >> tried; [ $(wc -l < tried) -gt ${refused} ] && [ -e server ] && { touch logged; exit 0; }; exit 1 ;;
esac
[ -e logged ] || { echo "no such alias"; exit 1; }
case "$*" in
  "ilm rule ls"*)
    n=$(cat n 2>/dev/null || echo 0); echo $((n + 1)) > n
    [ -e list.$n ] || n=${lists.length - 1}
    cat list.$n; grep -q success list.$n ;;
  *) echo "$*" >> calls; [ ${add} = ok ] || { echo "disk"; echo "full"; exit 1; } ;;
esac`,
    );
    bin("minio", `echo "$*" > "${dir}/server"`);
    const script = load(file)
      .services.minio.command[1].replaceAll("$$", "$")
      .replaceAll("/data/", `${dir}/data-`);
    const proc = Bun.spawn(["sh", "-c", script], {
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        MINIO_ROOT_USER: "u",
        MINIO_ROOT_PASSWORD: "p",
        RAW_EVENTS_DAYS: days,
      },
      stdout: "pipe",
      stderr: "ignore",
    });
    // The background part holds stdout too, so the end of the stream is the end of both.
    log = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(readFileSync(join(dir, "server"), "utf8")).toStartWith("server ");
    return existsSync(join(dir, "calls"))
      ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
      : [];
  }
  const ADD =
    "ilm rule add --prefix events/ --expire-days 30 langfuse/langfuse";

  test("the number of days defaults to 30 and reaches the script", () => {
    expect(load(file).services.minio.environment.RAW_EVENTS_DAYS).toBe(
      `\${LANGFUSE_RAW_EVENTS_DAYS:-30}`,
    );
  });

  test("a new bucket gets one 30-day rule, on events/ only", async () => {
    expect(await start([NONE])).toEqual([ADD]);
  });

  test("a rule the operator removed does not come back", async () => {
    expect(await start([NONE])).toEqual([ADD]);
    expect(await start([NONE])).toEqual([]);
  });

  test.each([
    ["events/", rule("events/")],
    ["events", rule("events")],
    ["a shorter prefix", rule("ev")],
    ["an empty prefix", rule("")],
    ["the whole bucket", rule()],
    ["events/, disabled", rule("events/", { Status: "Disabled" })],
    [
      "events/, with the fields in another order",
      listing({
        Status: "Enabled",
        Filter: { Prefix: "events/" },
        ID: 'a"}',
        Expiration: { Date: "2030-01-01T00:00:00Z" },
      }),
    ],
    [
      "events/, before a rule for something else",
      listing(
        { Expiration: { Days: 9 }, Filter: { Prefix: "events/" } },
        { Filter: { Prefix: "media/" }, Expiration: { Days: 1 } },
      ),
    ],
    [
      "events/, after a rule for something else",
      listing(
        { Filter: { Prefix: "media/" }, Expiration: { Days: 1 } },
        { Expiration: { Days: 9 }, Filter: { Prefix: "events/" } },
      ),
    ],
  ])("an existing rule on %s is left alone, for good", async (_, rules) => {
    expect(await start([rules])).toEqual([]);
    expect(log).toBe("");
    expect(await start([NONE])).toEqual([]);
    expect(log).toBe("");
  });

  const tags = [{ Key: "a", Value: "b" }];
  test.each([
    ["for another prefix", rule("exports/")],
    ["for part of events/", rule("events/x/")],
    ["for a tag", rule(undefined, { Filter: { Tag: tags[0] } })],
    [
      "for events/ and a tag",
      rule(undefined, { Filter: { And: { Prefix: "events/", Tags: tags } } }),
    ],
    [
      "for events/ and a size",
      rule(undefined, {
        Filter: { And: { Prefix: "events/", ObjectSizeGreaterThan: 1 } },
      }),
    ],
    [
      "for a size",
      rule(undefined, { Filter: { ObjectSizeLessThan: 1048576 } }),
    ],
    [
      "that expires only old versions",
      listing({
        Filter: { Prefix: "events/" },
        NoncurrentVersionExpiration: { NoncurrentDays: 9 },
      }),
    ],
    [
      "that expires only delete markers",
      rule("events/", {
        Expiration: { ExpiredObjectDeleteMarker: true },
        Transition: { Days: 9 },
      }),
    ],
    [
      "for the whole bucket next to nothing about expiring",
      listing(
        { Transition: { Days: 9 } },
        { Expiration: { Days: 9 }, Filter: { Prefix: "media/" } },
      ),
    ],
  ])("a rule %s does not count", async (_, rules) => {
    expect(await start([rules])).toEqual([ADD]);
  });

  test("a MinIO that takes long to answer still gets its rule", async () => {
    expect(await start([NONE], "30", "ok", 20)).toEqual([ADD]);
  });

  test("a failed listing is asked again, not taken for a bucket with no rule", async () => {
    expect(await start([DOWN, DOWN, rule("events/")])).toEqual([]);
  });

  test("a rule that cannot be created is logged, and the next start tries again", async () => {
    const tries = await start([NONE], "30", "fails");
    expect(tries.length).toBeGreaterThan(1);
    expect(new Set(tries)).toEqual(new Set([ADD]));
    expect(log.trimEnd()).toBe(
      "No expiration was set for the raw events, the next start tries again: disk full",
    );
    expect(await start([NONE])).toEqual([ADD]);
  });

  test("the operator picks another number of days, or none", async () => {
    expect(await start([NONE], "0")).toEqual([]);
    expect(log).toBe("");
    expect(await start([NONE], "x")).toEqual([]);
    expect(log).toBe(
      "LANGFUSE_RAW_EVENTS_DAYS must be a number of days: no expiration was set\n",
    );
    expect(await start([NONE], "60")).toEqual([ADD.replace("30", "60")]);
  });
});

// The README's own commands, up to the one that needs Docker, run by the `sh` of this system.
describe("updating the compose of an existing Langfuse", () => {
  const readme = readFileSync(join(ROOT, LANGFUSE, "README.md"), "utf8");
  const blocks = [...readme.matchAll(/```sh\n(.*?)```/gs)]
    .map((m) => m[1] ?? "")
    .filter((b) => b.includes("cp <template>/docker-compose.yml"));
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compose-backup-"));
    writeFileSync(join(dir, "docker-compose.yml"), "original\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (block: string, path = "") =>
    Bun.spawnSync(
      [
        "sh",
        "-c",
        block
          .slice(0, block.indexOf("docker compose config"))
          .replace("<template>", join(ROOT, LANGFUSE)),
      ],
      { cwd: dir, env: { PATH: `${path}/usr/bin:/bin` } },
    );
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const template = readFileSync(
    join(ROOT, LANGFUSE, "docker-compose.yml"),
    "utf8",
  );

  test("the README has the whole block in both places", () => {
    expect(blocks.map((b) => b.trimEnd().split("\n").at(-1)?.trim())).toEqual([
      "docker compose config -q && docker compose up -d --wait clickhouse",
      "docker compose config -q && docker compose up -d --wait",
    ]);
  });

  test.each(blocks)("repeating it keeps every backup (block %#)", (block) => {
    for (let i = 0; i < 3; i++) expect(run(block).exitCode).toBe(0);
    expect(read("docker-compose.yml")).toBe(template);
    expect(read("docker-compose.yml.bak.1")).toBe("original\n");
    expect(read("docker-compose.yml.bak.2")).toBe(template);
    expect(read("docker-compose.yml.bak.3")).toBe(template);
  });

  test.each(blocks)(
    "a backup that fails leaves the compose and no half-written copy (block %#)",
    (block) => {
      writeFileSync(join(dir, "cat"), "#!/bin/sh\necho half\nexit 1\n");
      chmodSync(join(dir, "cat"), 0o755);
      expect(run(block, `${dir}:`).exitCode).not.toBe(0);
      expect(read("docker-compose.yml")).toBe("original\n");
      expect(existsSync(join(dir, "docker-compose.yml.bak.1"))).toBe(false);
    },
  );

  test.each(blocks)(
    "a name that is already taken is never written through (block %#)",
    (block) => {
      // A dangling link is what `-e` cannot see.
      symlinkSync(
        join(dir, "elsewhere"),
        join(dir, "docker-compose.yml.bak.1"),
      );
      expect(run(block).exitCode).not.toBe(0);
      expect(read("docker-compose.yml")).toBe("original\n");
      expect(existsSync(join(dir, "elsewhere"))).toBe(false);
    },
  );
});
