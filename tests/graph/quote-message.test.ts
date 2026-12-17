import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import { buildAgentGraph } from "@/graph/graph";
import { runAgentTurn } from "@/graph/runtime";
import { buildNativeTools, type TurnState } from "@/graph/tools/native";
import {
  type ChatwootClient,
  createChatwootClient,
} from "@/modules/chatwoot/client";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import { deliverReply, SPLIT_DEFAULTS } from "@/modules/split/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The agent answers quoting a message of the conversation: the model names the message by its words
// (never an id), the reply's first balloon carries Chatwoot's `in_reply_to`, and the next turn reads
// its own quote the way it reads a customer's.

const REMINDER =
  "Lembrete: sua consulta é amanhã às 14h. Toque em Confirmar ou Remarcar.";

// A Chatwoot messages page, as `getMessages` returns it (integer message_type).
function row(
  id: number,
  content: string,
  type: 0 | 1 | 2 | 3,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    content,
    message_type: type,
    private: false,
    created_at: 1_765_000_000 + id,
    content_attributes: {},
    attachments: [],
    sender: { type: type === 0 ? "contact" : "agent_bot", id: 9 },
    ...extra,
  };
}

function turnState(): TurnState {
  return {
    resolveRequested: false,
    pendingAttachments: [],
    imagesInFlight: 0,
    documentsInFlight: 0,
    attachmentsSeq: 0,
  };
}

const CLOUD = {
  channelType: "Channel::Whatsapp",
  whatsappProvider: "whatsapp_cloud",
};

