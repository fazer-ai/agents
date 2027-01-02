import { afterAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { framesOf } from "@/api/lib/error-frames";
import { callersOf, keepCallers } from "@/lib/error-callers";
import { runWithinBudgetOn, SCOPED_TX_OPTIONS } from "@/lib/tenancy";
import { dbProbeFailed } from "@/tests/db-gate";

describe("keepCallers", () => {
  test("the first catch wins and the error's own stack stays as it was", () => {
    const error = new Error("x");
    const { stack } = error;
    keepCallers(error);
    const first = callersOf(error);
    keepCallers(error);
    expect(first).toBeInstanceOf(Error);
    expect(callersOf(error)).toBe(first);
    expect(error.stack).toBe(stack);
  });

  test("a value that is no error is left alone", () => {
    expect(() => keepCallers("x")).not.toThrow();
    expect(() => keepCallers(undefined)).not.toThrow();
  });
});

const url = process.env.TEST_APP_DATABASE_URL;
const db = url
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
  : null;
const dbUp = db
  ? await db.$queryRaw`SELECT 1`.then(() => true, dbProbeFailed)
  : false;

describe.skipIf(!dbUp)("a query that fails in a transaction", () => {
  afterAll(() => db?.$disconnect());

  test("has the app's code among its calls, which its own stack does not", async () => {
    async function asksTheDatabase() {
      await runWithinBudgetOn(
        db as PrismaClient,
        SCOPED_TX_OPTIONS,
        (tx) => tx.$queryRaw`SELECT 1 / 0`,
      );
    }
    const error = (await asksTheDatabase().catch((e: unknown) => e)) as Error;
    expect(error.stack).not.toContain("asksTheDatabase");
    expect(callersOf(error)?.stack).toContain("asksTheDatabase");
    const ours = framesOf(error).filter((frame) => frame.in_app);
    expect(ours.map((frame) => frame.function)).toContain(
      "async runWithinBudgetOn",
    );
  });
});
