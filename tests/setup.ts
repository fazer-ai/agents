import "@testing-library/jest-dom";
import { afterEach, beforeEach, jest } from "bun:test";
import { configure } from "@testing-library/dom";
import { withSessionZoneInUrl } from "@/lib/session-zone";
import {
  CLONE_MARKER_ENV,
  ensureWorkerClone,
  workerCloneTarget,
} from "./db-clone";
import {
  DB_GATE_OPT_OUT,
  localMigrations,
  missingDbConfig,
  PROBE_BACKSTOP_MS,
  probePoolConfig,
  probeTargets,
  readMigrationLedger,
  retryConnect,
  schemaOutOfStep,
  unreachableDb,
  withDeadline,
} from "./db-gate";
import { withJitOffInUrl } from "./db-jit";
import { checkoutRootFrom, testDbNameFor, withDbName } from "./db-name";
import { TEST_TIMEOUT_MS } from "./utils/timeouts";

// NOTE: happy-dom registration and the Bun-native global capture live in
// ./dom-setup.ts, which bunfig.toml preloads BEFORE this file. The DOM must
// exist before the @testing-library import above is evaluated — see the comment
// there before moving either piece back here.

// A DEADLINE MEASURES THE MACHINE, and both library defaults below are sized for an idle one: 5s is
// `bun test`'s per-test default and 1s is @testing-library's `waitFor` default, which the suite's
// `waitFor` calls rely on. Under `bun test --parallel` everything runs several times slower and a
// DIFFERENT deadline lapses on each run. Raising them costs nothing on a passing run (`waitFor`
// returns the moment its condition holds, a test timeout only elapses on a hang); only the report
// of a real failure gets slower. NOT the answer for a window a test's own SETUP must fit inside,
// paid on every run: see the overflow-drain test in tests/modules/contact-auth-grant.test.ts, which
// holds the clock still instead.
jest.setTimeout(TEST_TIMEOUT_MS);
configure({ asyncUtilTimeout: 5_000 });

// A TIMED-OUT TEST KEEPS RUNNING, and Bun moves on without waiting for its body. A `globalThis.fetch`
// stub that body restores in its own `finally` stays installed until the hung call settles, and every
// file the process runs meanwhile calls the fake. These two hooks wrap every test in every file,
// outside the file's own (a preload's `beforeEach` runs first and its `afterEach` last, timed out or
// not), so the fetch a test started with is the fetch the next test gets. A stub a file installs in
// `beforeAll` or at module scope is already there when a test starts, and is left alone.
let fetchAtTestStart: typeof fetch | undefined;
beforeEach(() => {
  fetchAtTestStart = globalThis.fetch;
});
afterEach(() => {
  if (fetchAtTestStart) globalThis.fetch = fetchAtTestStart;
});

// AN MCP CLIENT OUTLIVES THE TEST THAT OPENED IT. src/graph/tools/mcp.ts caches them for the process, and
// one whose fixture server died asks for its stream again through `globalThis.fetch`, every second for as
// long as a fake answers it 200. Those requests landed as `calls[0]` of whichever file was running a fake
// by then. Closed after every test and reached through the global symbol, for the reason given below.
const MCP_CLIENTS = Symbol.for("fazerai.mcp.clients");
afterEach(async () => {
  const clients = (
    globalThis as unknown as Record<
      symbol,
      Map<string, { close: () => Promise<void> }> | undefined
    >
  )[MCP_CLIENTS];
  if (!clients?.size) return;
  const open = [...clients.values()];
  clients.clear();
  await Promise.allSettled(open.map((client) => client.close()));
});

// Split pacing (src/modules/split/service.ts, `PACING_SLEEP_FOR_TEST`) yields a tick instead of waiting
// 800ms or more between balloons. Set through the global symbol so this preload does not import the
// module graph that later files `mock.module`. A test about the pacing passes its own `sleep`.
(globalThis as Record<symbol, unknown>)[
  Symbol.for("agents.test.splitPacingSleep")
] = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

process.env.NODE_ENV = "test";
// The suite runs as the default install: a switch that is off by default (CLIENT_CHANNEL_ENABLED)
// is off here whatever the developer's `.env` says, since routes read it once, when imported. A test
// that needs it on sets `config.clientChannel.enabled` itself.
process.env.CLIENT_CHANNEL_ENABLED = "false";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
// The in-memory outbox, whatever a dev `.env` picks: an explicit MAIL_PROVIDER wins over NODE_ENV in
// src/config.ts, so a `.env` set to smtp, resend or none would make the mail tests send for real or
// refuse, instead of filling `mailOutbox`. A test about another transport builds that one itself.
process.env.MAIL_PROVIDER = "memory";