function byName(tools: StructuredToolInterface[], name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

// Pages keyed by conversation, so a text that lives only in another conversation is really there.
function pagesClient(pages: Record<number, unknown[]>) {
  const reads: number[] = [];
  const client = {
    getMessages: async (conversationId: number) => {
      reads.push(conversationId);
      return { payload: pages[conversationId] ?? [] };
    },
  } as unknown as ChatwootClient;
  return { client, reads };
}

async function call(
  tool: StructuredToolInterface,
  args: { text: string; occurrence?: number },
): Promise<ToolMessage> {
  return (await tool.invoke({
    type: "tool_call",
    id: "call_quote_1",
    name: "quote_message",
    args,
  })) as ToolMessage;
}

function infoLines(spy: ReturnType<typeof spyOn>): Record<string, unknown>[] {
  return spy.mock.calls
    .map((c: unknown[]) => c[0])
    .filter(
      (a: unknown): a is Record<string, unknown> =>
        typeof a === "object" && a !== null && "quoteSkipped" in a,
    );
}

describe("quote_message finds the message by its words", () => {
  test("two identical messages: occurrence 1 is the newest, 2 the one before", async () => {
    const { client } = pagesClient({
      42: [
        row(10, REMINDER, 3),
        row(11, "confirmar", 0),
        row(12, REMINDER, 1),
        // NOT candidates: a private note and a reaction carrying the same words, newer than both.
        row(13, REMINDER, 1, { private: true }),
        row(14, "  lembrete:   SUA consulta é amanhã  ", 0, {
          content_attributes: { is_reaction: true },
        }),
        row(15, "confirmar de novo", 0),
      ],
    });
    const state = turnState();
    const tool = byName(
      buildNativeTools({
        client,
        conversationId: 42,
        turnState: state,
        quoteChannel: CLOUD,
      }),
      "quote_message",
    );
    // Spaces and case are not what tells two messages apart.
    const first = await call(tool, {
      text: "lembrete:  SUA consulta é amanhã",
    });
    expect(state.quote?.messageId).toBe(12);
    expect(first.additional_kwargs.fazer_quote).toBe(REMINDER);
    const second = await call(tool, {
      text: "Lembrete: sua consulta é amanhã",
      occurrence: 2,
    });
    // The last call wins.
    expect(state.quote?.messageId).toBe(10);
    expect(second.additional_kwargs.fazer_quote).toBe(REMINDER);
    // Nothing was sent by the tool itself: it only reads.
    expect(Object.keys(client)).toEqual(["getMessages"]);
  });

  test("a text only another conversation has quotes nothing and leaves an info line", async () => {
    const { client, reads } = pagesClient({
      42: [row(11, "confirmar", 0)],
      43: [row(20, REMINDER, 3)],
    });
    const state = turnState();
    const info = spyOn(logger, "info");
    try {
      const out = await call(
        byName(
          buildNativeTools({
            client,
            conversationId: 42,
            turnState: state,
            quoteChannel: CLOUD,
          }),
          "quote_message",
        ),
        { text: "sua consulta é amanhã" },
      );
      expect(reads).toEqual([42]);
      expect(state.quote).toBeUndefined();
      expect(out.additional_kwargs.fazer_quote).toBeUndefined();
      expect(String(out.content)).toContain("without quoting");
      expect(infoLines(info)).toEqual([
        expect.objectContaining({ quoteSkipped: "no_match" }),
      ]);
    } finally {
      info.mockRestore();
    }
  });

  test("a channel that cannot quote quotes nothing, reads nothing and leaves an info line", async () => {
    const { client, reads } = pagesClient({ 42: [row(10, REMINDER, 3)] });
    const state = turnState();
    const info = spyOn(logger, "info");
    try {
      const out = await call(
        byName(
          buildNativeTools({
            client,
            conversationId: 42,
            turnState: state,
            quoteChannel: {
              channelType: "Channel::Whatsapp",
              whatsappProvider: "baileys",
            },
          }),
          "quote_message",
        ),
        { text: "sua consulta é amanhã" },
      );
      expect(reads).toEqual([]);
      expect(state.quote).toBeUndefined();
      expect(String(out.content)).toContain("without quoting");
      expect(infoLines(info)).toEqual([
        expect.objectContaining({ quoteSkipped: "channel" }),
      ]);
    } finally {
      info.mockRestore();
    }
  });
});

describe("the quote rides on the first balloon", () => {
  test("only the first message of a split reply carries in_reply_to", async () => {
    const sent: Array<{ content: string; inReplyTo?: number }> = [];
    const client = {
      sendMessage: async (
        _c: number,
        content: string,
        o?: { inReplyTo?: number },
      ) => {
        sent.push({ content, inReplyTo: o?.inReplyTo });
        return { id: 100 + sent.length };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    await deliverReply(
      client,
      1,
      "Para confirmar, toque no botão da mensagem acima.\n\nQualquer dúvida, estou aqui.",
      { ...SPLIT_DEFAULTS, enabled: true },
      async () => {},
      undefined,
      undefined,
      null,
      null,
      true,
      "k",
      null,
      12,
    );
    expect(sent).toEqual([
      {
        content: "Para confirmar, toque no botão da mensagem acima.",
        inReplyTo: 12,
      },
      { content: "Qualquer dúvida, estou aqui.", inReplyTo: undefined },
    ]);
  });

  test("the client puts it in content_attributes.in_reply_to, beside the send id", async () => {
    const bodies: Record<string, unknown>[] = [];
    const client = await createChatwootClient(
      {
        baseUrl: "https://chat.example.com",
        accountId: 5,
        adminToken: "A",
        botToken: "B",
      },
      {
        fetchImpl: (async (_u: string, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ id: 1 }), { status: 200 });
        }) as unknown as typeof fetch,
        assertSafe: async (u: string) => new URL(u),
      },
    );
    await client.sendMessage(7, "oi", { sendId: "s1", inReplyTo: 12 });
    await client.sendMessage(7, "oi", { sendId: "s2" });
    const attrs = bodies.map((b) => b.content_attributes as object);
    expect(attrs[0]).toMatchObject({ in_reply_to: 12 });
    expect(attrs[1]).not.toHaveProperty("in_reply_to");
  });
});

class RecordingModel {
  seen: BaseMessage[][] = [];
  constructor(private reply: () => AIMessage) {}
  async invoke(messages: BaseMessage[]): Promise<AIMessage> {
    this.seen.push(messages);
    return this.reply();
  }
  bindTools() {
    return { invoke: (m: BaseMessage[]) => this.invoke(m) };
  }
}

const text = (m: BaseMessage | undefined) =>
  typeof m?.content === "string" ? m.content : JSON.stringify(m?.content);

