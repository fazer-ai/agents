import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { chatwootConversationActions } from "@/modules/proactive-messages/chatwoot-channel";
import type { TapDeps } from "@/modules/proactive-messages/tap";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// A tap on a proactive message's option through the Agent Bot webhook, the road a real tap takes: the
// fixed action answers before any model, whoever holds the conversation, and everything else (a typed
// title, a tap past the window, an option left to the agent) reaches the agent's turn.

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

const INBOX = 4401;
const OUR_BOT = 44;
const SUCCESS = "Consulta confirmada!";
const FAILURE = "Não consegui confirmar.";

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let inboxDbId = 0n;
let integrationId = 0n;
let seq = 0;

// A model that remembers every prompt it was asked, and answers.
class RecordingModel extends BaseChatModel {
  prompts: BaseMessage[][] = [];
  _llmType() {
    return "fake-recording";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.prompts.push(messages);
    return {
      generations: [{ text: "Certo!", message: new AIMessage("Certo!") }],
    };
  }
}

// The Chatwoot account as the customer and the team see it.
// The conversation as Chatwoot answers it live: who holds it now.
function fakeChatwoot(live: { heldByPerson?: boolean } = {}) {
  const state = {
    sent: [] as string[],
    teams: [] as number[],
    statuses: [] as string[],
  };
  let nextId = 900_000;
  const client = {
    sendMessage: async (
      _conv: number,
      content: string,
      opts?: { private?: boolean },
    ) => {
      if (!opts?.private) state.sent.push(content);
      return { id: ++nextId };
    },
    sendPrivateNote: async () => ({ id: ++nextId }),
    toggleTyping: async () => ({}),
    markRead: async () => ({}),
    getMessages: async () => ({ payload: [] }),
    getConversationLabels: async () => [],
    setConversationLabels: async () => ({}),
    assignTeam: async (_conv: number, team: number) => {
      state.teams.push(team);
      return {};
    },
    toggleStatus: async (_conv: number, status: string) => {
      state.statuses.push(status);
      return {};
    },
    getConversation: async (conv: number) => ({
      id: conv,
      status: "open",
      meta: live.heldByPerson
        ? { assignee_type: "User", assignee: { id: 12, name: "Bia" } }
        : { assignee_type: null, assignee: null },
    }),
  };
  return {
    state,
    makeClient: (async () => client as unknown as ChatwootClient) as never,
  };
}

async function seedDispatch(answerUntil: Date) {
  const n = ++seq;
  const convId = 44_000 + n;
  const templateMessageId = 440_000 + n * 10;
  const def = await suDb.proactiveMessageDefinition.create({
    data: {
      tenantId,
      agentId,
      key: `lembrete-wh-${process.pid}-${n}`,
      name: "Lembrete de consulta",
      inboxId: inboxDbId,
      template: {
        name: "lembrete",
        language: "pt_BR",
        category: "UTILITY",
        bodyFields: ["name"],
        headerFields: [],
        buttonFields: [],
      },
      options: [
        {
          index: 0,
          text: "Confirmar",
          behavior: {
            type: "action",
            tool: { kind: "http", id: "1" },
            args: { id: "{{data.appointment_id}}" },
            handoffTeamId: 3,
            labels: [],
            resolve: false,
            reply: { success: SUCCESS, failure: FAILURE, field: null },
          },
        },
        { index: 1, text: "Remarcar", behavior: { type: "agent" } },
      ],
    },
  });
  const delivery = await suDb.inboundDelivery.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      dedupeKey: `proactive:wh-${process.pid}-${n}`,
      payload: {
        kind: "proactive_message",
        phone: "+5521999990000",
        data: { appointment_id: 77, name: "Ana" },
      },
      status: "PROCESSED",
    },
  });
  await suDb.proactiveDispatch.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      definitionId: def.id,
      definitionKey: def.key,
      eventId: `wh-${process.pid}-${n}`,
      inboundDeliveryId: delivery.id,
      status: "sent",
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      chatwootMessageId: templateMessageId,
      sentAt: new Date(Date.now() - 3_600_000),
      answerUntil,
    },
  });
  return { convId, templateMessageId };
}