// Integration tests run against a DEDICATED test database, identified SOLELY by
// TEST_MIGRATION_DATABASE_URL (superuser). MIGRATION_DATABASE_URL and TEST_APP_DATABASE_URL are
// FORCED onto it here, at preload, before any test module reads them, overriding the shell too (a
// dev shell often exports them at the DEV DB, and Bun gives exported env precedence over `.env`).
// The app URL keeps its role and host and only swaps in the test DB name. The `_test` guard refuses
// any other target, so the destructive suite can never hit the dev DB. `prisma migrate` never runs
// this preload, so the CLI keeps using the dev URLs.
const REPO_ROOT = checkoutRootFrom(import.meta.url, "..");
const testSuUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testSuUrl) {
  const declared = new URL(testSuUrl).pathname.replace(/^\//, "");
  if (!declared.endsWith("_test")) {
    throw new Error(
      `TEST_MIGRATION_DATABASE_URL must point at a *_test database (got "${declared}") — refusing to run the destructive test suite against it.`,
    );
  }
  // The `.env` name is the BASE, not the target. Every checkout on a machine copies one `.env`,
  // so a constant name would put them all on one database, where a migration applied from any of them
  // stays applied under all the others (./db-name.ts, tests/lib/test-db-identity.test.ts). The guard
  // above still reads the DECLARED name: it is a statement about what the developer pointed at.
  const checkoutDb = testDbNameFor(declared, REPO_ROOT);
  // Under `bun test --parallel` each worker moves onto its own copy of that database, and every URL
  // below follows it (./db-clone.ts). The copy is made before anything connects, because Postgres
  // refuses to copy a database somebody is connected to; the gate further down then checks the copy.
  const clone = process.env.TEST_APP_DATABASE_URL
    ? workerCloneTarget(process.env, checkoutDb, REPO_ROOT)
    : null;
  if (clone && process.env.TEST_APP_DATABASE_URL) {
    await ensureWorkerClone({
      suUrl: withDbName(testSuUrl, checkoutDb),
      appRole: decodeURIComponent(
        new URL(process.env.TEST_APP_DATABASE_URL).username,
      ),
      root: REPO_ROOT,
      template: checkoutDb,
      clone,
    });
    process.env[CLONE_MARKER_ENV] = clone;
  }
  const dbName = clone ?? checkoutDb;
  const testDbPath = `/${dbName}`;
  process.env.MIGRATION_DATABASE_URL = withDbName(testSuUrl, dbName);
  // NOTE: BOTH spellings, which is what makes the derivation safe: some test files build their
  // superuser client from the RAW `TEST_MIGRATION_DATABASE_URL` rather than the derived
  // `MIGRATION_DATABASE_URL`, and with the two naming different databases they would SEED one and
  // READ another, silently. tests/lib/db-gate.test.ts fences the two against each other.
  process.env.TEST_MIGRATION_DATABASE_URL = process.env.MIGRATION_DATABASE_URL;
  if (process.env.TEST_APP_DATABASE_URL) {
    const appUrl = new URL(process.env.TEST_APP_DATABASE_URL);
    appUrl.pathname = testDbPath;
    process.env.TEST_APP_DATABASE_URL = appUrl.toString();
    // NOTE: The LangGraph checkpointer too: `config.langgraphDatabaseUrl` is
    // `LANGGRAPH_DATABASE_URL || DATABASE_URL`, so the dead DATABASE_URL set at the top only catches it
    // when LANGGRAPH_DATABASE_URL is UNSET, and a dev `.env` sets it to the DEV database (where the
    // /reset test's deleteThread would land). Forced onto the test DB like the line above.
    process.env.LANGGRAPH_DATABASE_URL = appUrl.toString();
  }
}
// The suite's own clients run in the app's pinned session zone too (src/lib/session-zone.ts), so a test
// database whose server defaults to another zone does not shift what a test seeds or reads. And with
// the JIT off: a test calls the metrics readers on these clients, not on the metrics pool, which
// turns it off (src/api/lib/pool-options.ts), and on a server with the JIT available a read would
// compile for a second or more before running for milliseconds (./db-jit.ts).
for (const name of [
  "MIGRATION_DATABASE_URL",
  "TEST_MIGRATION_DATABASE_URL",
  "TEST_APP_DATABASE_URL",
  "LANGGRAPH_DATABASE_URL",
] as const) {
  const url = process.env[name];
  if (url) process.env[name] = withSessionZoneInUrl(withJitOffInUrl(url));
}
// THE GATE. Everything above points the suite at the test database; this refuses to start when
// there is nothing at the other end, because a suite that skips its database-backed half exits 0 and
// reads as green. The reasoning and the opt-out live in ./db-gate.ts.
const missing = missingDbConfig(process.env);
if (missing) throw new Error(`tests: ${missing}`);
if (process.env[DB_GATE_OPT_OUT] !== "1") {
  // BOTH connections: a guarded file's `describe.skipIf(!dbUp)` probes the migration role AND
  // the app role, which authenticate differently, so probing only the first passes a run whose app
  // role cannot log in and skips the same blocks just as silently. The URLs read here are the ones
  // forced above. Imported HERE, not at the top: `generated/prisma` is gitignored and `bun install`
  // does not produce it, so a static import would fail before the opt-out is read, and the gate must
  // not be why a run without a database cannot start.
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("@/../generated/prisma/client");
  // One fresh client per attempt: a client whose connect lapsed is abandoned, not reused, and closing
  // it is not awaited, since the connection it would wait on is the one that stalled.
  const once = async <T>(
    url: string,
    what: string,
    work: (c: InstanceType<typeof PrismaClient>) => Promise<T>,
  ): Promise<T> => {
    const client = new PrismaClient({
      adapter: new PrismaPg(probePoolConfig(url)),
    });
    try {
      const out = await withDeadline(work(client), PROBE_BACKSTOP_MS, what);
      await client.$disconnect();
      return out;
    } catch (err) {
      void client.$disconnect().catch(() => {});
      throw err;
    }
  };
  for (const { variable, url } of probeTargets(process.env)) {
    try {
      await retryConnect(() =>
        once(url, variable, (c) => c.$queryRaw`SELECT 1`),
      );
    } catch (err) {
      throw new Error(`tests: ${unreachableDb(variable, url, err)}`);
    }
  }

  // AND WHETHER IT IS THIS TREE'S DATABASE. The probes above prove a database ANSWERS; this asks
  // whether its schema is the one prisma/migrations describes, in both directions, so a stale schema
  // is named up front instead of read off dozens of failures in code nobody broke. A read that fails
  // is the database not answering, and is reported as that (see `readMigrationLedger`).
  const suUrl = process.env.MIGRATION_DATABASE_URL as string;
  const rows = await retryConnect(() =>
    once(suUrl, "TEST_MIGRATION_DATABASE_URL", (c) =>
      readMigrationLedger((sql) => c.$queryRawUnsafe<unknown[]>(sql)),
    ),
  ).catch((err: unknown) => {
    throw new Error(
      `tests: ${unreachableDb("TEST_MIGRATION_DATABASE_URL", suUrl, err)}`,
    );
  });
  const drift = schemaOutOfStep(
    new URL(suUrl).pathname.replace(/^\//, ""),
    rows,
    localMigrations(REPO_ROOT),
  );
  if (drift) throw new Error(`tests: ${drift}`);
}

process.env.JWT_SECRET = "test-secret-key-for-testing-only";
// NOTE: Force a deterministic Google client id so the auth controller registers
// `/auth/google` regardless of the developer's local `.env` and so tests can
// exercise the enabled-mode code path.
process.env.GOOGLE_CLIENT_ID = "test-google-client.apps.googleusercontent.com";
// NOTE: the signup policy comes from each developer's `.env` (a local instance often restricts
// sign-up to its own domain there), and a test that creates accounts would pass or fail by whose
// machine runs it. Pinned to the defaults here; a test that exercises a rule sets it on `config`
// itself and restores it. tests/signup-policy-pin.test.ts proves the pin against an exported one.
process.env.SIGNUP_ENABLED = "false";
process.env.ALLOWED_SIGNUP_DOMAINS = "";
process.env.ADMIN_SIGNUP_DOMAINS = "";
// Passkeys at their default (off) for the same reason; a test that drives them turns them on on
// `config` and restores it.
process.env.PASSKEYS_ENABLED = "false";
// Force the rate-limit budgets, for the same reason as the line above. Two test files read
// WHICH limiter answered from the ceiling it advertises, so a `.env` tuning one would fail a correct
// app with the exact signature of a limiter collision. The GLOBAL budget is pinned HIGH, the one
// non-production number here: `server.handle` has no socket, so every request any file sends falls
// back to the client IP "unknown" and shares ONE bucket per process, which the suite would exhaust.
// The other three stay shipped-accurate, since nothing exhausts them through that key, and the
// limiter is exercised at a reachable budget in rateLimit.test.ts and rateLimitMetering.test.ts.
process.env.RATE_LIMIT_USER_PER_MIN = "1000000";
process.env.RATE_LIMIT_MCP_PER_MIN = "1200";
process.env.RATE_LIMIT_CREDENTIAL_MAX = "20";
process.env.RATE_LIMIT_CREDENTIAL_WINDOW_MINUTES = "5";
