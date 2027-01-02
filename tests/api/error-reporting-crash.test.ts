import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  errorCollector,
  PLANTED_TEXT,
  plantedIn,
} from "@/tests/utils/error-collector";

// The end of a process, so each case is a process of its own.
const PROBE = join(
  import.meta.dir,
  "../fixtures/error-reporting/crash.probe.ts",
);

async function crash(how: string, dsn: string) {
  const startedAt = Date.now();
  const proc = Bun.spawn([process.execPath, "--no-env-file", PROBE, how], {
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "production",
      JWT_SECRET: "a-secret-of-the-test",
      ENCRYPTION_KEY: "a-key-of-the-test",
      SENTRY_DSN: dsn,
      PLANTED: PLANTED_TEXT,
    },
    timeout: 20_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err, ms: Date.now() - startedAt };
}

let collector: ReturnType<typeof errorCollector> | undefined;
afterEach(async () => {
  await collector?.stop();
  collector = undefined;
});

describe("an error nothing caught", () => {
  test.each(["exception", "rejection", "string", "outside"])(
    "%s: one event, and the process ends as it does without a DSN",
    async (how) => {
      collector = errorCollector();
      const before = await crash(how, "");
      const reported = await crash(how, collector.dsn);
      expect(before.code).toBe(1);
      expect(reported.code).toBe(1);
      for (const { err } of [before, reported])
        expect(err).toContain(PLANTED_TEXT);
      expect(reported.out).not.toContain("pubkey");
      expect(collector.received).toHaveLength(1);
      const [received] = collector.received;
      expect(received?.event).toMatchObject({
        level: "fatal",
        environment: "production",
        tags: { process: "crash" },
      });
      expect(received?.event.exception.values[0]?.type).toBe(
        how === "string" ? "NonError" : "TypeError",
      );
      expect(plantedIn(received?.raw ?? "")).toEqual([]);
    },
  );

  test.each(["exception", "twice"])(
    "%s, and a service that never answers: the end waits 2 seconds",
    async (how) => {
      collector = errorCollector(() => new Promise<Response>(() => {}));
      const held = await crash(how, collector.dsn);
      expect(held.code).toBe(1);
      expect(held.ms).toBeGreaterThanOrEqual(2_000);
      expect(held.ms).toBeLessThan(15_000);
    },
  );

  test("a value that is no DSN stops the start and is not repeated", async () => {
    const refused = await crash("exception", "https://a:MARKER@example.com/1");
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("SENTRY_DSN carries a secret key");
    expect(refused.err + refused.out).not.toContain("MARKER");
    expect(refused.err).not.toContain(PLANTED_TEXT);
  });
});
