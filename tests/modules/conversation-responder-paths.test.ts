import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { runAgentNudge } from "@/graph/nudge";
import { runAgentTurn } from "@/graph/runtime";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { handOverConversation } from "@/modules/conversations/handover";
import { reengageConversation } from "@/modules/conversations/reengage";
import { flushDebounceJob } from "@/modules/debounce/handler";
import { resolveArmConfig } from "@/modules/debounce/service";
import { resolveSttConfig } from "@/modules/stt/service";
import { resolveVisionConfig } from "@/modules/vision/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog } from "../utils/flowlog";

// Which agent answers a conversation on the four roads that run a turn, for every state an inbox and a
// conversation can be in, and which inbox each road goes by when the payload and the mirror name
// different ones. Agent A answers inbox 71, agent B inbox 72; nobody answers 73.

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

const INBOX = { A: 71, B: 72, none: 73 } as const;
const BOT = { A: 910, B: 920 } as const;
type Who = "A" | "B";
type InboxName = keyof typeof INBOX;

let tenantId = 0n;
let instanceId = 0n;
const agentId = {} as Record<Who, bigint>;
const inboxId = {} as Record<InboxName, bigint>;
let nextConv = 7100;

interface Holder {
  type: "User" | "AgentBot" | null;
  id: number | null;
}
const NOBODY: Holder = { type: null, id: null };

class WhoModel extends BaseChatModel {
  constructor(private readonly asked: string[]) {
    super({});
  }
  _llmType() {
    return "who";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const text = messages.map((m) => String(m.content)).join("\n");
    const who = /SOU O AGENTE ([AB])/.exec(text)?.[1] ?? "?";
    this.asked.push(who);
    const reply = `resposta de ${who}`;
    return { generations: [{ text: reply, message: new AIMessage(reply) }] };
  }
}

// What a road did: whose prompt reached the model, and which bot's token posted to the customer.
interface Seen {
  asked: string[];
  sent: string[];
}

function world(conv: number, inbox: InboxName, holder: Holder) {
  const seen: Seen = { asked: [], sent: [] };
  const live = { type: holder.type, id: holder.id };
  const page = {
    meta: {},
    payload: [
      {
        id: conv * 10,
        content: "oi, tem horário?",
        message_type: 0,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
      },
    ],
  };
  const makeClient = async (cfg: { botToken?: string }) => {
    const known: Record<string, unknown> = {
      getMessages: async () => page,
      getConversation: async () => ({
        id: conv,
        status: "pending",
        inbox_id: INBOX[inbox],
        meta: {
          assignee_type: live.type,
          assignee: live.id === null ? null : { id: live.id, name: "x" },
        },
      }),
      sendMessage: async () => {
        seen.sent.push(cfg.botToken ?? "admin");
        return { id: conv * 10 + 1 };
      },
      inboxAgentBotId: async () => undefined,
      transferToAgentBot: async (_c: number, bot: number) => {
        live.type = "AgentBot";
        live.id = bot;
        return true;
      },
    };
    return new Proxy(known, {
      get: (t, p) =>
        p === "then"
          ? undefined
          : (t[p as string] ??
            (async () => (String(p).startsWith("list") ? [] : {}))),
    }) as unknown as ChatwootClient;
  };
  const deps = {
    makeClient: makeClient as never,
    makeModel: () => new WhoModel(seen.asked),
    checkpointer: new MemorySaver(),
  };
  return { seen, deps };
}

async function seedConv(inbox: InboxName, holder: Holder, handedTo?: Who) {
  const number = nextConv++;
  const threadId = chatwootThreadId(tenantId, instanceId, number);
  const row = await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: number,
      inboxId: inboxId[inbox],
      status: "pending",
      threadId,
      assigneeType: holder.type,
      assigneeId: holder.id,
      lastInboundAt: new Date(),
      lastInboundMessageId: number * 10,
      lastEventAt: new Date(),
    },
    select: { id: true },
  });
  if (handedTo) {
    const done = await handOverConversation({
      tenantId,
      conversationDbId: row.id,
      fromAgentId: agentId.A,
      toAgentId: agentId[handedTo],
      messageIds: [],
      base: appDb,
    });
    expect(done.ok).toBe(true);
  }
  return { number, threadId, id: row.id };
}

type Conv = Awaited<ReturnType<typeof seedConv>>;

