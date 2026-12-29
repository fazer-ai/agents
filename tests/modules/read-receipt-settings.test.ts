import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import {
  READ_RECEIPT_MODES,
  readReadReceiptConfig,
} from "@/modules/read-receipt/settings";
import { dbProbeFailed } from "@/tests/db-gate";

// `readReceipt.mode`: the reader's default, and the two transports that are not the console, REST and
// MCP. A mode written through one is the one the other reads, a value outside the list is refused by
// both, and an export, the import of that file and a clone carry it.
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

test("a bag with no mode, or one nobody can read, is today's behaviour", () => {
  for (const bag of [
    undefined,
    null,
    {},
    { readReceipt: null },
    { readReceipt: "never" },
    { readReceipt: { mode: "sometimes" } },
  ])
    expect(readReadReceiptConfig(bag)).toEqual({ mode: "on_read" });
  for (const mode of READ_RECEIPT_MODES)
    expect(readReadReceiptConfig({ readReceipt: { mode } })).toEqual({ mode });
});

describe.skipIf(!dbUp)("readReceipt over REST and MCP", () => {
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
      data: { name: "Receipt", slug: `receipt-${process.pid}` },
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

  const newAgent = async (name: string) =>
    (await createAgent(ctx(), { name }, appDb)).id;
  const setOverRest = (id: string, mode: unknown) =>
    updateAgent(
      ctx(),
      BigInt(id),
      { settings: { readReceipt: { mode } } },
      appDb,
    );
  const overRest = async (id: string) =>
    (
      (await getAgent(ctx(), BigInt(id), appDb)).settings as {
        readReceipt?: unknown;
      }
    ).readReceipt;
  const setOverMcp = (id: string, mode: string) =>
    agentSettingsSet(
      principal(),
      { agent_id: id, dry_run: false, readReceipt: { mode } } as never,
      { base: appDb },
    );
  const overMcp = async (id: string) => {
    const r = await agentSettingsGet(
      principal(),
      { agent_id: id },
      { base: appDb },
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
    return (r.data as { settings: { readReceipt?: unknown } }).settings
      .readReceipt;
  };

  test("a new agent stores nothing, and MCP names the default", async () => {
    const id = await newAgent("fresh");
    expect(await overRest(id)).toBeUndefined();
    expect(await overMcp(id)).toEqual({ mode: "on_read" });
  });

  test("each mode written through one transport is what the other reads", async () => {
    const id = await newAgent("both");
    for (const mode of READ_RECEIPT_MODES) {
      await setOverRest(id, mode);
      expect(await overMcp(id)).toEqual({ mode });
    }
    for (const mode of READ_RECEIPT_MODES) {
      expect((await setOverMcp(id, mode)).ok).toBe(true);
      expect(await overRest(id)).toEqual({ mode });
    }
  });

  test("a value outside the list is refused by both, and the stored one stands", async () => {
    const id = await newAgent("refused");
    await setOverRest(id, "never");
    for (const bad of ["always", "", true, null]) {
      const rest = await setOverRest(id, bad).then(
        () => "saved",
        (err: unknown) => err,
      );
      expect(rest).toBeInstanceOf(InvalidSettingsValueError);
      expect((rest as InvalidSettingsValueError).message).toContain(
        "readReceipt.mode",
      );
      // The MCP server parses a call's arguments against this shape before the write runs.
      expect(
        BEHAVIOR_PATCH_SHAPE.readReceipt.safeParse({ mode: bad }).success,
      ).toBe(false);
      expect(await overRest(id)).toEqual({ mode: "never" });
    }
  });

  test("the export, the import of that file and a clone carry it", async () => {
    const id = await newAgent("travels");
    await setOverRest(id, "on_typing");
    const file = await exportAgent(ctx(), BigInt(id), appDb);
    const imported = await importAgent(
      ctx(),
      { ...file, agent: { ...file.agent, name: "imported" } },
      appDb,
    );
    const clone = await cloneAgent(ctx(), BigInt(id), undefined, appDb);
    for (const copy of [imported.agent.id, clone.id])
      expect(await overRest(copy)).toEqual({ mode: "on_typing" });
  });
});
