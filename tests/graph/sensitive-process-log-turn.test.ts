import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  BaseChatModel,
  type BindToolsInput,
} from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { runAgentNudge } from "@/graph/nudge";
import { runAgentTurn } from "@/graph/runtime";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { markedSensitive } from "@/graph/tools/sensitive";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { captureProcessLog } from "../utils/process-log";

// A reactive turn whose thread holds a sensitive tool's call and result, and whose provider then
// rejects the prompt quoting it back. Every line the process log wrote during the turn, and after it
// ended, is read as pino serialized it: none may carry the quoted value. The same turn without the
// mark is the control, and logs the provider's text whole.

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

const RESULT_PRIVATE = "PRONTUARIO-PRIVADO-41b7";
const REJECTION_MARK = "PROVEDOR-RECUSOU-a90e";

class QuotingRejectionModel extends BaseChatModel {
  calls = 0;
  constructor() {
    super({});
  }
  _llmType() {
    return "fake-quoting-rejection";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.calls += 1;
    const prompt = messages.map((m) => JSON.stringify(m.content)).join("\n");
    throw Object.assign(new Error(`${REJECTION_MARK}: ${prompt}`), {
      status: 400,
    });
  }
}

let tenantId = 0n;
let instanceId = 0n;
let contactId = 0n;
let inboxDbId = 0n;

const client = {
  sendMessage: async () => ({}),
  toggleTyping: async () => ({}),
  sendPrivateNote: async () => ({}),
} as unknown as ChatwootClient;

const textEvent = (convId: number): NormalizedChatwootEvent => ({
  event: "message_created",
  conversationId: convId,
  contactInboxId: null,
  inboxId: 7,
  status: "pending",
  assigneeType: null,
  assigneeId: null,
  assigneeName: null,
  message: {
    id: 1,
    content: "e o resultado?",
    messageType: "incoming",
    private: false,
    attachments: [],
  },
});

async function seedThread(
  saver: MemorySaver,
  convId: number,
  sensitive: boolean,
) {
  await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: "pending",
      assigneeType: null,
      contactId,
      inboxId: inboxDbId,
      threadId: chatwootThreadId(tenantId, instanceId, convId),
      lastEventAt: new Date(),
    },
  });
  const mark = <M extends BaseMessage>(m: M): M =>
    sensitive ? markedSensitive(m) : m;
  const graph = buildThreadStateGraph(saver);
  for (const m of [
    new HumanMessage("pode ver meu prontuário?"),
    mark(
      new AIMessage({
        content: "",
        tool_calls: [
          { name: "consultar_prontuario", args: { q: "eu" }, id: "p1" },
        ],
      }),
    ),
    mark(
      new ToolMessage({
        content: RESULT_PRIVATE,
        tool_call_id: "p1",
        name: "consultar_prontuario",
      }),
    ),
    new AIMessage("Encontrei, um momento."),
  ]) {
    await graph.updateState(
      {
        configurable: {
          thread_id: chatwootThreadId(tenantId, instanceId, convId),
        },
      },
      { messages: [m] },
      THREAD_STATE_NODE,
    );
  }
}

async function failedTurn(convId: number, sensitive: boolean) {
  const saver = new MemorySaver();
  await seedThread(saver, convId, sensitive);
  const model = new QuotingRejectionModel();
  const capture = captureProcessLog();
  try {
    await runAgentTurn({
      tenantId,
      instanceId,
      agentBotId: 11,
      event: textEvent(convId),
      base: appDb,
      deps: {
        makeModel: (() => model) as unknown as never,
        makeClient: async () => client,
        checkpointer: saver,
      },
    }).catch(() => undefined);
  } finally {
    capture.stop();
  }
  expect(model.calls).toBeGreaterThan(0);
  return capture.lines.join("");
}

describe.skipIf(!dbUp)(
  "the process log of a turn that read a sensitive result",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "SPL", slug: `spl-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 11,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const key = await suDb.vaultEntry.create({
        data: { tenantId, name: "key", secret: encryptJson("sk-x") },
        select: { id: true },
      });
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-5.4-mini",
            credentialRef: `vault:${key.id}`,
          },
          settings: { split: { enabled: false } },
        },
        select: { id: true },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: 11,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `spl-route-${process.pid}`,
          name: "Atendente",
        },
      });
      const inbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7,
          name: "Suporte",
          agentId: agent.id,
        },
        select: { id: true },
      });
      inboxDbId = inbox.id;
      const contact = await suDb.contact.create({
        data: {
          chatwootInstanceId: instanceId,
          tenantId,
          name: "Cliente",
          chatwootContactId: 1,
        },
      });
      contactId = contact.id;
    });

    afterAll(async () => {
      if (tenantId) {
        for (const table of [
          "execution_logs",
          "llm_usage",
          "conversations",
          "inboxes",
          "chatwoot_agent_bots",
          "agents",
          "contacts",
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

    test("a rejection quoting the replayed result leaves no text of it, and keeps the status", async () => {
      const log = await failedTurn(9601, true);
      expect(log).toContain('"status":400');
      expect(log).not.toContain(RESULT_PRIVATE);
      expect(log).not.toContain(REJECTION_MARK);
    });

    test("a follow-up on that thread whose rejection quotes the result leaves no text of it", async () => {
      const saver = new MemorySaver();
      await seedThread(saver, 9603, true);
      const model = new QuotingRejectionModel();
      const capture = captureProcessLog();
      try {
        await runAgentNudge({
          ifNotOurs: "note",
          tenantId,
          threadId: chatwootThreadId(tenantId, instanceId, 9603),
          nudge: { source: "followup", kind: "inactivity", step: 1 },
          base: appDb,
          deps: {
            makeModel: (() => model) as unknown as never,
            makeClient: async () => client,
            checkpointer: saver,
            persistUsage: async () => {},
          },
        }).catch(() => undefined);
      } finally {
        capture.stop();
      }
      expect(model.calls).toBeGreaterThan(0);
      const log = capture.lines.join("");
      expect(log).toContain('"status":400');
      expect(log).not.toContain(RESULT_PRIVATE);
      expect(log).not.toContain(REJECTION_MARK);
    });

    test("the same turn without the mark logs the provider's text", async () => {
      const log = await failedTurn(9602, false);
      expect(log).toContain(REJECTION_MARK);
      expect(log).toContain(RESULT_PRIVATE);
    });
  },
);
