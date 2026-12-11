import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { createAgent } from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { dbProbeFailed } from "@/tests/db-gate";

// The closed handoff list names teams and agents by the source deployment's ids, under an instance
// id that may match an unrelated account where the bundle lands, so an import clears it.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
const ctx = (): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

describe.skipIf(!dbUp)("importing an agent with handoff destinations", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "DESTIMPORT", slug: `dest-import-${process.pid}` },
      })
    ).id;
  });

  afterAll(async () => {
    if (dbUp && tenantId) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM agents WHERE tenant_id = ${tenantId}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("the list is cleared with its account, the rest of the block stays, and it says so", async () => {
    const source = await createAgent(ctx(), { name: "source" }, appDb);
    const exp = await exportAgent(ctx(), BigInt(source.id), appDb);
    const { agent, warnings } = await importAgent(
      ctx(),
      {
        ...exp,
        agent: {
          ...exp.agent,
          name: "imported",
          settings: {
            ...exp.agent.settings,
            handoff: {
              mode: "agent_choice",
              destinationsInstanceId: 1,
              instructions: "Billing questions go to the finance team.",
              destinations: [
                { kind: "team", id: 11, name: "Sales", isDefault: true },
              ],
            },
          },
        },
      },
      appDb,
    );
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const handoff = (row.settings as Record<string, Record<string, unknown>>)
      .handoff;
    expect([
      handoff?.destinations,
      handoff?.destinationsInstanceId,
      handoff?.instructions,
    ]).toEqual([[], null, "Billing questions go to the finance team."]);
    expect(warnings.some((x) => x.code === "handoffDestinationsCleared")).toBe(
      true,
    );
  });
});
