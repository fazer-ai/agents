import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { getAgent, updateAgent } from "@/modules/agents/service";
import { readGuardrailsConfig } from "@/modules/guardrails/settings";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsGet, agentSettingsSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

// The after-transfer notice as REST and MCP write and read it: the four values persist, the notice
// cannot be switched on with no text, and a write about something else leaves it alone.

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

const NOTICE = "Procure atendimento de emergência ou ligue 192.";

describe.skipIf(!dbUp)("the after-transfer notice through REST and MCP", () => {
  let tenantId = 0n;
  let seq = 0;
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
  const newAgent = async () =>
    (
      await suDb.agent.create({
        data: {
          tenantId,
          name: `Aviso ${++seq}`,
          systemPrompt: "p",
          modelConfig: { provider: "openai", model: "gpt-4o-mini" },
          settings: {
            guardrails: { enabled: true, input: { enabled: true } },
          },
        },
      })
    ).id;
  const stored = async (agentId: bigint) =>
    readGuardrailsConfig(
      (
        await suDb.agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        })
      ).settings,
    ).input.afterTransfer;

  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "Aviso", slug: `after-transfer-surf-${process.pid}` },
      })
    ).id;
  });

  afterAll(async () => {
    if (tenantId) {
      await suDb.agent.deleteMany({ where: { tenantId } }).catch(() => {});
      await suDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("REST: off with a 30 minute interval at first, then the four values, then off again", async () => {
    const agentId = await newAgent();
    expect(await stored(agentId)).toEqual({
      enabled: false,
      message: "",
      label: null,
      intervalMinutes: 30,
    });
    const before = (await getAgent(ctx(), agentId, appDb)).settings as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const write = (afterTransfer: Record<string, unknown>) =>
      updateAgent(
        ctx(),
        agentId,
        {
          settings: {
            ...before,
            guardrails: {
              ...before.guardrails,
              input: { ...before.guardrails?.input, afterTransfer },
            },
          },
        } as never,
        appDb,
      );
    await write({
      enabled: true,
      message: NOTICE,
      label: "atencao-urgente",
      intervalMinutes: 7,
    });
    expect(await stored(agentId)).toEqual({
      enabled: true,
      message: NOTICE,
      label: "atencao-urgente",
      intervalMinutes: 7,
    });
    await write({
      enabled: false,
      message: NOTICE,
      label: "atencao-urgente",
      intervalMinutes: 7,
    });
    expect((await stored(agentId)).enabled).toBe(false);
  });

  test("REST: switching it on with no text is refused, and it stays off", async () => {
    const agentId = await newAgent();
    let thrown: unknown;
    try {
      await updateAgent(
        ctx(),
        agentId,
        {
          settings: {
            guardrails: {
              enabled: true,
              input: {
                enabled: true,
                afterTransfer: { enabled: true, message: "" },
              },
            },
          },
        } as never,
        appDb,
      );
    } catch (e) {
      thrown = e;
    }
    expect((thrown as { statusCode?: number } | undefined)?.statusCode).toBe(
      422,
    );
    expect((thrown as Error).message).toContain(
      "guardrails.input.afterTransfer.message",
    );
    expect((await stored(agentId)).enabled).toBe(false);
  });

  test("REST: an interval out of range and a label too long are refused", async () => {
    const agentId = await newAgent();
    const refused = async (afterTransfer: Record<string, unknown>) => {
      try {
        await updateAgent(
          ctx(),
          agentId,
          {
            settings: {
              guardrails: {
                enabled: true,
                input: { enabled: true, afterTransfer },
              },
            },
          } as never,
          appDb,
        );
        return false;
      } catch {
        return true;
      }
    };
    expect(await refused({ intervalMinutes: 0 })).toBe(true);
    expect(await refused({ intervalMinutes: 1441 })).toBe(true);
    expect(await refused({ label: "x".repeat(65) })).toBe(true);
    expect(await refused({ intervalMinutes: 1440 })).toBe(false);
  });

  test("MCP: sets and reads the four values, then removes the label and switches it off", async () => {
    const agentId = await newAgent();
    const set = (afterTransfer: Record<string, unknown>) =>
      agentSettingsSet(
        principal(),
        {
          agent_id: String(agentId),
          dry_run: false,
          guardrails: { input: { afterTransfer } },
        } as never,
        { base: appDb },
      );
    const first = await set({
      enabled: true,
      message: "Ligue 192 agora.",
      label: "urgente-mcp",
      intervalMinutes: 9,
    });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const read = await agentSettingsGet(
      principal(),
      { agent_id: String(agentId) } as never,
      { base: appDb },
    );
    expect(JSON.stringify(read)).toContain("urgente-mcp");
    expect(JSON.stringify(read)).toContain("Ligue 192 agora.");
    expect(await stored(agentId)).toEqual({
      enabled: true,
      message: "Ligue 192 agora.",
      label: "urgente-mcp",
      intervalMinutes: 9,
    });
    const second = await set({ enabled: false, label: null });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    // A patch names what changes: the text and the interval are kept.
    expect(await stored(agentId)).toEqual({
      enabled: false,
      message: "Ligue 192 agora.",
      label: null,
      intervalMinutes: 9,
    });
  });

  test("MCP: switching it on with no text is refused in the preview as in the apply", async () => {
    const agentId = await newAgent();
    for (const dry_run of [undefined, false]) {
      const r = await agentSettingsSet(
        principal(),
        {
          agent_id: String(agentId),
          dry_run,
          guardrails: { input: { afterTransfer: { enabled: true } } },
        } as never,
        { base: appDb },
      );
      expect(r.ok, String(dry_run)).toBe(false);
      expect(JSON.stringify(r)).toContain("afterTransfer.message");
    }
    expect((await stored(agentId)).enabled).toBe(false);
    // With the text stored first, the switch alone is enough.
    await agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        dry_run: false,
        guardrails: { input: { afterTransfer: { message: NOTICE } } },
      } as never,
      { base: appDb },
    );
    const on = await agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        dry_run: false,
        guardrails: { input: { afterTransfer: { enabled: true } } },
      } as never,
      { base: appDb },
    );
    expect(on.ok, JSON.stringify(on)).toBe(true);
    expect(await stored(agentId)).toMatchObject({
      enabled: true,
      message: NOTICE,
    });
  });
});
