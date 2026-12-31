import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import image from "../fixtures/clickhouse-system-logs.json";

// The fixture lists the `system.*_log` sections of the image's own config.xml, which is where
// ClickHouse decides which of those tables exist. Bumping the image fails here until the fixture is
// read again from the new version (programs/server/config.xml at its tag).
const TEMPLATES = join(
  import.meta.dir,
  "../../.claude/skills/agents-onboarding/templates/langfuse",
);
const TARGET_DIR = "/etc/clickhouse-server/config.d/";

type SystemLog = { ttl: string | null; ownEngine: boolean };

function load(file: string) {
  const compose = parse(readFileSync(join(TEMPLATES, file), "utf8"), {
    merge: true,
  });
  const service = compose.services.clickhouse;
  const xml = (service.configs ?? [])
    .filter((c: { target: string }) => c.target.startsWith(TARGET_DIR))
    .map((c: { source: string }) => compose.configs[c.source].content as string)
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, "");
  return { compose, service, xml };
}

const section = (xml: string, name: string) =>
  xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "";
const removed = (xml: string, name: string) =>
  new RegExp(`<${name}\\s+remove="1"\\s*/>`).test(xml);

function neverExpire(xml: string, logs: Record<string, SystemLog>) {
  return Object.entries(logs)
    .filter(([name, log]) => {
      if (removed(xml, name)) return false;
      const own = section(xml, name);
      return !(/<ttl>[^<]+<\/ttl>/.test(own) || /\bTTL\b/.test(own) || log.ttl);
    })
    .map(([name]) => name);
}

describe.each(["docker-compose.yml", "docker-compose.coolify.yml"])(
  "ClickHouse logs in the Langfuse template %s",
  (file) => {
    const { service, xml } = load(file);
    const logs = image.systemLogs as Record<string, SystemLog>;

    test("the fixture describes the image the template runs", () => {
      expect(service.image).toBe(image.image);
    });

    test("no system log table is left without an expiration", () => {
      expect(neverExpire(xml, logs)).toEqual([]);
    });

    test("no system log table is kept for more than 30 days", () => {
      const days = Object.entries(logs)
        .filter(([name]) => !removed(xml, name))
        .map(([name, log]) => {
          const ttl =
            section(xml, name).match(/<ttl>(.*?)<\/ttl>/)?.[1] ?? log.ttl;
          return [name, Number(ttl?.match(/INTERVAL (\d+) DAY/)?.[1])] as const;
        });
      expect(days.filter(([, n]) => !(n >= 1 && n <= 30))).toEqual([]);
    });

    test("a system log this config does not know is reported", () => {
      expect(
        neverExpire(xml, { ...logs, new_log: { ttl: null, ownEngine: false } }),
      ).toEqual(["new_log"]);
    });

    // ClickHouse refuses to boot on a section that has both `engine` and `ttl`.
    test("no ttl is set beside an engine the image already defines", () => {
      const clash = Object.keys(logs).filter(
        (name) => logs[name]?.ownEngine && section(xml, name).includes("<ttl>"),
      );
      expect(clash).toEqual([]);
    });

    test("every section it touches exists in the image", () => {
      const touched = [...xml.matchAll(/<(\w+_log)\b/g)].map((m) => m[1]);
      expect(touched.filter((name) => !name || !(name in logs))).toEqual([]);
    });

    test("the log file is capped", () => {
      const logger = section(xml, "logger");
      expect(logger).not.toMatch(/<level>(trace|debug|test)<\/level>/);
      expect(logger).toMatch(/<size>\d+M<\/size>/);
      expect(logger).toMatch(/<count>\d<\/count>/);
    });

    // Compose interpolates `$` inside an inline config.
    test("the inline config has nothing for Compose to interpolate", () => {
      expect(xml).not.toContain("$");
    });

    test("the config is one file, not a mount over the image's config.d", () => {
      const targets = [
        ...service.configs.map((c: { target: string }) => c.target),
        ...service.volumes.map((v: string) => v.split(":")[1]),
      ].filter((t: string) => t.startsWith("/etc/clickhouse-server"));
      expect(targets).toEqual([`${TARGET_DIR}zz-langfuse-logs.xml`]);
    });
  },
);

test("both Langfuse templates ship the same ClickHouse config", () => {
  expect(load("docker-compose.yml").xml).toBe(
    load("docker-compose.coolify.yml").xml,
  );
});
