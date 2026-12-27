import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { drainInFlight, resetShutdownForTest } from "@/lib/shutdown";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { deliveryRecoveryDedupeKey } from "@/modules/chatwoot/constants";
import { runInDeliverySlot } from "@/modules/chatwoot/delivery-slot";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { reconcileFromChatwoot } from "@/modules/chatwoot/reconcile-sweep";
import {
  announceUnanswered,
  recoverStrandedDelivery,
} from "@/modules/chatwoot/recover-delivery";
import {
  processChatwootDelivery,
  processRecordedChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import {
  announceFailedTurn,
  readDirectFence,
} from "@/modules/conversations/failure-note";
import {
  flushDebounceJob,
  selectAnswerableBurst,
} from "@/modules/debounce/handler";
import {
  resetActionCallsForTest,
  takeActionCall,
} from "@/modules/proactive-messages/action-limit";
import { chatwootConversationActions } from "@/modules/proactive-messages/chatwoot-channel";
import {
  fixedActionTaps,
  type TapDeps,
} from "@/modules/proactive-messages/tap";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";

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
  says = "Certo!";
  _llmType() {
    return "fake-recording";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.prompts.push(messages);
    return {
      generations: [{ text: this.says, message: new AIMessage(this.says) }],
    };
  }
}