// The customer's message through the webhook, tapped or typed, with the conversation held by the bot
// or by a person.
async function customerSends(p: {
  convId: number;
  text: string;
  tapOn?: number;
  heldByPerson?: boolean;
  // A recovery's pass, as the ledger hands it back.
  owesMemoryOnly?: boolean;
  tapDeps?: Partial<TapDeps>;
  runTool?: TapDeps["runTool"];
}) {
  const id = 450_000 + ++seq;
  const n = normalizeChatwootEvent({
    event: "message_created",
    id,
    created_at: Math.floor(Date.now() / 1000),
    content: p.text,
    message_type: "incoming",
    private: false,
    ...(p.tapOn !== undefined
      ? {
          content_attributes: {
            in_reply_to: p.tapOn,
            button_reply: {
              type: "template_button",
              id: p.text,
              title: p.text,
            },
          },
        }
      : {}),
    conversation: {
      id: p.convId,
      inbox_id: INBOX,
      status: p.heldByPerson ? "open" : "pending",
      contact_inbox: { id: 46_000 + p.convId },
      meta: p.heldByPerson
        ? {
            assignee_type: "User",
            assignee: { id: 12, name: "Bia" },
            sender: { id: 31, name: "Ana" },
          }
        : {
            assignee_type: null,
            assignee: null,
            sender: { id: 31, name: "Ana" },
          },
      channel: "Channel::Whatsapp",
      last_activity_at: Math.floor(Date.now() / 1000),
    },
  });
  if (!n) throw new Error("unreachable: the fixture event is valid");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `tap-wh-${process.pid}-${id}`,
      event: "message_created",
      status: "PENDING",
    },
    select: { id: true },
  });
  const chatwoot = fakeChatwoot({ heldByPerson: p.heldByPerson });
  const model = new RecordingModel({});
  let modelsAsked = 0;
  const toolCalls: Array<Record<string, unknown>> = [];
  const runTool: TapDeps["runTool"] = async (a) => {
    toolCalls.push(a.args);
    if (p.runTool) return p.runTool(a);
    return {
      ok: true,
      toolName: "Confirmar",
      response: {},
      detail: null,
      sensitive: false,
    };
  };
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: OUR_BOT,
    normalized: n,
    base: appDb,
    tapDeps: { ...p.tapDeps, runTool },
    ...(p.owesMemoryOnly !== undefined
      ? { owesMemoryOnly: p.owesMemoryOnly }
      : {}),
    deps: {
      makeClient: chatwoot.makeClient,
      makeModel: () => {
        modelsAsked += 1;
        return model;
      },
      sleep: async () => {},
    },
  }).catch(() => {
    // NOTE: a turn may stop at a gate of its own after the model; what is measured is whether one was
    // asked and what it read.
  });
  return {
    chatwoot: chatwoot.state,
    modelsAsked,
    model,
    toolCalls,
    deliveryRowId: delivery.id,
    messageId: id,
  };
}

