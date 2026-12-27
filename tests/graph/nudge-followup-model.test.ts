import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { ResolvedModelConfig } from "@/graph/models";
import { runAgentNudge } from "@/graph/nudge";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { UsageReportingModel } from "../utils/scripted-models";

// The follow-up turns' own model (`settings.followUpModel`): the ladders' nudges
// generate on it, every other nudge keeps the agent's, and one that cannot run holds the step
// instead of running it on the agent's key.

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
let instanceId = 0n;

const CONV_OWN_MODEL = 2031;
const CONV_OWN_MODEL_OTHER_CALLER = 2032;
const CONV_NO_KEY = 2033;
const CONV_KEY_GONE = 2034;
const CONV_UNSET = 2035;
const CONV_BAD_ENDPOINT = 2036;
const CONV_OTHER_MODEL_EFFORT = 2037;
const CONV_SAME_MODEL_EFFORT = 2038;

function stub() {
  const messages: Array<[number, string]> = [];
  const client = {
    sendMessage: async (c: number, t: string) => {
      messages.push([c, t]);
      return {};
    },
    sendPrivateNote: async () => ({}),
    getConversationLabels: async () => [],
    setConversationLabels: async () => ({}),
    toggleStatus: async () => ({}),
    toggleTyping: async () => ({}),
    getMessages: async () => ({ payload: [] }),
    sendTemplate: async () => ({}),
  } as unknown as ChatwootClient;
  return { messages, makeClient: async () => client };
}

async function seedAgentOn(args: {
  name: string;
  agentKey: bigint;
  settings: Record<string, unknown>;
  chatwootInboxId: number;
  convId: number;
  reasoningEffort?: string;
}) {
  const agent = await suDb.agent.create({
    data: {
      tenantId,
      name: args.name,
      systemPrompt: "Você é prestativa.",
      modelConfig: {
        provider: "openai",
        model: "gpt-4o-mini",
        credentialRef: `vault:${args.agentKey}`,
        ...(args.reasoningEffort
          ? { reasoningEffort: args.reasoningEffort }
          : {}),
      },
      settings: args.settings as never,
    },
  });
  const inbox = await suDb.inbox.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootInboxId: args.chatwootInboxId,
      name: `Inbox ${args.chatwootInboxId}`,
      agentId: agent.id,
      channelType: "Channel::Whatsapp",
      provider: "whatsapp_cloud",
    },
  });
  await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      inboxId: inbox.id,
      chatwootConversationId: args.convId,
      status: "pending",
      assigneeType: null,
      threadId: `${tenantId}:${instanceId}:${args.convId}`,
      lastEventAt: new Date(),
      lastInboundAt: new Date(),
    },
  });
}