const ROADS = {
  async turn(conv: Conv, inbox: InboxName, w: ReturnType<typeof world>) {
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: conv.number * 10,
      content: "oi, tem horário?",
      message_type: "incoming",
      private: false,
      conversation: {
        id: conv.number,
        inbox_id: INBOX[inbox],
        status: "pending",
        meta: { assignee_type: null, assignee: null, sender: { id: 5 } },
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("the fixture is a valid event");
    await runAgentTurn({
      tenantId,
      instanceId,
      agentBotId: BOT.A,
      event: n,
      base: appDb,
      deps: w.deps,
    });
  },
  async flush(conv: Conv, _inbox: InboxName, w: ReturnType<typeof world>) {
    await flushDebounceJob({
      job: {
        id: BigInt(conv.number),
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: `debounce:${conv.threadId}`,
        payload: {
          threadId: conv.threadId,
          agentBotId: BOT.A,
          lastMessageId: conv.number * 10,
          messages: 1,
        },
        attempts: 1,
        claimSeq: 1,
        runAt: new Date(),
      } as never,
      base: appDb,
      deps: w.deps,
    });
  },
  async nudge(conv: Conv, _inbox: InboxName, w: ReturnType<typeof world>) {
    await runAgentNudge({
      tenantId,
      threadId: conv.threadId,
      nudge: { source: "followup", kind: "inactivity", data: {} } as never,
      ifNotOurs: "stop",
      base: appDb,
      deps: w.deps,
    });
  },
  async reengage(conv: Conv, _inbox: InboxName, w: ReturnType<typeof world>) {
    await reengageConversation(
      { tenantId, userId: null, role: "TENANT_ADMIN" },
      conv.id,
      w.deps,
      appDb,
    ).catch((err) => {
      if (!(err as { statusCode?: number }).statusCode) throw err;
    });
  },
};
type Road = keyof typeof ROADS;

// `payload` names another inbox than the mirrored one, which only the turn reads.
async function drive(
  road: Road,
  p: {
    inbox: InboxName;
    holder?: Holder;
    payload?: InboxName;
    handedTo?: Who;
  },
): Promise<string> {
  const conv = await seedConv(p.inbox, p.holder ?? NOBODY, p.handedTo);
  const w = world(conv.number, p.inbox, p.holder ?? NOBODY);
  await ROADS[road](conv, p.payload ?? p.inbox, w);
  const asked = [...new Set(w.seen.asked)].join("+") || "nobody";
  const sent = [...new Set(w.seen.sent)].join("+") || "nothing";
  return `${asked}/${sent}`;
}

describe.skipIf(!dbUp)("who answers a conversation, road by road", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "RP", slug: `responder-paths-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 71,
        baseUrl: "https://chat.responder.example",
        adminToken: encryptJson("admin"),
      })
    ).id;
    const key = await suDb.vaultEntry.create({
      data: { tenantId, name: "k", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const credentialRef = `vault:${key.id}`;
    for (const who of ["A", "B"] as const) {
      agentId[who] = (
        await suDb.agent.create({
          data: {
            tenantId,
            name: `Agente ${who}`,
            systemPrompt: `SOU O AGENTE ${who}`,
            modelConfig: {
              provider: "openai",
              model: "gpt-4o-mini",
              credentialRef,
            },
            settings: {
              debounce: { enabled: true, windowSeconds: who === "A" ? 11 : 22 },
              stt: {
                enabled: true,
                provider: "openai",
                credentialRef,
                language: who === "A" ? "pt" : "es",
              },
              vision: {
                enabled: true,
                provider: "openai",
                credentialRef,
                model: who === "A" ? "gpt-4o" : "gpt-4o-mini",
              },
            },
          },
        })
      ).id;
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agentId[who],
          chatwootAgentBotId: BOT[who],
          accessToken: encryptJson(`bot-${who}`),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `responder-${who}-${process.pid}`,
          name: `Agente ${who}`,
        },
      });
    }
    for (const name of ["A", "B", "none"] as const)
      inboxId[name] = (
        await suDb.inbox.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootInboxId: INBOX[name],
            name: `Caixa ${name}`,
            agentId: name === "none" ? null : agentId[name],
          },
        })
      ).id;
  });

  afterAll(async () => {
    if (tenantId) {
      await clearFlowLog(suDb, { tenantId });
      for (const table of [
        "scheduler_jobs",
        "chatwoot_webhook_deliveries",
        "audit_logs",
        "llm_usage",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
        "agents",
        "vault_entries",
        "chatwoot_instances",
      ])
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const setAgent = (data: { enabled?: boolean; mode?: string }) =>
    suDb.agent.update({ where: { id: agentId.A }, data });
  const bindInboxA = (to: bigint) =>
    suDb.inbox.update({ where: { id: inboxId.A }, data: { agentId: to } });

  // Each road reads "<whose prompt reached the model>/<whose bot posted>".
  const SILENT = "nobody/nothing";
  const everyRoad = (v: string) => ({
    turn: v,
    flush: v,
    nudge: v,
    reengage: v,
  });
  // The turn is not told who holds the conversation: the receiver's gate decided before it, and the
  // send reads it again.
  const turnOnly = { ...everyRoad(SILENT), turn: "A/nothing" };
  const states: Array<{
    name: string;
    at: Parameters<typeof drive>[1];
    arrange?: () => Promise<unknown>;
    want: Record<Road, string>;
  }> = [
    {
      name: "the inbox's agent answers",
      at: { inbox: "A" },
      want: everyRoad("A/bot-A"),
    },
    {
      name: "an inbox with no agent",
      at: { inbox: "none" },
      want: everyRoad(SILENT),
    },
    {
      name: "an agent switched off",
      at: { inbox: "A" },
      arrange: () => setAgent({ enabled: false }),
      want: everyRoad(SILENT),
    },
    {
      name: "an agent in observation",
      at: { inbox: "A" },
      arrange: () => setAgent({ mode: "monitoring" }),
      want: everyRoad(SILENT),
    },
    {
      name: "a person holds it",
      at: { inbox: "A", holder: { type: "User", id: 33 } },
      want: turnOnly,
    },
    {
      name: "a bot that is not ours holds it",
      at: { inbox: "A", holder: { type: "AgentBot", id: 999 } },
      want: turnOnly,
    },
    {
      name: "its own bot holds it",
      at: { inbox: "A", holder: { type: "AgentBot", id: BOT.A } },
      want: everyRoad("A/bot-A"),
    },
    {
      // The flush moves it to the inbox's agent first (src/modules/conversations/held.ts).
      name: "our other agent's bot holds it",
      at: { inbox: "A", holder: { type: "AgentBot", id: BOT.B } },
      want: { ...turnOnly, flush: "A/bot-A" },
    },
    {
      name: "our bot holds it on an inbox with no agent",
      at: { inbox: "none", holder: { type: "AgentBot", id: BOT.A } },
      want: everyRoad(SILENT),
    },
    {
      name: "the inbox was given to another agent",
      at: { inbox: "A" },
      arrange: () => bindInboxA(agentId.B),
      want: everyRoad("B/bot-B"),
    },
    {
      // A transfer the event already names and the mirror does not: the turn goes by the event, every
      // road that starts without one goes by the mirror.
      name: "the event names an inbox the mirror does not have yet",
      at: { inbox: "A", payload: "B" },
      want: { ...everyRoad("A/bot-A"), turn: "B/bot-B" },
    },
    {
      name: "the event names an inbox nobody answers and the mirror one somebody does",
      at: { inbox: "A", payload: "none" },
      want: { ...everyRoad("A/bot-A"), turn: SILENT },
    },
    ...[
      NOBODY,
      { type: "AgentBot" as const, id: BOT.A },
      { type: "AgentBot" as const, id: BOT.B },
    ].map((holder) => ({
      name: `handed to another agent, held by ${holder.id ?? "nobody"}`,
      at: { inbox: "A" as const, holder, handedTo: "B" as const },
      want: everyRoad("B/bot-B"),
    })),
    {
      // The handover was of the inbox the conversation is leaving.
      name: "handed to another agent, and the event names an inbox nobody answers",
      at: { inbox: "A", payload: "none", handedTo: "B" },
      want: { ...everyRoad("B/bot-B"), turn: SILENT },
    },
  ];

  test.each(states)("$name", async ({ at, arrange, want }) => {
    await arrange?.();
    try {
      const got = {} as Record<Road, string>;
      for (const road of Object.keys(ROADS) as Road[])
        got[road] = await drive(road, at);
      expect(got).toEqual(want);
    } finally {
      await setAgent({ enabled: true, mode: "production" });
      await bindInboxA(agentId.A);
    }
  });

  test("arming the debounce and reading media go by the inbox the event names", async () => {
    const first = await seedConv("A", NOBODY);
    const read = async (inbox: InboxName, conv = first) => {
      const arm = await resolveArmConfig({
        tenantId,
        instanceId,
        conversationId: conv.number,
        chatwootInboxId: INBOX[inbox],
        threadId: conv.threadId,
        mediaArriving: false,
        base: appDb,
      } as Parameters<typeof resolveArmConfig>[0]);
      const opts = { conversationId: conv.number } as object;
      const media = [tenantId, instanceId, INBOX[inbox], appDb, opts] as const;
      const stt = await resolveSttConfig(...media);
      const vision = await resolveVisionConfig(...media);
      return [arm?.windowSeconds, stt?.language, vision?.model];
    };
    expect(await read("A")).toEqual([11, "pt", "gpt-4o"]);
    expect(await read("B")).toEqual([22, "es", "gpt-4o-mini"]);
    expect(await read("none")).toEqual([undefined, undefined, undefined]);
    const handed = await seedConv("A", NOBODY, "B");
    expect(await read("A", handed)).toEqual([22, "es", "gpt-4o-mini"]);
    expect(await read("none", handed)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
