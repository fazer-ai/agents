import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import {
  cloneAgent,
  createAgent,
  getAgent,
  InvalidSettingsValueError,
  updateAgent,
} from "@/modules/agents/service";
import { BEHAVIOR_PATCH_SHAPE } from "@/modules/agents/settings-schema";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsGet, agentSettingsSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

// `kanban.requireBasis` through the two transports that are not the console: REST, which replaces
// the settings bag, and MCP, which merges into the stored block. A value written through one is the
// value the other reads, the funnel guidance beside it survives, and a value that is not a boolean
// is refused by both and leaves the stored one standing. It travels with the agent: an export, the
// import of that file and a clone carry it.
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
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

type Kanban = { instructions?: unknown; requireBasis?: unknown } | undefined;

describe.skipIf(!dbUp)("kanban.requireBasis over REST and MCP", () => {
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

  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Basis2055", slug: `basis2055-${process.pid}` },
    });
    tenantId = t.id;
  });

  afterAll(async () => {
    if (tenantId) {
      await suDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  const newAgent = async (name: string, kanban?: Record<string, unknown>) => {
    const a = await createAgent(ctx(), { name }, appDb);
    if (kanban)
      await updateAgent(ctx(), BigInt(a.id), { settings: { kanban } }, appDb);
    return a.id;
  };
  const overRest = async (id: string): Promise<Kanban> =>
    ((await getAgent(ctx(), BigInt(id), appDb)).settings as { kanban?: Kanban })
      ?.kanban;
  const overMcp = async (id: string): Promise<Kanban> => {
    const r = await agentSettingsGet(
      principal(),
      { agent_id: id },
      { base: appDb },
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
    return (r.data as { settings: { kanban?: Kanban } }).settings.kanban;
  };
  const setOverMcp = (id: string, kanban: Record<string, unknown>) =>
    agentSettingsSet(
      principal(),
      { agent_id: id, dry_run: false, kanban } as never,
      { base: appDb },
    );

  test("a new agent reads off on both, MCP naming the default", async () => {
    const id = await newAgent("fresh");
    expect((await overRest(id))?.requireBasis ?? false).toBe(false);
    expect((await overMcp(id))?.requireBasis).toBe(false);
  });

  test("written over REST, on and then off, it is what MCP reads", async () => {
    const id = await newAgent("rest", {
      instructions: "keep the card up to date",
    });
    for (const value of [true, false]) {
      await updateAgent(
        ctx(),
        BigInt(id),
        {
          settings: {
            kanban: {
              instructions: "keep the card up to date",
              requireBasis: value,
            },
          },
        },
        appDb,
      );
      expect((await overRest(id))?.requireBasis).toBe(value);
      expect(await overMcp(id)).toEqual({
        instructions: "keep the card up to date",
        requireBasis: value,
      });
    }
  });

  test("written over MCP, it is what REST reads, and each key of the block is patched alone", async () => {
    const id = await newAgent("mcp", {
      instructions: "keep the card up to date",
    });
    expect((await setOverMcp(id, { requireBasis: true })).ok).toBe(true);
    for (const read of [overRest, overMcp])
      expect(await read(id)).toEqual({
        instructions: "keep the card up to date",
        requireBasis: true,
      });
    expect(
      (await setOverMcp(id, { instructions: "move only after payment" })).ok,
    ).toBe(true);
    for (const read of [overRest, overMcp])
      expect(await read(id)).toEqual({
        instructions: "move only after payment",
        requireBasis: true,
      });
    expect((await setOverMcp(id, { requireBasis: false })).ok).toBe(true);
    for (const read of [overRest, overMcp])
      expect(await read(id)).toEqual({
        instructions: "move only after payment",
        requireBasis: false,
      });
  });

  test("a value that is not a boolean is refused by both, and the stored one stands", async () => {
    const id = await newAgent("refused", { requireBasis: true });
    for (const bad of ["sim", "true", 1, null]) {
      let rest: unknown = "saved";
      try {
        await updateAgent(
          ctx(),
          BigInt(id),
          { settings: { kanban: { requireBasis: bad } } },
          appDb,
        );
      } catch (err) {
        rest = err;
      }
      expect(rest).toBeInstanceOf(InvalidSettingsValueError);
      expect((rest as InvalidSettingsValueError).message).toContain(
        "kanban.requireBasis",
      );
      // The MCP server parses a call's arguments against this shape before the write runs, so the
      // refusal is the shape's.
      const mcp = BEHAVIOR_PATCH_SHAPE.kanban.safeParse({ requireBasis: bad });
      expect(mcp.success).toBe(false);
      expect(mcp.error?.issues.map((i) => i.path.join("."))).toEqual([
        "requireBasis",
      ]);
      expect((await overRest(id))?.requireBasis).toBe(true);
      expect((await overMcp(id))?.requireBasis).toBe(true);
    }
  });

  const TRAVELS = {
    instructions: "keep the card up to date",
    requireBasis: true,
  };

  test("an agent that has it on keeps it in its export, in the import of that file and in a clone", async () => {
    const id = await newAgent("travels", TRAVELS);
    const file = await exportAgent(ctx(), BigInt(id), appDb);
    expect((file.agent.settings as { kanban?: Kanban }).kanban).toEqual(
      TRAVELS,
    );
    // The file as an operator downloads and uploads it: through JSON.
    const imported = await importAgent(
      ctx(),
      JSON.parse(JSON.stringify(file)),
      appDb,
    );
    expect(imported.warnings).toEqual([]);
    expect(imported.agent.id).not.toBe(id);
    const clone = await cloneAgent(ctx(), BigInt(id), undefined, appDb);
    for (const copy of [imported.agent.id, clone.id])
      for (const read of [overRest, overMcp])
        expect(await read(copy)).toEqual(TRAVELS);
  });

  test("an import whose value is not a boolean reads off, keeps the guidance and names the dropped key", async () => {
    const id = await newAgent("edited-file", TRAVELS);
    const file = JSON.parse(
      JSON.stringify(await exportAgent(ctx(), BigInt(id), appDb)),
    );
    file.agent.settings.kanban.requireBasis = "sim";
    const imported = await importAgent(ctx(), file, appDb);
    expect(imported.warnings).toEqual([
      {
        code: "settingsValueDropped",
        params: { field: "kanban.requireBasis" },
      },
    ]);
    expect(await overRest(imported.agent.id)).toEqual({
      instructions: TRAVELS.instructions,
    });
    expect((await overMcp(imported.agent.id))?.requireBasis).toBe(false);
  });
});

// What an MCP client is shown for the block: the key is published, as an optional boolean.
test("the kanban block MCP publishes declares requireBasis as a boolean", () => {
  const block = toJsonSchema(BEHAVIOR_PATCH_SHAPE.kanban) as {
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
  expect(block.properties?.requireBasis?.type).toBe("boolean");
  expect(block.required ?? []).not.toContain("requireBasis");
});
