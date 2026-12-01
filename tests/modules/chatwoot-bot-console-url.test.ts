import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { AgentBotConfig, ChatwootClient } from "@/modules/chatwoot/client";
import {
  consoleAddress,
  ensureAgentBot,
  syncBotConsoleUrls,
} from "@/modules/chatwoot/provisioning";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The Chatwoot fork links a conversation to the console from the bot's `bot_config.console_url`,
// falling back to the origin of its `outgoing_url`, which a private webhook base makes unreachable
// from a browser. Every bot carries PUBLIC_URL there: written on create, merged on bind, and swept
// at boot for the bots that existed before.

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

const CONSOLE_URL = "https://console.example.com";

describe("the console address a bot may carry", () => {
  test("is PUBLIC_URL without its trailing slash, path prefix kept", () => {
    expect(consoleAddress("https://console.example.com/")).toBe(CONSOLE_URL);
    expect(consoleAddress("https://example.com/agents/")).toBe(
      "https://example.com/agents",
    );
  });

  test("is none on a loopback host, which is what an unset PUBLIC_URL defaults to", () => {
    for (const url of [
      "http://localhost:3000",
      "http://app.localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "http://localhost.:3000",
      "http://127.1:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:127.9.8.7]:3000",
      "not a url",
    ])
      expect(consoleAddress(url)).toBeNull();
  });

  test("keeps a host that only starts like a loopback address", () => {
    expect(consoleAddress("https://127.console.example.com")).toBe(
      "https://127.console.example.com",
    );
  });

  test("publishes the origin and path only, never credentials, query or fragment", () => {
    expect(
      consoleAddress("https://user:secret@example.com:8443/agents/?t=tok#x"),
    ).toBe("https://example.com:8443/agents");
  });

  test("is none for a scheme the panel cannot open", () => {
    expect(consoleAddress("ftp://console.example.com")).toBeNull();
    expect(consoleAddress("javascript:alert(1)")).toBeNull();
  });
});

let tenantId = 0n;
let instanceId = 0n;
// Bound to Chatwoot bot 60 in the suite setup, so every case below about a live bot runs on its own.
let agentId = 0n;
// Never bound: the case about creating a bot.
let newAgentId = 0n;

type Patch = { id: number; botConfig?: AgentBotConfig };

function liveClient(
  bots: Array<{ id: number; botConfig?: AgentBotConfig }>,
  opts: { refuse?: boolean } = {},
) {
  const patches: Patch[] = [];
  const client = {
    listAgentBots: async () => bots.map((b) => ({ name: "Vendas", ...b })),
    updateAgentBot: async (id: number, p: { botConfig?: AgentBotConfig }) => {
      if (opts.refuse) throw new Error("422 Unprocessable Entity");
      patches.push({ id, ...p });
      return {};
    },
    createAgentBot: async () => {
      throw new Error("an existing bot is never created again");
    },
  } as unknown as ChatwootClient;
  return { client, patches };
}