describe.skipIf(!dbUp)("runAgentNudge: the follow-up turns' own model", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "FUM", slug: `fum-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 12,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const key = async (name: string, secret: string) =>
      (
        await suDb.vaultEntry.create({
          data: { tenantId, name, secret: encryptJson(secret) },
          select: { id: true },
        })
      ).id;
    const agentKey = await key("agent-key", "sk-agent");
    const followUpKey = await key("followup-key", "sk-followup");

    const own = {
      followUpModel: {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        credentialRef: `vault:${followUpKey}`,
      },
      // On the agent's own vendor with no key of its own: it rides the agent's key, which only holds
      // while the fallback is still resolved against the agent's model, not the follow-up's.
      modelFallback: { provider: "openai", model: "gpt-4.1" },
    };
    await seedAgentOn({
      name: "Modelo próprio",
      agentKey,
      settings: own,
      chatwootInboxId: 81,
      convId: CONV_OWN_MODEL,
    });
    await seedAgentOn({
      name: "Modelo próprio, outro chamador",
      agentKey,
      settings: own,
      chatwootInboxId: 82,
      convId: CONV_OWN_MODEL_OTHER_CALLER,
    });
    // Another vendor named with no key of its own: the agent's key must not travel there.
    await seedAgentOn({
      name: "Sem chave",
      agentKey,
      settings: {
        followUpModel: { provider: "anthropic", model: "claude-haiku-5-5" },
      },
      chatwootInboxId: 83,
      convId: CONV_NO_KEY,
    });
    await seedAgentOn({
      name: "Chave apagada",
      agentKey,
      settings: {
        followUpModel: {
          provider: "anthropic",
          model: "claude-haiku-5-5",
          credentialRef: `vault:${followUpKey + 100_000n}`,
        },
      },
      chatwootInboxId: 84,
      convId: CONV_KEY_GONE,
    });
    // An endpoint config health reports as not a URL: no client can dial it, so it holds too.
    await seedAgentOn({
      name: "Endpoint inválido",
      agentKey,
      settings: {
        followUpModel: {
          provider: "openai-compatible",
          model: "qwen-3",
          credentialRef: `vault:${followUpKey}`,
          baseURL: "localhost:8080",
        },
      },
      chatwootInboxId: 86,
      convId: CONV_BAD_ENDPOINT,
    });
    // The agent's effort is tuned for its own model: another model of the same vendor may refuse it.
    for (const [name, model, convId, inbox] of [
      ["Esforço, outro modelo", "gpt-4.1-mini", CONV_OTHER_MODEL_EFFORT, 87],
      ["Esforço, mesmo modelo", "gpt-4o-mini", CONV_SAME_MODEL_EFFORT, 88],
    ] as const) {
      await seedAgentOn({
        name,
        agentKey,
        reasoningEffort: "none",
        settings: { followUpModel: { provider: "openai", model } },
        chatwootInboxId: inbox,
        convId,
      });
    }
    await seedAgentOn({
      name: "Sem override",
      agentKey,
      settings: {},
      chatwootInboxId: 85,
      convId: CONV_UNSET,
    });
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "llm_usage",
        "scheduler_jobs",
        "agent_threads",
        "conversations",
        "inboxes",
        "agents",
        "vault_entries",
        "chatwoot_instances",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const nudge = (convId: number, followUpModel: boolean) => {
    const s = stub();
    const built: ResolvedModelConfig[] = [];
    const rows: { node: string | null; model: string }[] = [];
    return {
      s,
      built,
      rows,
      run: () =>
        runAgentNudge({
          ifNotOurs: "note",
          tenantId,
          threadId: `${tenantId}:${instanceId}:${convId}`,
          nudge: { source: "followup", kind: "inactivity", step: 1 },
          followUpModel,
          base: appDb,
          deps: {
            makeModel: (mc: ResolvedModelConfig) => {
              built.push(mc);
              return new UsageReportingModel([
                "Oi! Ainda posso ajudar?",
              ]) as unknown as BaseChatModel;
            },
            makeClient: s.makeClient,
            checkpointer: new MemorySaver(),
            persistUsage: async (row: (typeof rows)[number]) => {
              rows.push(row);
            },
          } as never,
        }),
    };
  };

  test("a ladder's turn generates on the follow-up model and its own key, billed on it", async () => {
    const { s, built, rows, run } = nudge(CONV_OWN_MODEL, true);
    expect(await run()).toBe("messaged");
    expect(s.messages).toEqual([[CONV_OWN_MODEL, "Oi! Ainda posso ajudar?"]]);
    const primary = built.find((mc) => mc.provider === "anthropic");
    expect(primary?.model).toBe("claude-haiku-5-5");
    expect(primary?.apiKey).toBe("sk-followup");
    // Nothing was built on the agent's own model.
    expect(built.some((mc) => mc.model === "gpt-4o-mini")).toBe(false);
    // The agent's fallback still backs the turn, on the agent's key.
    const fallback = built.find((mc) => mc.model === "gpt-4.1");
    expect(fallback?.apiKey).toBe("sk-agent");
    expect(rows.map((r) => [r.node, r.model])).toEqual([
      ["nudge", "claude-haiku-5-5"],
    ]);
  });

  test("a nudge that is not a ladder's keeps the agent's model", async () => {
    const { built, rows, run } = nudge(CONV_OWN_MODEL_OTHER_CALLER, false);
    expect(await run()).toBe("messaged");
    expect(built.some((mc) => mc.provider === "anthropic")).toBe(false);
    const primary = built.find((mc) => mc.model === "gpt-4o-mini");
    expect(primary?.apiKey).toBe("sk-agent");
    expect(rows.map((r) => r.model)).toEqual(["gpt-4o-mini"]);
  });

  test("unset, a ladder's turn runs on the agent's model", async () => {
    const { built, run } = nudge(CONV_UNSET, true);
    expect(await run()).toBe("messaged");
    expect(built[0]?.provider).toBe("openai");
    expect(built[0]?.apiKey).toBe("sk-agent");
  });

  test("the agent's reasoning effort reaches only the agent's own model", async () => {
    const effortOf = async (convId: number) => {
      const { built, run } = nudge(convId, true);
      expect(await run()).toBe("messaged");
      return [built[0]?.model, built[0]?.reasoningEffort ?? null];
    };
    expect([
      await effortOf(CONV_OTHER_MODEL_EFFORT),
      await effortOf(CONV_SAME_MODEL_EFFORT),
    ]).toEqual([
      ["gpt-4.1-mini", null],
      ["gpt-4o-mini", "none"],
    ]);
  });

  test.each([
    ["another vendor with no key of its own", CONV_NO_KEY],
    ["its own key no longer resolves", CONV_KEY_GONE],
    ["its endpoint is not a URL", CONV_BAD_ENDPOINT],
  ])(
    "%s: the step is held, never run on the agent's key",
    async (_l, convId) => {
      const { s, built, run } = nudge(convId, true);
      expect(await run()).toBe("agent-unavailable");
      expect(built).toEqual([]);
      expect(s.messages).toEqual([]);
    },
  );
});