// The Chatwoot account as the customer and the team see it.
// The conversation as Chatwoot answers it live: who holds it now.
function fakeChatwoot(live: { heldByPerson?: boolean; page?: object[] } = {}) {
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
    getMessages: async () => ({ payload: live.page ?? [] }),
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

async function seedDispatch(answerUntil: Date, toolId = "1", resolve = false) {
  const n = ++seq;
  const convId = 44_000 + n;
  const templateMessageId = 440_000 + n * 10;
  const action = {
    type: "action",
    tool: { kind: "http", id: toolId },
    args: { id: "{{data.appointment_id}}" },
    handoffTeamId: 3,
    labels: [],
    resolve,
    reply: { success: SUCCESS, failure: FAILURE, field: null },
  };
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
        { index: 0, text: "Confirmar", behavior: action },
        { index: 1, text: "Remarcar", behavior: { type: "agent" } },
        { index: 2, text: "Cancelar", behavior: action },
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
  const dispatch = await suDb.proactiveDispatch.create({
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
  return { convId, templateMessageId, dispatchId: dispatch.id };
}

// The customer's message through the webhook, tapped or typed, with the conversation held by the bot
// or by a person.
async function customerSends(p: {
  convId: number;
  text: string;
  tapOn?: number;
  id?: number;
  // The conversation's messages as Chatwoot lists them, and what happens as the model is asked.
  page?: object[];
  onAsk?: () => void;
  heldByPerson?: boolean;
  // A recovery's pass, as the ledger hands it back.
  owesMemoryOnly?: boolean;
  tapDeps?: Partial<TapDeps>;
  runTool?: TapDeps["runTool"];
  // Through the admission queue's own entry, which hands an owed delivery to its recovery.
  recorded?: boolean;
  // Another delivery of a message already sent, as Chatwoot makes one per bot route.
  again?: boolean;
  // The row as the receiver leaves it, naming its message.
  received?: boolean;
}) {
  const id = p.id ?? 450_000 + ++seq;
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
      deliveryId: `tap-wh-${process.pid}-${id}${p.again ? "-again" : ""}`,
      event: "message_created",
      status: "PENDING",
      ...(p.received
        ? {
            conversationId: p.convId,
            inboundMessageId: id,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          }
        : {}),
    },
    select: { id: true },
  });
  const chatwoot = fakeChatwoot({
    heldByPerson: p.heldByPerson,
    page: p.page,
  });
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
  const deliver = p.recorded
    ? processRecordedChatwootDelivery
    : processChatwootDelivery;
  await deliver({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: OUR_BOT,
    normalized: n,
    base: appDb,
    tapDeps: { ...p.tapDeps, runTool },
    receiptBindingGeneration: null,
    ...(p.owesMemoryOnly !== undefined
      ? { owesMemoryOnly: p.owesMemoryOnly }
      : {}),
    deps: {
      makeClient: chatwoot.makeClient,
      makeModel: () => {
        modelsAsked += 1;
        p.onAsk?.();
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
      "tool_definitions",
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

  // Closed by the second one, the delivery that runs the tap would leave no recovery if its process died.
  test("a second delivery of a tap whose action still runs closes only itself", async () => {
    const d = await seedDispatch(open());
    const id = 450_000 + ++seq;
    const tap = {
      convId: d.convId,
      text: "Confirmar",
      tapOn: d.templateMessageId,
      id,
      received: true,
    };
    const statuses = async () =>
      (
        await suDb.chatwootWebhookDelivery.findMany({
          where: { tenantId, inboundMessageId: id },
          orderBy: { id: "asc" },
          select: { status: true },
        })
      ).map((x) => x.status);
    let during: string[] = [];
    const r = await customerSends({
      ...tap,
      runTool: async () => {
        await customerSends({ ...tap, again: true });
        during = await statuses();
        return {
          ok: true,
          toolName: "Confirmar",
          response: {},
          detail: null,
          sensitive: false,
        };
      },
    });
    expect(during).toEqual(["PROCESSING", "PROCESSED"]);
    expect(r.chatwoot.sent).toEqual([SUCCESS]);
    expect(await statuses()).toEqual(["PROCESSED", "PROCESSED"]);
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

  // A tap whose delivery died with the process, recovered once the conversation moved on. The tool is a
  // real definition, so what ran is counted at the provider.
  const tapRan = (
    dispatchId: bigint,
    messageId: number,
    text: string,
    outcome = "succeeded",
    // What of it reached the customer, and when its action closed the conversation.
    left: { replyText?: string; closedAt?: Date } = {},
  ) =>
    suDb.proactiveTap.create({
      data: {
        ...left,
        tenantId,
        dispatchId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: messageId,
        optionIndex: 0,
        optionText: text,
        behavior: text === "Remarcar" ? "agent" : "action",
        outcome: text === "Remarcar" ? "agent" : outcome,
        runKey: text === "Remarcar" ? null : `${dispatchId}:${text}`,
      },
    });

  async function recoverTap(p: {
    text?: string;
    // What the customer sent after the tap, oldest first: a tap on this button, or typed text.
    later: Array<{
      tap?: string;
      text?: string;
      otherTemplate?: boolean;
      // On a second proactive message of ours, whose dispatch is on this conversation too.
      onAnother?: boolean;
      // Its fixed action already ran, and how it ended.
      ran?: "succeeded" | "failed";
      // Minutes ago that action closed the conversation.
      closed?: number;
    }>;
    // The process that ran the tap stopped before it ended.
    cut?: boolean;
    // The last flush after the recovery gave up reads the messages again.
    flushAgain?: boolean;
    // The first flush's model answers nothing.
    saysNothing?: boolean;
    // The conversation as a new one: no per-message decision was made on it yet, but a mark.
    handled?: boolean;
    // How the conversation stands when the recovery reads it.
    status?: string;
    // Our own messages after the tap: enough of them push it off the newest page.
    outgoing?: number;
    resetAfter?: boolean;
    alreadyTapped?: boolean;
    typed?: boolean;
    expired?: boolean;
    resolve?: boolean;
    // Chatwoot no longer has the message.
    deleted?: boolean;
    // Its delivery was over before the flush.
    settled?: boolean;
    // Its recovery ended before the flush without running it.
    gaveUp?: boolean;
    // The conversation's row names no pairing, so nothing says which thread its words belong to.
    unpaired?: boolean;
    emptyNewestPage?: boolean;
    // Runs when the recovery reads what came after the tap, before it replays anything.
    onLaterRead?: (dispatchId: bigint) => Promise<unknown>;
    // The debounce flush of the last message runs first, as it does on an agent with a window.
    flushFirst?: boolean;
    // A person takes the conversation inside that window, so the flush ends at its gate.
    heldAtFlush?: boolean;
    unreadableAtFlush?: boolean;
  }) {
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: `confirmar_rec_${++seq}`,
        label: "Confirmar",
        method: "GET",
        urlTemplate: "https://8.8.8.8/confirm",
        allowedHosts: ["8.8.8.8"],
        query: { id: "{{id}}" },
        inputSchema: { id: { type: "number", required: true } },
      },
    });
    const d = await seedDispatch(
      p.expired ? new Date(Date.now() - 1000) : open(),
      String(tool.id),
      p.resolve,
    );
    const tapId = 460_000 + ++seq * 1000;
    const button = p.text ?? "Confirmar";
    const incoming = (
      id: number,
      content: string,
      tapOn: number | null = null,
    ) => ({
      id,
      content,
      message_type: 0,
      private: false,
      inbox_id: INBOX,
      created_at: Math.floor(Date.now() / 1000) - 600,
      sender: { id: 31, name: "Ana", type: "contact" },
      attachments: [],
      content_attributes:
        tapOn === null
          ? {}
          : {
              in_reply_to: tapOn,
              button_reply: {
                type: "template_button",
                id: content,
                title: content,
              },
            },
    });
    const stranded = incoming(
      tapId,
      button,
      p.typed ? null : d.templateMessageId,
    );
    const after = [
      ...p.later.map((m, i) =>
        incoming(
          tapId + 1 + i,
          m.tap ?? m.text ?? "",
          m.tap
            ? d.templateMessageId + (m.otherTemplate || m.onAnother ? 5 : 0)
            : null,
        ),
      ),
      ...Array.from({ length: p.outgoing ?? 0 }, (_, i) => ({
        ...incoming(tapId + 100 + i, "aviso"),
        message_type: 1,
        sender: { id: OUR_BOT, name: "bot", type: "agent_bot" },
      })),
    ];
    if (p.later.some((m) => m.onAnother)) {
      const other = await seedDispatch(open(), String(tool.id));
      await suDb.proactiveDispatch.update({
        where: { id: other.dispatchId },
        data: {
          chatwootConversationId: d.convId,
          chatwootMessageId: d.templateMessageId + 5,
        },
      });
    }
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: d.convId,
        inboxId: inboxDbId,
        contactInboxId: p.unpaired ? null : 46_000 + d.convId,
        status: p.status ?? "pending",
        threadId: `${tenantId}:${instanceId}:${d.convId}`,
        lastEventAt: new Date(),
        ...(p.handled ? { lastHandledMessageId: tapId - 1 } : {}),
        ...(p.resetAfter ? { resetAtMessageId: tapId + 1 } : {}),
      },
    });
    if (p.alreadyTapped)
      await suDb.proactiveTap.create({
        data: {
          tenantId,
          dispatchId: d.dispatchId,
          chatwootInstanceId: instanceId,
          chatwootMessageId: tapId,
          optionIndex: 0,
          optionText: "Confirmar",
          behavior: "action",
          outcome: "succeeded",
          runKey: `${d.dispatchId}:Confirmar`,
        },
      });
    for (const [i, m] of p.later.entries())
      if (m.ran)
        await tapRan(
          d.dispatchId,
          tapId + 1 + i,
          m.tap as string,
          m.ran,
          m.closed === undefined
            ? {}
            : {
                replyText: SUCCESS,
                closedAt: new Date(Date.now() - m.closed * 60_000),
              },
        );
    // What the customer wrote after a closing has its delivery on record.
    if (p.later.some((m) => m.closed !== undefined))
      for (const [i] of p.later.entries())
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `tap-later-${process.pid}-${tapId + 1 + i}`,
            event: "message_created",
            status: "PROCESSED",
            receivedAt: new Date(Date.now() - (9 - i * 4) * 60_000),
            conversationId: d.convId,
            inboundMessageId: tapId + 1 + i,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          },
        });
    if (p.cut)
      await suDb.proactiveTap.create({
        data: {
          tenantId,
          dispatchId: d.dispatchId,
          chatwootInstanceId: instanceId,
          chatwootMessageId: tapId,
          optionIndex: 0,
          optionText: "Confirmar",
          behavior: "action",
          outcome: "running",
          runKey: `${d.dispatchId}:Confirmar`,
          createdAt: new Date(Date.now() - 31 * 60_000),
        },
      });
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `tap-rec-${process.pid}-${tapId}`,
        event: "message_created",
        status: p.settled ? "PROCESSED" : "DEAD",
        receivedAt: new Date(Date.now() - 600_000),
        claimedAt: new Date(Date.now() - 600_000),
        conversationId: d.convId,
        inboundMessageId: tapId,
        routeAgentBotId: OUR_BOT,
        routeObserved: false,
      },
      select: { id: true },
    });
    await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(row.id),
        status: p.gaveUp ? "DONE" : "PENDING",
        runAt: new Date(Date.now() + 3_600_000),
        payload: { deliveryRowId: String(row.id) },
      },
    });
    const chatwoot = fakeChatwoot();
    const all = p.deleted ? after : [stranded, ...after];
    let unreadable = false;
    let reads = 0;
    const makeClient = (async () => ({
      ...(await (chatwoot.makeClient as () => Promise<object>)()),
      getConversation: async (id: number) => ({
        id,
        status: p.status ?? "pending",
        inbox_id: INBOX,
        last_activity_at: Math.floor(Date.now() / 1000) - 600,
        meta: { assignee: null, sender: { id: 31, name: "Ana" } },
      }),
      getMessages: async (
        _id: number,
        o?: { before?: number; after?: number },
      ) => {
        reads += 1;
        if (unreadable) throw new Error("the account is unreachable");
        if (o?.after !== undefined) await p.onLaterRead?.(d.dispatchId);
        return {
          payload:
            o?.before !== undefined
              ? all.filter((m) => m.id < (o.before as number)).slice(-20)
              : o?.after !== undefined
                ? all.filter((m) => m.id > (o.after as number)).slice(0, 100)
                : p.emptyNewestPage
                  ? []
                  : all.slice(-20),
        };
      },
    })) as never;
    let modelsAsked = 0;
    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    // With `flushAgain` the recovery never runs: it gives up between the two flushes.
    const recover = async () =>
      p.flushAgain
        ? "gave up"
        : recoverStrandedDelivery({
            tenantId,
            deliveryRowId: row.id,
            base: appDb,
            deps: {
              makeClient,
              makeModel: () => {
                modelsAsked += 1;
                return new RecordingModel({});
              },
              sleep: async () => {},
            },
          });
    try {
      if (p.heldAtFlush)
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: d.convId },
          data: { status: "open", assigneeType: "User", assigneeId: 12 },
        });
      unreadable = p.unreadableAtFlush === true;
      const flushed = p.flushFirst
        ? await flushConversation(
            d.convId,
            all.at(-1)?.id as number,
            makeClient,
            undefined,
            p.saysNothing ? "" : undefined,
          )
        : null;
      unreadable = false;
      const dispensed = await suDb.messageReplyClaim.findMany({
        where: { tenantId, messageId: tapId },
        select: { reason: true },
      });
      const flushReads = reads;
      const outcome = await recover();
      const again = await recover();
      const status = (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
        })
      ).status;
      let flushedAgain: string | null = null;
      if (p.flushAgain) {
        await suDb.schedulerJob.updateMany({
          where: { tenantId, dedupeKey: deliveryRecoveryDedupeKey(row.id) },
          data: { status: "DONE" },
        });
        await suDb.schedulerJob.deleteMany({
          where: { tenantId, kind: "DEBOUNCE" },
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: d.convId },
          data: { status: "pending", assigneeType: null, assigneeId: null },
        });
        all.push(incoming(tapId + 500, "e aí?"));
        flushedAgain = await flushConversation(
          d.convId,
          tapId + 500,
          makeClient,
        );
      }
      if (outcome === "unrecoverable")
        await announceUnanswered(tenantId, row.id, appDb, { makeClient });
      const lines = await flowLogRows(suDb, {
        where: { conversationId: conv.id, stage: "delivery" },
        select: { detail: true },
        orderBy: { id: "asc" },
      });
      return {
        said: lines.map((l) => (l.detail as { outcome?: string }).outcome),
        flushed,
        flushedAgain,
        flushReads,
        dispensed,
        outcome,
        again,
        status,
        urls,
        modelsAsked,
        sent: chatwoot.state.sent,
        statuses: chatwoot.state.statuses,
      };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test.each([
    ["typed something after it", { later: [{ text: "obrigado" }] }],
    [
      "is more than a page behind",
      { later: [{ text: "obrigado" }], outgoing: 30 },
    ],
    [
      "tapped a button of another message after it",
      { later: [{ tap: "Confirmar", otherTemplate: true }] },
    ],
  ])(
    "a stranded tap still runs its action, once and with no model, when the customer %s",
    async (_n, p) => {
      const r = await recoverTap(p);
      expect(r.outcome).toBe("recovered");
      expect(r.status).toBe("PROCESSED");
      expect(r.again).toBe("superseded");
      expect(r.urls).toEqual(["https://8.8.8.8/confirm?id=77"]);
      expect(r.sent).toEqual([SUCCESS]);
      expect(r.modelsAsked).toBe(0);
    },
  );

  // The flush of a burst whose newest message is `lastMessageId`; answers what the model read.
  async function flushConversation(
    convId: number,
    lastMessageId: number,
    makeClient: never,
    onAsk?: () => void,
    says?: string,
  ) {
    const row = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: `debounce:${tenantId}:${instanceId}:${convId}`,
        status: "CLAIMED",
        runAt: new Date(),
        payload: {
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastMessageId,
          agentBotId: OUR_BOT,
          burstStartedAt: Date.now(),
        },
      },
      select: { id: true, claimSeq: true, payload: true },
    });
    const model = new RecordingModel({});
    if (says !== undefined) model.says = says;
    await flushDebounceJob({
      job: {
        id: row.id,
        tenantId,
        kind: "DEBOUNCE",
        payload: row.payload as Record<string, unknown>,
        attempts: 0,
        claimSeq: row.claimSeq,
      },
      base: appDb,
      deps: {
        makeClient,
        makeModel: () => {
          onAsk?.();
          return model;
        },
        sleep: async () => {},
      },
    });
    return JSON.stringify(
      model.prompts.map((m) =>
        m.filter((x) => x.getType() === "human").map((x) => x.content),
      ),
    );
  }

  test("the flush that answers what the customer typed after a stranded tap neither reads the tap nor closes its delivery", async () => {
    const r = await recoverTap({
      later: [{ text: "obrigado" }],
      flushFirst: true,
    });
    expect(r.flushed).toContain("obrigado");
    expect(r.flushed).not.toContain("Confirmar");
    // Nothing closes it to a later burst, in case the recovery gives up.
    expect(r.dispensed).toEqual([]);
    expect(r.outcome).toBe("recovered");
    expect(r.urls).toEqual(["https://8.8.8.8/confirm?id=77"]);
    expect(r.sent).toEqual(["Certo!", SUCCESS]);
  });

  test("once its recovery gave up, the flush reads the tap with what the customer typed after it", async () => {
    const r = await recoverTap({
      later: [{ text: "vocês confirmaram?" }],
      flushFirst: true,
      gaveUp: true,
    });
    expect(r.flushed).toContain("Confirmar");
    expect(r.flushed).toContain("vocês confirmaram?");
    expect(r.dispensed).toEqual([{ reason: "CLAIMED" }]);
    expect(r.urls).toEqual([]);
    expect(r.sent).toEqual(["Certo!"]);
  });

  test.each([
    ["a tap on a fixed action", { tap: "Confirmar" }, "recovered", ["Certo!"]],
    ["a tap left to the agent", { tap: "Remarcar" }, "unrecoverable", []],
    ["typed text", { text: "oi?" }, "unrecoverable", []],
  ] as const)(
    "a stranded question followed by %s",
    async (_n, later, outcome, sent) => {
      const r = await recoverTap({
        text: "que horas abre?",
        typed: true,
        later: [later],
      });
      expect(r.outcome).toBe(outcome);
      expect(r.sent).toEqual([...sent]);
      expect(r.urls).toEqual([]);
    },
  );

  test("a stranded tap stays given up once the action of another button of the same message ran", async () => {
    const r = await recoverTap({
      later: [{ tap: "Cancelar", ran: "succeeded" }],
    });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.urls).toEqual([]);
    expect(r.sent).toEqual([]);
  });

  test("a stranded tap left to the agent is answered when what followed is another message's action", async () => {
    const r = await recoverTap({
      text: "Remarcar",
      later: [{ tap: "Confirmar", onAnother: true }],
    });
    expect(r.outcome).toBe("recovered");
    expect(r.sent).toEqual(["Certo!"]);
  });

  test("a lost tap replaced by a later one does not send the conversation to the team", async () => {
    const r = await recoverTap({
      later: [{ tap: "Cancelar", ran: "succeeded" }],
    });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.statuses).toEqual([]);
  });

  test.each([
    ["closed by its action", "resolved", 5, "succeeded", ["unanswered"]],
    [
      "handed to a team by its action",
      "open",
      undefined,
      "succeeded",
      ["unanswered"],
    ],
    // The option is set to close, and its closing did not happen: a person did it.
    ["closed by a person", "resolved", undefined, "succeeded", ["superseded"]],
    [
      "closed by a person after it failed",
      "resolved",
      undefined,
      "failed",
      ["superseded"],
    ],
  ] as const)(
    "a stranded question behind a tap, the conversation %s",
    async (_n, status, closed, ranAs, said) => {
      const r = await recoverTap({
        text: "que horas abre?",
        typed: true,
        later: [{ tap: "Confirmar", ran: ranAs, closed }],
        resolve: true,
        status,
      });
      expect(r.outcome).toBe("unrecoverable");
      expect(r.status).toBe("DEAD");
      expect(r.sent).toEqual([]);
      expect(r.said).toEqual([...said]);
    },
  );

  test("a conversation its action closed, that the customer reopened and a person closed, is not the action's closing", async () => {
    const r = await recoverTap({
      text: "que horas abre?",
      typed: true,
      // The second message arrives five minutes before the end, and the closing was before it.
      later: [
        { tap: "Confirmar", ran: "succeeded", closed: 8 },
        { text: "oi?" },
      ],
      resolve: true,
      status: "resolved",
    });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.said).toEqual(["superseded"]);
  });

  test("a lost tap replaced by one whose action closed the conversation is superseded, not unanswered", async () => {
    const r = await recoverTap({
      later: [{ tap: "Cancelar", ran: "succeeded", closed: 5 }],
      resolve: true,
      status: "resolved",
    });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.said).toEqual(["superseded"]);
    expect(r.sent).toEqual([]);
  });

  test.each([
    ["nothing after it", []],
    ["typed text after it", [{ text: "oi?" }]],
    [
      "a second tap on the same button that was told to wait",
      [{ tap: "Confirmar" }],
    ],
  ])(
    "the recovery ends a tap its process left running, with %s: the failure text, and no call",
    async (_n, later) => {
      const r = await recoverTap({ later, cut: true });
      expect(r.outcome).toBe("recovered");
      expect(r.sent).toEqual([FAILURE]);
      expect(r.urls).toEqual([]);
      expect(r.modelsAsked).toBe(0);
    },
  );

  test("a flush that ended at its gate after the answer window leaves the tap its process left running to the recovery", async () => {
    const r = await recoverTap({
      later: [{ text: "oi?" }],
      cut: true,
      expired: true,
      heldAtFlush: true,
      flushFirst: true,
    });
    expect(r.outcome).toBe("recovered");
    expect(r.sent).toEqual([FAILURE]);
  });

  test("a tap its process left running stays given up once the customer tapped another button", async () => {
    const r = await recoverTap({
      later: [{ tap: "Cancelar", ran: "succeeded" }],
      cut: true,
    });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.sent).toEqual([]);
  });

  test.each([
    ["ended at its gate", { heldAtFlush: true }],
    [
      "ended at its gate, on a conversation with only a mark",
      { heldAtFlush: true, handled: true },
    ],
    ["posts nothing", { saysNothing: true, handled: true }],
  ])(
    "a flush that %s leaves a lost tap open: the agent reads it once its recovery gave up",
    async (_n, p) => {
      const r = await recoverTap({
        later: [{ text: "obrigado" }],
        flushFirst: true,
        flushAgain: true,
        ...p,
      });
      if (!("saysNothing" in p)) expect(r.flushed).toBe("[]");
      expect(r.flushedAgain).toContain("Confirmar");
      // What the gate did decide about stays decided.
      if (!("saysNothing" in p))
        expect(r.flushedAgain).not.toContain("obrigado");
    },
  );

  test("a stranded question on a closed conversation, with nothing after it, is still remembered", async () => {
    const r = await recoverTap({
      text: "que horas abre?",
      typed: true,
      later: [],
      status: "resolved",
    });
    expect(r.outcome).toBe("recovered");
    expect(r.modelsAsked).toBe(0);
  });

  // Which taps of a page no turn reads as text. The ones sent hours ago have no delivery to run them any
  // more, and the ones sent now still do.
  test.each([
    ["the last tap, inside the window", ["Confirmar"], false, []],
    [
      "a tap replaced by one that has no row yet",
      ["Confirmar", "Cancelar"],
      false,
      [0],
    ],
    ["the same, the window over", ["Confirmar", "Cancelar"], true, [0]],
    [
      "a tap replaced by one left to the agent",
      ["Confirmar", "Remarcar"],
      true,
      [0],
    ],
    [
      "a tap followed by typed text, the window over",
      ["Confirmar", null],
      true,
      [],
    ],
    ["a tap sent now, inside the window", ["Confirmar"], false, [0], 0],
    ["a tap sent now, the window over", ["Confirmar"], true, [], 0],
  ] as [string, (string | null)[], boolean, number[], number?][])(
    "%s",
    async (_n, buttons, expired, left, hoursAgo = 3) => {
      const d = await seedDispatch(
        expired ? new Date(Date.now() - 1000) : open(),
      );
      const id = 520_000 + ++seq * 1000;
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: d.convId,
          inboxId: inboxDbId,
          contactInboxId: 46_000 + d.convId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${d.convId}`,
          lastEventAt: new Date(),
        },
      });
      const page = parseChatwootMessages({
        payload: buttons.map((b, i) => ({
          id: id + i,
          content: b ?? "oi?",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000) - hoursAgo * 3600,
          content_attributes: b
            ? {
                in_reply_to: d.templateMessageId,
                button_reply: { type: "template_button", id: b, title: b },
              }
            : {},
        })),
      });
      const p = {
        tenantId,
        conversation: {
          chatwootInstanceId: instanceId,
          chatwootConversationId: d.convId,
        },
        initiatedBy: "automatic" as const,
        base: appDb,
      };
      const ids = await fixedActionTaps({ ...p, page });
      expect([...ids].map((x) => x - id)).toEqual([...left]);
      // The later tap is not in the part of the page the caller asks about.
      const part = await fixedActionTaps({
        ...p,
        page: page.slice(0, 1),
        seen: page,
      });
      expect([...part].map((x) => x - id)).toEqual([...left]);
    },
  );

  // Each message the customer sent after the question whose turn failed: a tap its action took, or
  // one with a turn of its own coming.
  test.each([
    ["a tap on a fixed action", ["Confirmar"], true],
    ["two taps on fixed actions", ["Confirmar", "Cancelar"], true],
    ["a tap left to the agent", ["Remarcar"], false],
    ["typed text and then a tap", [null, "Confirmar"], false],
    ["a tap and then typed text", ["Confirmar", null], false],
    ["a message no delivery is on record for", ["unrecorded"], false],
  ] as const)(
    "the hand-over of a question whose flush died, followed by %s",
    async (_n, later, opened) => {
      const d = await seedDispatch(open());
      const id = 495_500 + ++seq * 1000;
      const last = id + later.length;
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: d.convId,
          inboxId: inboxDbId,
          contactInboxId: 46_000 + d.convId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${d.convId}`,
          lastEventAt: new Date(),
          lastInboundMessageId: last,
        },
      });
      for (const [i, button] of ["question", ...later].entries()) {
        if (button === "unrecorded") continue;
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `tap-after-${process.pid}-${id + i}`,
            event: "message_created",
            status: "PROCESSED",
            conversationId: d.convId,
            inboundMessageId: id + i,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          },
        });
        if (button && i > 0) await tapRan(d.dispatchId, id + i, button);
      }
      const chatwoot = fakeChatwoot();
      await announceFailedTurn({
        tenantId,
        instanceId,
        chatwootConversationId: d.convId,
        aboutMessageId: id,
        assess: async () => ({ path: "job", deadLettered: true }),
        error: new Error("the model is down"),
        base: appDb,
        deps: {
          makeClient: (async () => ({
            ...(await (chatwoot.makeClient as () => Promise<object>)()),
            getConversation: async (conv: number) => ({
              id: conv,
              status: "pending",
              meta: { assignee: null, assignee_type: null },
            }),
          })) as never,
        },
      });
      expect(chatwoot.state.statuses).toEqual(opened ? ["open"] : []);
    },
  );

  test.each([
    ["its action ran", true, 24, ["question"]],
    ["its action ran a moment ago", true, 1, ["question"]],
    ["its delivery was lost too", false, 24, ["tap", "question"]],
    ["it was sent a moment ago", false, 1, ["question"]],
  ] as const)(
    "a question whose webhook never arrived, behind a tap, when %s: the reconciliation finds it",
    async (_n, ran, tapMinutes, found) => {
      const d = await seedDispatch(open());
      const id = 498_700 + ++seq * 1000;
      const at = (minutes: number) =>
        Math.floor((Date.now() - minutes * 60_000) / 1000);
      if (ran) {
        await tapRan(d.dispatchId, id + 1, "Confirmar");
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `tap-seen-${process.pid}-${id}`,
            event: "message_created",
            status: "PROCESSED",
            conversationId: d.convId,
            inboundMessageId: id + 1,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          },
        });
      }
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: d.convId,
          inboxId: inboxDbId,
          contactInboxId: 46_000 + d.convId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${d.convId}`,
          lastEventAt: new Date(),
        },
      });
      await suDb.chatwootInstance.update({
        where: { id: instanceId },
        data: { reconciledUntil: new Date(Date.now() - 40 * 60_000) },
      });
      const page = [
        { id, content: "que horas abre?", content_attributes: {} },
        {
          id: id + 1,
          content: "Confirmar",
          content_attributes: {
            in_reply_to: d.templateMessageId,
            button_reply: {
              type: "template_button",
              id: "Confirmar",
              title: "Confirmar",
            },
          },
        },
      ].map((m, i) => ({
        ...m,
        message_type: 0,
        private: false,
        created_at: at(i === 0 ? 25 : tapMinutes),
      }));
      await reconcileFromChatwoot({
        tenantId,
        base: appDb,
        makeClient: (async () => ({
          listInboxConversations: async (_i: number, _s: string, n: number) =>
            n === 1
              ? [
                  {
                    id: d.convId,
                    status: "pending",
                    assigneeType: "AgentBot",
                    lastActivityAt: new Date(Date.now() - tapMinutes * 60_000),
                  },
                ]
              : [],
          listPinnedConversationIds: async () => new Set(),
          getMessages: async (
            _c: number,
            o?: { before?: number; after?: number },
          ) =>
            page.filter(
              (m) =>
                (o?.after === undefined || m.id > o.after) &&
                (o?.before === undefined || m.id < o.before),
            ),
        })) as never,
      });
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { tenantId, conversationId: d.convId, status: "DEAD" },
        orderBy: { id: "asc" },
        select: { inboundMessageId: true },
      });
      expect(
        rows.map((r) => (r.inboundMessageId === id ? "question" : "tap")),
      ).toEqual([...found]);
    },
  );

  test.each([
    ["a tap on a fixed action", "Confirmar", "clear"],
    ["a tap left to the agent", "Remarcar", "superseded"],
    ["typed text", null, "superseded"],
  ] as const)(
    "a failed turn whose question was followed by %s",
    async (_n, button, fence) => {
      const d = await seedDispatch(open());
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: d.convId,
          inboxId: inboxDbId,
          contactInboxId: 46_000 + d.convId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${d.convId}`,
          lastEventAt: new Date(),
        },
      });
      const id = 490_300 + ++seq * 1000;
      const item = (n: number, content: string, attrs: object) => ({
        id: n,
        content,
        message_type: 0,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
        content_attributes: attrs,
      });
      const chatwoot = fakeChatwoot({
        page: [
          item(id, "que horas abre?", {}),
          item(
            id + 1,
            button ?? "oi?",
            button === null
              ? {}
              : {
                  in_reply_to: d.templateMessageId,
                  button_reply: {
                    type: "template_button",
                    id: button,
                    title: button,
                  },
                },
          ),
        ],
      });
      expect(
        await readDirectFence({
          tenantId,
          instanceId,
          chatwootConversationId: d.convId,
          triggerId: id,
          base: appDb,
          deps: { makeClient: chatwoot.makeClient },
        }),
      ).toBe(fence);
    },
  );

  test.each([
    ["", {}],
    [
      ", even when the messages could not be read then",
      { unreadableAtFlush: true },
    ],
  ])(
    "a flush that ends at its gate because a person took the conversation does not close the tap's delivery%s",
    async (_n, p) => {
      const r = await recoverTap({
        later: [{ text: "obrigado" }],
        flushFirst: true,
        heldAtFlush: true,
        ...p,
      });
      expect(r.flushed).toBe("[]");
      expect(r.outcome).toBe("recovered");
      expect(r.urls).toEqual(["https://8.8.8.8/confirm?id=77"]);
      expect(r.sent).toEqual([SUCCESS]);
    },
  );

  test("the same exit still closes what was not a tap, and reads no messages where nothing can be tapped", async () => {
    const typed = await recoverTap({
      later: [{ text: "obrigado" }],
      flushFirst: true,
      heldAtFlush: true,
      typed: true,
    });
    expect(typed.status).toBe("PROCESSED");
    expect(typed.outcome).toBe("superseded");
    expect(typed.flushReads).toBe(1);
    for (const gone of [{ typed: true, outgoing: 60 }, { deleted: true }]) {
      const r = await recoverTap({
        later: [{ text: "obrigado" }],
        flushFirst: true,
        heldAtFlush: true,
        ...gone,
      });
      expect(r.status).toBe("PROCESSED");
      expect(r.outcome).toBe("superseded");
    }
    const nothingOpen = await recoverTap({
      later: [{ text: "obrigado" }],
      flushFirst: true,
      heldAtFlush: true,
      settled: true,
    });
    expect(nothingOpen.flushReads).toBe(0);
    const past = await recoverTap({
      later: [{ text: "obrigado" }],
      flushFirst: true,
      heldAtFlush: true,
      expired: true,
    });
    expect(past.status).toBe("PROCESSED");
    expect(past.flushReads).toBe(0);
  });

  test("a flush that ends at its gate reads back to the tap, and closes no delivery it could not read back to", async () => {
    const far = await recoverTap({
      later: [{ text: "obrigado" }],
      outgoing: 60,
      flushFirst: true,
      heldAtFlush: true,
    });
    expect(far.outcome).toBe("recovered");
    expect(far.urls).toHaveLength(1);
    const tooFar = await recoverTap({
      later: [{ text: "obrigado" }],
      outgoing: 130,
      flushFirst: true,
      heldAtFlush: true,
    });
    expect(tooFar.status).toBe("DEAD");
    expect(tooFar.outcome).toBe("unrecoverable");
  });

  test("the action of a tap the customer wrote past does not close the conversation; one still the newest does", async () => {
    const passed = await recoverTap({
      later: [{ text: "tenho outra dúvida" }],
      resolve: true,
    });
    expect(passed.sent).toEqual([SUCCESS]);
    expect(passed.statuses).not.toContain("resolved");
    const newest = await recoverTap({ later: [], resolve: true });
    expect(newest.sent).toEqual([SUCCESS]);
    expect(newest.statuses).toContain("resolved");
  });

  type Handled = {
    row?: "agent" | "action";
    // The customer tapped another button of the same message since.
    replaced?: boolean;
    // The customer had tapped another button of it before this one.
    precededBy?: boolean;
    // The delivery of the tap that is already over, and whose route it was.
    processed?: "responder" | "observer";
    // The delivery of the tap that is not: its state, when it arrived, and its recovery's job.
    delivery?: {
      status: "PENDING" | "PROCESSING" | "DEAD";
      agoMs?: number;
      job?: "PENDING" | "CLAIMED" | "DONE" | "DEAD";
      routeObserved?: boolean | null;
      owesMemoryOnly?: boolean;
    };
    sentAgoMs?: number;
  };
  test.each<[string, Handled, { automatic: boolean; operator: boolean }]>([
    ["no route read yet", {}, { automatic: false, operator: false }],
    [
      "no route read, and its recovery will no longer run",
      { sentAgoMs: 91 * 60_000 },
      { automatic: true, operator: true },
    ],
    [
      "was sent long ago and arrived just now",
      { sentAgoMs: 91 * 60_000, delivery: { status: "PENDING" } },
      { automatic: false, operator: false },
    ],
    [
      "is being handled",
      {
        sentAgoMs: 91 * 60_000,
        delivery: { status: "PROCESSING", routeObserved: null },
      },
      { automatic: false, operator: false },
    ],
    [
      "was being handled when the process stopped, longer ago than a recovery answers",
      { delivery: { status: "PROCESSING", agoMs: 91 * 60_000 } },
      { automatic: true, operator: true },
    ],
    [
      "is lost, with its recovery ahead",
      { delivery: { status: "DEAD", job: "PENDING" } },
      { automatic: false, operator: false },
    ],
    [
      "is lost, with its recovery running",
      { delivery: { status: "DEAD", job: "CLAIMED" } },
      { automatic: false, operator: false },
    ],
    [
      "is lost, and its recovery ended",
      { delivery: { status: "DEAD", job: "DONE" } },
      { automatic: true, operator: true },
    ],
    [
      "is lost, its recovery ended, and another button was tapped since",
      { delivery: { status: "DEAD", job: "DONE" }, replaced: true },
      { automatic: false, operator: false },
    ],
    [
      "is lost after another button was tapped, and its recovery ended",
      { delivery: { status: "DEAD", job: "DONE" }, precededBy: true },
      { automatic: true, operator: true },
    ],
    [
      "is lost, and its recovery ran out of attempts",
      { delivery: { status: "DEAD", job: "DEAD" } },
      { automatic: true, operator: true },
    ],
    [
      "is lost, with a recovery ahead that will refuse its age",
      { delivery: { status: "DEAD", job: "PENDING", agoMs: 91 * 60_000 } },
      { automatic: true, operator: true },
    ],
    [
      "is lost, with a recovery ahead that will refuse the message's own age",
      {
        sentAgoMs: 91 * 60_000,
        delivery: { status: "DEAD", job: "PENDING" },
      },
      { automatic: true, operator: true },
    ],
    [
      "is lost long ago, with a recovery ahead that owes memory only",
      {
        sentAgoMs: 91 * 60_000,
        delivery: {
          status: "DEAD",
          job: "PENDING",
          agoMs: 91 * 60_000,
          owesMemoryOnly: true,
        },
      },
      { automatic: false, operator: false },
    ],
    [
      "the action already answered or ended on",
      { row: "action", processed: "responder" },
      { automatic: false, operator: true },
    ],
    [
      "was left to the agent before the option became an action",
      { row: "agent", processed: "responder" },
      { automatic: true, operator: true },
    ],
    [
      "went on as an ordinary message",
      { processed: "responder" },
      { automatic: true, operator: true },
    ],
    [
      "only an observer read",
      { processed: "observer" },
      { automatic: false, operator: false },
    ],
  ])("whether a turn reads a tap that %s", async (_n, handled, read) => {
    const d = await seedDispatch(open());
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: d.convId,
        inboxId: inboxDbId,
        contactInboxId: 46_000 + d.convId,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${d.convId}`,
        lastEventAt: new Date(),
      },
    });
    const id = 480_000 + ++seq * 1000;
    if (handled.row)
      await suDb.proactiveTap.create({
        data: {
          tenantId,
          dispatchId: d.dispatchId,
          chatwootInstanceId: instanceId,
          chatwootMessageId: id,
          optionIndex: 0,
          optionText: "Confirmar",
          behavior: handled.row,
          outcome: handled.row === "agent" ? "agent" : "running",
        },
      });
    if (handled.precededBy) await tapRan(d.dispatchId, id - 1, "Remarcar");
    if (handled.replaced) await tapRan(d.dispatchId, id + 1, "Remarcar");
    if (handled.processed)
      await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `tap-read-${process.pid}-${id}`,
          event: "message_created",
          status: "PROCESSED",
          conversationId: d.convId,
          inboundMessageId: id,
          routeAgentBotId: OUR_BOT,
          routeObserved: handled.processed === "observer",
        },
      });
    if (handled.delivery) {
      const { status, agoMs, job, routeObserved, owesMemoryOnly } =
        handled.delivery;
      const row = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `tap-open-${process.pid}-${id}`,
          event: "message_created",
          status,
          receivedAt: new Date(Date.now() - (agoMs ?? 1000)),
          conversationId: d.convId,
          inboundMessageId: id,
          routeAgentBotId: OUR_BOT,
          routeObserved: routeObserved === undefined ? false : routeObserved,
          owesMemoryOnly,
        },
        select: { id: true },
      });
      if (job)
        await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(row.id),
            status: job,
            runAt: new Date(Date.now() + 3_600_000),
            payload: { deliveryRowId: String(row.id) },
          },
        });
    }
    const chatwoot = fakeChatwoot({
      page: [
        {
          id,
          content: "Confirmar",
          message_type: 0,
          private: false,
          created_at: Math.floor(
            (Date.now() - (handled.sentAgoMs ?? 1000)) / 1000,
          ),
          content_attributes: {
            in_reply_to: d.templateMessageId,
            button_reply: {
              type: "template_button",
              id: "Confirmar",
              title: "Confirmar",
            },
          },
        },
      ],
    });
    for (const initiatedBy of ["automatic", "operator"] as const) {
      const burst = await selectAnswerableBurst(
        {
          tenantId,
          instanceId,
          conversationId: d.convId,
          convDbId: conv.id,
          selectPending: async (page) => page,
          settings: {},
          label: "test",
          initiatedBy,
        },
        appDb,
        { makeClient: chatwoot.makeClient },
      );
      expect(burst?.pending.map((m) => m.id) ?? null).toEqual(
        read[initiatedBy] ? [id] : null,
      );
    }
  });

  test.each([
    ["flush", "Confirmar", ["Certo!"]],
    ["flush", "Remarcar", []],
    ["direct turn", "Confirmar", ["Certo!"]],
    ["direct turn", "Remarcar", []],
  ] as const)(
    "a tap that lands while the %s is answering an earlier message: tapping %s",
    async (road, option, sent) => {
      const d = await seedDispatch(open());
      const id = 470_000 + ++seq * 1000;
      const item = (n: number, content: string, attrs: object) => ({
        id: n,
        content,
        message_type: 0,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
        sender: { id: 31, name: "Ana", type: "contact" },
        attachments: [],
        content_attributes: attrs,
      });
      const page = [item(id, "que horas abre?", {})];
      const tap = item(id + 1, option, {
        in_reply_to: d.templateMessageId,
        button_reply: { type: "template_button", id: option, title: option },
      });
      const chatwoot = fakeChatwoot({ page });
      const onAsk = () => {
        if (page.length === 1) page.push(tap);
      };
      if (road === "flush") {
        await suDb.conversation.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: d.convId,
            inboxId: inboxDbId,
            contactInboxId: 46_000 + d.convId,
            status: "pending",
            threadId: `${tenantId}:${instanceId}:${d.convId}`,
            lastEventAt: new Date(),
          },
        });
        await flushConversation(d.convId, id, chatwoot.makeClient, onAsk);
        expect(chatwoot.state.sent).toEqual([...sent]);
      } else {
        const r = await customerSends({
          convId: d.convId,
          text: "que horas abre?",
          id,
          page,
          onAsk,
        });
        expect(r.chatwoot.sent).toEqual([...sent]);
      }
    },
  );

  test("a stranded tap that is still the newest message runs its action even where no thread can be named", async () => {
    const r = await recoverTap({ later: [], unpaired: true });
    expect(r.urls).toHaveLength(1);
    expect(r.sent).toEqual([SUCCESS]);
  });

  test("a tap still waiting for its first call's turn at a shutdown goes to the recovery at once", async () => {
    const d = await seedDispatch(new Date(Date.now() + 86_400_000));
    resetActionCallsForTest(1);
    const release = await takeActionCall();
    try {
      await drainInFlight({ boundMs: 1 });
      const r = await runInDeliverySlot({ leave() {}, async retake() {} }, () =>
        customerSends({
          convId: d.convId,
          text: "Confirmar",
          tapOn: d.templateMessageId,
          recorded: true,
        }),
      );
      expect(r.chatwoot.sent).toEqual([]);
      const row = await suDb.chatwootWebhookDelivery.findUnique({
        where: { id: r.deliveryRowId },
        select: { status: true },
      });
      expect(row?.status).toBe("DEAD");
      expect(
        await suDb.schedulerJob.count({
          where: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(r.deliveryRowId),
            status: "PENDING",
          },
        }),
      ).toBe(1);
      expect(
        await suDb.proactiveTap.count({ where: { dispatchId: d.dispatchId } }),
      ).toBe(0);
    } finally {
      release?.();
      resetActionCallsForTest();
      resetShutdownForTest();
    }
  });

  test("a newest page that came back empty is read again later, and the tap does not run on it", async () => {
    const r = await recoverTap({
      later: [{ text: "oi" }],
      emptyNewestPage: true,
    });
    expect(r.outcome).toBe("unreachable");
    expect(r.urls).toEqual([]);
  });

  test("a tap that stops being one between the question and the replay starts no model turn", async () => {
    const r = await recoverTap({
      later: [{ text: "oi" }],
      onLaterRead: (dispatchId) =>
        suDb.proactiveDispatch.update({
          where: { id: dispatchId },
          data: { answerUntil: new Date(0) },
        }),
    });
    expect(r.urls).toEqual([]);
    expect(r.sent).toEqual([]);
    expect(r.modelsAsked).toBe(0);
  });

  test.each([
    ["a later tap on the same message", { later: [{ tap: "Remarcar" }] }],
    [
      "a later tap on the same message, more than a page back",
      { later: [{ tap: "Remarcar" }, { text: "ok" }], outgoing: 30 },
    ],
    ["a /reset after it", { later: [{ text: "oi" }], resetAfter: true }],
    ["its own row", { later: [{ text: "oi" }], alreadyTapped: true }],
    [
      "an option left to the agent",
      { text: "Remarcar", later: [{ text: "oi" }] },
    ],
    ["a hundred messages behind", { later: [{ text: "oi" }], outgoing: 100 }],
    ["typed, not tapped", { later: [{ text: "oi" }], typed: true }],
  ])(
    "a stranded message the customer wrote past stays given up: %s",
    async (_n, p) => {
      const r = await recoverTap(p);
      expect(r.outcome).toBe("unrecoverable");
      expect(r.status).toBe("DEAD");
      expect(r.urls).toEqual([]);
      expect(r.sent).toEqual([]);
      expect(r.modelsAsked).toBe(0);
    },
  );
});