describe.skipIf(!dbUp)("the console's address on the Agent Bot", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Console URL", slug: `cw-console-url-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 1,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: { tenantId, name: "Vendas", systemPrompt: "x" },
    });
    agentId = agent.id;
    const fresh = await suDb.agent.create({
      data: { tenantId, name: "Suporte", systemPrompt: "x" },
    });
    newAgentId = fresh.id;
    const seedClient = {
      createAgentBot: async () => ({
        id: 60,
        access_token: "ACCESS_60",
        secret: "secret-60",
      }),
    } as unknown as ChatwootClient;
    await ensureAgentBot(tenantId, instanceId, agentId, "Vendas", seedClient, {
      base: appDb,
      consoleUrl: null,
    });
  });

  afterAll(async () => {
    if (!tenantId) return;
    for (const table of [
      "chatwoot_agent_bots",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
    ]) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
      );
    }
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
  });

  test("a new bot is created carrying PUBLIC_URL, not the webhook base Chatwoot calls", async () => {
    const created: Array<{ outgoingUrl: string; botConfig?: AgentBotConfig }> =
      [];
    const client = {
      createAgentBot: async (p: {
        outgoingUrl: string;
        botConfig?: AgentBotConfig;
      }) => {
        created.push(p);
        return { id: 61, access_token: "ACCESS_61", secret: "secret-61" };
      },
    } as unknown as ChatwootClient;
    await ensureAgentBot(tenantId, instanceId, newAgentId, "Suporte", client, {
      base: appDb,
      webhookBaseUrl: "http://10.40.10.20:3000",
      consoleUrl: CONSOLE_URL,
    });
    expect(created).toHaveLength(1);
    expect(created[0]?.outgoingUrl.startsWith("http://10.40.10.20:3000/")).toBe(
      true,
    );
    expect(created[0]?.botConfig).toEqual({ console_url: CONSOLE_URL });
  });

  test("a bound bot without the address gets it merged over the keys it already holds", async () => {
    const { client, patches } = liveClient([
      { id: 60, botConfig: { theme: "dark", console_url: "http://old" } },
    ]);
    const bot = await ensureAgentBot(
      tenantId,
      instanceId,
      agentId,
      "Vendas",
      client,
      { base: appDb, consoleUrl: CONSOLE_URL },
    );
    expect(bot.chatwootAgentBotId).toBe(60);
    expect(patches).toEqual([
      { id: 60, botConfig: { theme: "dark", console_url: CONSOLE_URL } },
    ]);
  });

  test("a bot that already carries the address is left alone", async () => {
    const { client, patches } = liveClient([
      { id: 60, botConfig: { console_url: CONSOLE_URL } },
    ]);
    await ensureAgentBot(tenantId, instanceId, agentId, "Vendas", client, {
      base: appDb,
      consoleUrl: CONSOLE_URL,
    });
    expect(patches).toEqual([]);
  });

  test("a bot whose bot_config Chatwoot did not show is not written over", async () => {
    const { client, patches } = liveClient([{ id: 60 }]);
    await ensureAgentBot(tenantId, instanceId, agentId, "Vendas", client, {
      base: appDb,
      consoleUrl: CONSOLE_URL,
    });
    expect(patches).toEqual([]);
  });

  test("a refused update does not fail the bind", async () => {
    const { client } = liveClient([{ id: 60, botConfig: {} }], {
      refuse: true,
    });
    const bot = await ensureAgentBot(
      tenantId,
      instanceId,
      agentId,
      "Vendas",
      client,
      { base: appDb, consoleUrl: CONSOLE_URL },
    );
    expect(bot.chatwootAgentBotId).toBe(60);
    expect(bot.accessToken).toBe("ACCESS_60");
  });

  test("with no address to give, a bind writes nothing and the sweep reads nothing", async () => {
    const { client, patches } = liveClient([{ id: 60, botConfig: {} }]);
    await ensureAgentBot(tenantId, instanceId, agentId, "Vendas", client, {
      base: appDb,
      consoleUrl: null,
    });
    let built = 0;
    await syncBotConsoleUrls(tenantId, {
      base: appDb,
      makeClient: async () => {
        built += 1;
        return client;
      },
      consoleUrl: null,
    });
    expect(patches).toEqual([]);
    expect(built).toBe(0);
  });

  test("the sweep writes only this tenant's stale bots, and an unreachable Chatwoot is skipped", async () => {
    const { client, patches } = liveClient([
      { id: 60, botConfig: {} },
      { id: 999, botConfig: {} },
    ]);
    await syncBotConsoleUrls(tenantId, {
      base: appDb,
      makeClient: async () => client,
      consoleUrl: CONSOLE_URL,
    });
    expect(patches).toEqual([
      { id: 60, botConfig: { console_url: CONSOLE_URL } },
    ]);

    await expect(
      syncBotConsoleUrls(tenantId, {
        base: appDb,
        makeClient: async () => {
          throw new Error("ECONNREFUSED");
        },
        consoleUrl: CONSOLE_URL,
      }),
    ).resolves.toBeUndefined();
  });

  test("the sweep leaves the bots of a disconnected account alone", async () => {
    // A soft disconnect keeps the bot rows, so the account is still in the table the sweep reads.
    const gone = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 2,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    const goneAgent = await suDb.agent.create({
      data: { tenantId, name: "Antigo", systemPrompt: "x" },
    });
    const seedClient = {
      createAgentBot: async () => ({
        id: 70,
        access_token: "ACCESS_70",
        secret: "secret-70",
      }),
    } as unknown as ChatwootClient;
    await ensureAgentBot(
      tenantId,
      gone.id,
      goneAgent.id,
      "Antigo",
      seedClient,
      {
        base: appDb,
        consoleUrl: null,
      },
    );
    await suDb.chatwootInstance.update({
      where: { id: gone.id },
      data: { disconnectedAt: new Date() },
    });

    const accounts: number[] = [];
    const { client, patches } = liveClient([
      { id: 60, botConfig: {} },
      { id: 70, botConfig: {} },
    ]);
    await syncBotConsoleUrls(tenantId, {
      base: appDb,
      makeClient: async (cfg) => {
        accounts.push(cfg.accountId);
        return client;
      },
      consoleUrl: CONSOLE_URL,
    });
    expect(accounts).toEqual([1]);
    expect(patches).toEqual([
      { id: 60, botConfig: { console_url: CONSOLE_URL } },
    ]);
  });
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.$disconnect();
  await appDb.$disconnect();
});
