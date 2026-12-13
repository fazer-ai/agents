import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { createAgent } from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

// The account a closed handoff list was picked in means nothing once the list is empty, and a later
// list saved without naming one must not inherit it: neither from a bundle that carried an emptied
// list (fazer-ai/agents#2004) nor from an MCP write that cleared the list.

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

const LIST = [{ kind: "team", id: 11, name: "Sales", isDefault: true }];

describe.skipIf(!dbUp)(
  "an emptied handoff list leaves no account behind",
  () => {
    let tenantId = 0n;
    const ctx = (): TenantContext => ({
      tenantId,
      userId: null,
      role: "TENANT_ADMIN",
    });
    const principal = (): VerifiedToken => ({
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    });
    const setHandoff = (agentId: bigint, handoff: Record<string, unknown>) =>
      agentSettingsSet(
        principal(),
        { agent_id: String(agentId), dry_run: false, handoff } as never,
        { base: appDb },
      );
    const storedHandoff = async (agentId: bigint) =>
      (
        (
          await suDb.agent.findFirstOrThrow({
            where: { id: agentId },
            select: { settings: true },
          })
        ).settings as Record<string, Record<string, unknown>>
      ).handoff;

    beforeAll(async () => {
      tenantId = (
        await suDb.tenant.create({
          data: { name: "DESTLEFT", slug: `dest-leftover-${process.pid}` },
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

    test("an MCP clear of the list drops its account in the same write", async () => {
      const agent = await createAgent(ctx(), { name: "mcp-clear" }, appDb);
      const id = BigInt(agent.id);
      const saved = await setHandoff(id, {
        mode: "agent_choice",
        destinationsInstanceId: 5,
        destinations: LIST,
      });
      expect(saved.ok).toBe(true);
      const cleared = await setHandoff(id, { destinations: [] });
      expect(cleared.ok).toBe(true);
      const h = await storedHandoff(id);
      expect([h?.destinations, h?.destinationsInstanceId ?? null]).toEqual([
        [],
        null,
      ]);
      // So a later list has to name its account again, instead of applying in the old one.
      const relisted = await setHandoff(id, { destinations: LIST });
      expect(relisted.ok).toBe(false);
      expect(JSON.stringify(relisted)).toContain(
        "handoff.destinationsInstanceId",
      );
    });

    test("an import strips the account of an empty list, without the cleared warning", async () => {
      const source = await createAgent(ctx(), { name: "source" }, appDb);
      const exp = await exportAgent(ctx(), BigInt(source.id), appDb);
      const { agent, warnings } = await importAgent(
        ctx(),
        {
          ...exp,
          agent: {
            ...exp.agent,
            name: "imported-empty",
            settings: {
              ...exp.agent.settings,
              handoff: {
                mode: "agent_choice",
                destinationsInstanceId: 7,
                instructions: "Billing questions go to the finance team.",
                destinations: [],
              },
            },
          },
        },
        appDb,
      );
      const id = BigInt(agent.id);
      const h = await storedHandoff(id);
      expect([
        h?.destinations,
        h?.destinationsInstanceId ?? null,
        h?.instructions,
      ]).toEqual([[], null, "Billing questions go to the finance team."]);
      expect(
        warnings.some((x) => x.code === "handoffDestinationsCleared"),
      ).toBe(false);
      const relisted = await setHandoff(id, { destinations: LIST });
      expect(relisted.ok).toBe(false);
      expect(JSON.stringify(relisted)).toContain(
        "handoff.destinationsInstanceId",
      );
    });

    test("the reported path: list with account, MCP clear, export, import, list without account", async () => {
      const source = await createAgent(ctx(), { name: "reported" }, appDb);
      const sid = BigInt(source.id);
      expect(
        (
          await setHandoff(sid, {
            mode: "agent_choice",
            destinationsInstanceId: 5,
            destinations: LIST,
          })
        ).ok,
      ).toBe(true);
      expect((await setHandoff(sid, { destinations: [] })).ok).toBe(true);
      const exp = await exportAgent(ctx(), sid, appDb);
      const { agent } = await importAgent(
        ctx(),
        { ...exp, agent: { ...exp.agent, name: "reported-imported" } },
        appDb,
      );
      const id = BigInt(agent.id);
      const relisted = await setHandoff(id, { destinations: LIST });
      expect(relisted.ok).toBe(false);
      const h = await storedHandoff(id);
      expect([h?.destinations, h?.destinationsInstanceId ?? null]).toEqual([
        [],
        null,
      ]);
    });
  },
);