describe("the next round reads its own quote", () => {
  const SNIPPET = REMINDER;
  const history = () => [
    new HumanMessage("confirmar"),
    new AIMessage({
      content: "",
      id: "ai-call",
      tool_calls: [
        {
          id: "call_q",
          name: "quote_message",
          args: { text: "sua consulta" },
        },
      ],
    }),
    new ToolMessage({
      content: "ok",
      tool_call_id: "call_q",
      name: "quote_message",
      additional_kwargs: { fazer_quote: SNIPPET },
    }),
    new AIMessage({ content: "Toque em Confirmar, por favor.", id: "ai-r" }),
    new HumanMessage("pronto"),
    new AIMessage({ content: "Obrigado!", id: "ai-2" }),
    new HumanMessage("até"),
  ];

  test("its quoted reply is shown with the marker, the next one is not, and the thread keeps the words", async () => {
    const model = new RecordingModel(() => new AIMessage("ok"));
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
    });
    const out = await graph.invoke(
      { messages: history() },
      { configurable: { thread_id: "q" } },
    );
    const shown = (model.seen[0] ?? [])
      .filter((m) => m.getType() === "ai")
      .map(text);
    expect(shown).toEqual([
      "",
      `<em resposta a: "${SNIPPET}">\nToque em Confirmar, por favor.`,
      "Obrigado!",
    ]);
    const kept = (out.messages as BaseMessage[])
      .filter((m) => m.getType() === "ai")
      .map(text);
    expect(kept).toContain("Toque em Confirmar, por favor.");
    expect(kept.some((t) => t.includes("<em resposta a:"))).toBe(false);
  });
});

// The reactive turn, end to end, on a WhatsApp Cloud inbox.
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

describe.skipIf(!dbUp)("a reactive turn that quotes", () => {
  let tenantId = 0n;
  let instanceId = 0n;
  let inboxDbId = 0n;
  const REPLY = "Para confirmar, toque em Confirmar na mensagem acima.";

  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "QM", slug: `qm-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 9,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const llmKey = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é uma secretária prestativa.",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${llmKey.id}`,
        },
        settings: { split: { enabled: false } },
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `qm-route-${process.pid}`,
        name: "Atendente",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 7,
        name: "WhatsApp",
        channelType: "Channel::Whatsapp",
        provider: "whatsapp_cloud",
        agentId: agent.id,
      },
    });
    inboxDbId = inbox.id;
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "execution_logs",
        "llm_usage",
        "agent_threads",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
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

  const event = (
    conversationId: number,
    id: number,
    content: string,
  ): NormalizedChatwootEvent => ({
    event: "message_created",
    conversationId,
    inboxId: 7,
    status: "pending",
    assigneeType: null,
    assigneeId: null,
    assigneeName: null,
    contactInboxId: null,
    message: { id, content, messageType: "incoming", private: false },
  });

  test("the reply goes out quoting the reminder, the marker the model copies does not, and the next turn reads the quote", async () => {
    const convId = 76_201;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        inboxId: inboxDbId,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${convId}`,
        lastEventAt: new Date(),
      },
    });
    const page = [row(500, REMINDER, 3), row(501, "confirmar", 0)];
    const sent: Array<{ content: string; inReplyTo?: number }> = [];
    const client = {
      getMessages: async () => ({ payload: page }),
      sendMessage: async (
        _c: number,
        content: string,
        o?: { inReplyTo?: number },
      ) => {
        sent.push({ content, inReplyTo: o?.inReplyTo });
        return { id: 600 + sent.length };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    let round = 0;
    const model = new RecordingModel(() => {
      round += 1;
      if (round === 1)
        return new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "call_q",
              name: "quote_message",
              args: { text: "sua consulta é amanhã" },
            },
          ],
        });
      // The model imitates the marker it saw in the history: it never reaches the customer.
      if (round === 2)
        return new AIMessage(`<em resposta a: "${REMINDER}">\n${REPLY}`);
      return new AIMessage("Obrigado!");
    });
    const checkpointer = new MemorySaver();
    const run = (id: number, content: string) =>
      runAgentTurn({
        tenantId,
        instanceId,
        agentBotId: 9,
        event: event(convId, id, content),
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          makeClient: async () => client,
          checkpointer,
        },
      });
    expect(await run(501, "confirmar")).toBe("posted");
    expect(sent).toEqual([{ content: REPLY, inReplyTo: 500 }]);

    page.push(row(601, REPLY, 1), row(602, "pronto", 0));
    expect(await run(602, "pronto")).toBe("posted");
    expect(sent[1]).toEqual({ content: "Obrigado!", inReplyTo: undefined });
    const shown = (model.seen[2] ?? [])
      .filter((m) => m.getType() === "ai")
      .map(text)
      .filter((t) => t.length > 0);
    // ONE marker: the one the model copied is not stacked on the one the history renders.
    expect(shown).toEqual([`<em resposta a: "${REMINDER}">\n${REPLY}`]);
  });
});