describe.skipIf(!dbUp)("a tap through the Agent Bot webhook", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Taps WH", slug: `taps-wh-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 72,
      baseUrl: "https://chat.taps-wh.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        mode: "production",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        settings: { debounce: { enabled: false }, split: { enabled: false } },
      },
    });
    agentId = agent.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId,
        chatwootAgentBotId: OUR_BOT,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `taps-wh-${process.pid}`,
        name: "bot",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX,
        name: "WhatsApp",
        agentId,
        channelType: "Channel::Whatsapp",
        provider: "whatsapp_cloud",
      },
    });
    inboxDbId = inbox.id;
    const integration = await suDb.integrationInstance.create({
      data: { tenantId, catalogType: "GENERIC", name: "Agenda" },
    });
    integrationId = integration.id;
  });

  afterAll(async () => {
    if (!dbUp) return;
    for (const table of [
      "execution_logs",
      "scheduler_jobs",
      "message_reply_claims",
      "chatwoot_webhook_deliveries",
      "proactive_taps",
      "proactive_dispatches",
      "proactive_message_definitions",
      "inbound_deliveries",
      "integration_instances",
      "agent_threads",
      "conversations",
      "contacts",
      "inboxes",
      "chatwoot_agent_bots",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
    ])
      await suDb
        .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tenantId}`)
        .catch(() => {});
    for (const table of [
      "checkpoint_writes",
      "checkpoint_blobs",
      "checkpoints",
    ])
      await suDb
        .$executeRawUnsafe(
          `DELETE FROM ${table} WHERE thread_id LIKE '${tenantId}:${instanceId}:%'`,
        )
        .catch(() => {});
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const open = () => new Date(Date.now() + 86_400_000);

  test("a tap on a fixed action answers with no model call", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
    });
    expect(r.modelsAsked).toBe(0);
    expect(r.toolCalls).toEqual([{ id: 77 }]);
    expect(r.chatwoot.sent).toEqual([SUCCESS]);
    expect(r.chatwoot.teams).toEqual([3]);
  });

  test("with a person holding the conversation: the same action and text, and no hand-over", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      heldByPerson: true,
    });
    expect(r.modelsAsked).toBe(0);
    expect(r.toolCalls).toHaveLength(1);
    expect(r.chatwoot.sent).toEqual([SUCCESS]);
    expect(r.chatwoot.teams).toEqual([]);
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: d.convId },
    });
    expect(conv.assigneeType).toBe("User");
    expect(conv.assigneeId).toBe(12);
  });

  test("the customer types the button's title: no action, the agent gets the message", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({ convId: d.convId, text: "Confirmar" });
    expect(r.toolCalls).toEqual([]);
    expect(r.modelsAsked).toBeGreaterThan(0);
    expect(r.chatwoot.sent).not.toContain(SUCCESS);
  });

  test("a tap after the answer window: no action, the agent gets it", async () => {
    const d = await seedDispatch(new Date(Date.now() - 60_000));
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
    });
    expect(r.toolCalls).toEqual([]);
    expect(r.modelsAsked).toBeGreaterThan(0);
    expect(r.chatwoot.sent).not.toContain(SUCCESS);
  });

  test("an option left to the agent: the agent answers with the tap's record in context", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({
      convId: d.convId,
      text: "Remarcar",
      tapOn: d.templateMessageId,
    });
    expect(r.toolCalls).toEqual([]);
    expect(r.model.prompts.length).toBeGreaterThan(0);
    const prompt = (r.model.prompts[0] ?? [])
      .map((m) => String(m.content))
      .join("\n");
    expect(prompt).toContain("Nenhuma ação automática foi executada");
    expect(prompt).toContain('Opção tocada: "Remarcar"');
    expect(prompt.indexOf("Nenhuma ação automática")).toBeLessThan(
      prompt.lastIndexOf("Remarcar"),
    );
  });
  test("a mirror that does not know yet that a person took the conversation: the webhook's word is enough to skip the hand-over", async () => {
    const d = await seedDispatch(open());
    // The mirror from before the person took it: no assignee.
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: d.convId,
        inboxId: inboxDbId,
        contactInboxId: 46_000 + d.convId,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${d.convId}`,
      },
    });
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      heldByPerson: true,
    });
    expect(r.toolCalls).toHaveLength(1);
    expect(r.chatwoot.sent).toEqual([SUCCESS]);
    expect(r.chatwoot.teams).toEqual([]);
  });

  test("the tapped message is out of any reply before the tool runs", async () => {
    const d = await seedDispatch(open());
    let dispensedAtRun: number | null = null;
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      runTool: async () => {
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: d.convId },
          select: { id: true },
        });
        dispensedAtRun = await suDb.messageReplyClaim.count({
          where: { tenantId, reason: "DISPENSED", conversationId: conv.id },
        });
        return {
          ok: true,
          toolName: "Confirmar",
          response: {},
          detail: null,
          sensitive: false,
        };
      },
    });
    expect(r.toolCalls).toHaveLength(1);
    expect(dispensedAtRun as number | null).toBe(1);
  });

  test("a pass that stopped before the tap was decided, while a person held it, does not leave the delivery owing memory only", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      heldByPerson: true,
      tapDeps: {
        now: () => {
          throw new Error("the process stopped");
        },
      },
    });
    expect(r.toolCalls).toEqual([]);
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: r.deliveryRowId },
      select: { owesMemoryOnly: true },
    });
    expect(row.owesMemoryOnly).not.toBe(true);
  });

  test("a recovery that owes memory only still runs a tap nobody ran", async () => {
    const d = await seedDispatch(open());
    const r = await customerSends({
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      heldByPerson: true,
      owesMemoryOnly: true,
    });
    expect(r.toolCalls).toHaveLength(1);
    expect(r.chatwoot.sent).toEqual([SUCCESS]);
    expect(r.modelsAsked).toBe(0);
  });

  test("labels added by a tap and by another writer at the same time both stay", async () => {
    let labels: string[] = [];
    const client = {
      getConversationLabels: async () => {
        const seen = [...labels];
        await new Promise((r) => setTimeout(r, 20));
        return seen;
      },
      setConversationLabels: async (_c: number, next: string[]) => {
        labels = next;
        return {};
      },
    };
    const actions = chatwootConversationActions({
      tenantId,
      agentId,
      deps: {
        base: appDb,
        makeClient: (async () => client as unknown as ChatwootClient) as never,
      },
    });
    const conv = { chatwootInstanceId: instanceId, chatwootConversationId: 1 };
    await Promise.all([
      actions.addLabels(conv, ["confirmado"]),
      withConversationLabels(tenantId, 1, async () => {
        const seen = await client.getConversationLabels();
        await client.setConversationLabels(1, [...seen, "vip"]);
      }),
    ]);
    expect([...labels].sort()).toEqual(["confirmado", "vip"]);
  });
  test("a live read that does not say who holds the conversation is no read: the hand-over is skipped", async () => {
    const client = {
      // An answer with an id and a status, and no `meta`.
      getConversation: async (conv: number) => ({ id: conv, status: "open" }),
    };
    const actions = chatwootConversationActions({
      tenantId,
      agentId,
      deps: {
        base: appDb,
        makeClient: (async () => client as unknown as ChatwootClient) as never,
      },
    });
    await expect(
      actions.heldByPerson({
        chatwootInstanceId: instanceId,
        chatwootConversationId: 1,
      }),
    ).rejects.toThrow();
  });
});
