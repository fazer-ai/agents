import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { Semaphore } from "@/lib/semaphore";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import {
  armObserveIdle,
  observeDedupeKey,
  observeIdleDedupeKey,
  runObserveJob,
} from "@/modules/observe/job";
import { readMonitoringConfig } from "@/modules/observe/settings";
import {
  registerJobHandler,
  runObserveTick,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";

// The inactivity pass of a monitoring agent (`monitoring.idle`): a person's reply to the customer
// arms one row per conversation and agent, due `hours` after that reply; a customer message or a
// resolve retires it; and the row runs the ordinary observation once, as reason `idle`. Driven at
// the receiver (the same deliveries Chatwoot sends) and at the observe drain, with the clock moved
// by the reply's own `created_at`: the deadline counts from when the person wrote.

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

const INBOX_ID = 95;
const OUR_BOT = 39;
const HOURS = 2;
const HOUR_MS = 3_600_000;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let deliverySeq = 0;
let messageSeq = 95_000;
let stamp = Math.floor(Date.now() / 1000);

const realFetch = globalThis.fetch;
const customerFacing: string[] = [];

const ON_RESOLVE = {
  analysis: "on_resolve",
  idle: { enabled: true, hours: HOURS },
};

describe.skipIf(!dbUp)("the inactivity pass of a monitoring agent", () => {
  beforeAll(async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if ((init?.method ?? "GET") !== "GET" && /\/messages(\?|$)/.test(url))
        customerFacing.push(url);
      return new Response(JSON.stringify({ payload: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    const t = await suDb.tenant.create({
      data: { name: "IDLE", slug: `idle-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 71,
      baseUrl: "https://chat.idle.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora",
        systemPrompt: "Você acompanha o SAC.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { monitoring: ON_RESOLVE },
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
        webhookRouteTokenHash: `idle-route-${process.pid}`,
        name: "Observadora",
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ID,
        name: "SAC",
        agentId,
      },
    });
  });

  // Each test drains only what it armed.
  afterEach(async () => {
    unregisterJobHandler("OBSERVE");
    await suDb.schedulerJob.updateMany({
      where: { tenantId, status: { in: ["PENDING", "CLAIMED"] } },
      data: { status: "DONE" },
    });
    await suDb.agent.update({
      where: { id: agentId },
      data: { enabled: true, settings: { monitoring: ON_RESOLVE } },
    });
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (!dbUp) return;
    for (const table of [
      "full_detail_refs",
      "full_detail_contents",
      "execution_logs",
      "llm_usage",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "conversations",
      "contacts",
      "inboxes",
      "chatwoot_agent_bots",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
    ]) {
      await suDb
        .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tenantId}`)
        .catch(() => {});
    }
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  function conversation(convId: number, status = "open") {
    stamp += 1;
    return {
      id: convId,
      inbox_id: INBOX_ID,
      status,
      contact_inbox: { id: 95_000 + convId },
      meta: {
        assignee_type: "User",
        assignee: { id: 5, name: "Ana" },
        sender: { id: 88, name: "Cliente" },
      },
      channel: "Channel::Api",
      last_activity_at: Math.floor(Date.now() / 1000),
      updated_at: stamp,
    };
  }

  async function deliverRaw(
    raw: Record<string, unknown>,
    convId: number,
    inbound: number | null,
  ) {
    const n = normalizeChatwootEvent(raw);
    if (!n) throw new Error("payload did not normalize");
    deliverySeq += 1;
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `idle-${process.pid}-${deliverySeq}`,
        event: String(raw.event),
        status: "PENDING",
        conversationId: convId,
        ...(inbound === null ? {} : { inboundMessageId: inbound }),
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: OUR_BOT,
      normalized: n,
      base: appDb,
    });
  }

  // A person on the team writing to the customer from Chatwoot, `at` being when Chatwoot recorded it.
  async function attendantWrites(
    convId: number,
    at: Date,
    opts: {
      id?: number;
      privateNote?: boolean;
      botSender?: boolean;
      content?: string;
    } = {},
  ): Promise<number> {
    const id = opts.id ?? ++messageSeq;
    await deliverRaw(
      {
        event: "message_created",
        id,
        private: opts.privateNote === true,
        content:
          opts.content ??
          "Oi! Já verifiquei seu pedido, pode confirmar o endereço?",
        message_type: "outgoing",
        created_at: Math.floor(at.getTime() / 1000),
        sender: opts.botSender
          ? { id: OUR_BOT, name: "Observadora", type: "agent_bot" }
          : { id: 5, name: "Ana", type: "user" },
        conversation: conversation(convId),
      },
      convId,
      null,
    );
    return id;
  }

  async function customerWrites(convId: number): Promise<number> {
    const id = ++messageSeq;
    await deliverRaw(
      {
        event: "message_created",
        id,
        private: false,
        content: "Confirmo sim, é o mesmo endereço.",
        message_type: "incoming",
        created_at: Math.floor(Date.now() / 1000),
        sender: { id: 88, name: "Cliente", type: null },
        conversation: conversation(convId),
      },
      convId,
      id,
    );
    return id;
  }

  async function resolves(convId: number) {
    await deliverRaw(
      {
        event: "conversation_status_changed",
        ...conversation(convId, "resolved"),
      },
      convId,
      null,
    );
  }

  const thread = (convId: number) =>
    chatwootThreadId(tenantId, instanceId, convId);
  const idleRow = (convId: number, agent = agentId) =>
    suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeIdleDedupeKey(thread(convId), agent),
      },
      select: { status: true, runAt: true, payload: true },
    });
  const pendingIdle = async (convId: number) => {
    const row = await idleRow(convId);
    return row?.status === "PENDING" ? row : null;
  };

  async function convRowId(convId: number): Promise<bigint> {
    const row = await suDb.conversation.findFirstOrThrow({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
      },
      select: { id: true },
    });
    return row.id;
  }

  async function observeLines(convId: number) {
    await settleFlowEvents();
    return flowLogRows(suDb, {
      where: { conversationId: await convRowId(convId), stage: "observe" },
      orderBy: { id: "asc" },
      select: { status: true, detail: true, agentId: true },
    });
  }

  // The Chatwoot the tick reads: the customer's message and the person's reply, newest last.
  function tickClient(
    convId: number,
    sends: { n: number },
    customerLast = false,
  ): ChatwootClient {
    const messages = [
      {
        id: 1,
        content: "Meu pedido não chegou.",
        message_type: 0,
        private: false,
        attachments: [],
        sender: { id: 88, type: "contact" },
      },
      {
        id: 2,
        content: "Pode confirmar o endereço?",
        message_type: 1,
        private: false,
        attachments: [],
        sender: { id: 5, type: "user", name: "Ana" },
      },
      ...(customerLast
        ? [
            {
              id: 3,
              content: "Confirmo.",
              message_type: 0,
              private: false,
              attachments: [],
              sender: { id: 88, type: "contact" },
            },
          ]
        : []),
    ];
    void convId;
    return {
      getMessages: async () => ({ payload: messages }),
      getConversationLabels: async () => [],
      setConversationLabels: async () => ({}),
      listLabels: async () => [],
      listCustomAttributeDefinitions: async () => [],
      sendPrivateNote: async () => ({}),
      sendMessage: async () => {
        sends.n++;
        return {};
      },
      toggleTyping: async () => {
        sends.n++;
        return {};
      },
    } as unknown as ChatwootClient;
  }

  class QuietModel {
    calls = 0;
    async invoke(): Promise<AIMessage> {
      this.calls++;
      return new AIMessage("");
    }
    bindTools() {
      const self = this;
      return {
        async invoke(): Promise<AIMessage> {
          self.calls++;
          return new AIMessage("nada a fazer.");
        },
      };
    }
  }

  // The observe drain, with the handler the worker registers fed a Chatwoot and a model double.
  async function drain(
    convId: number,
    opts: { customerLast?: boolean } = {},
  ): Promise<{ claimed: number; modelCalls: number; sends: number }> {
    const model = new QuietModel();
    const sends = { n: 0 };
    registerJobHandler("OBSERVE", (job, base) =>
      runObserveJob(job, base, {
        makeModel: () => model as unknown as BaseChatModel,
        makeClient: async () =>
          tickClient(convId, sends, opts.customerLast === true),
      }),
    );
    const tick = await runObserveTick(appDb, {
      slots: 4,
      gate: new Semaphore(4),
      staleMs: 300_000,
      tenantId,
    });
    await tick.settled;
    return { claimed: tick.claimed, modelCalls: model.calls, sends: sends.n };
  }

  test("a person's reply arms one row, due the deadline after the reply was written", async () => {
    const at = new Date(Date.now() - 10 * 60_000);
    await customerWrites(501);
    await attendantWrites(501, at);
    const row = await pendingIdle(501);
    expect(row).not.toBeNull();
    expect(row?.runAt.getTime()).toBe(
      Math.floor(at.getTime() / 1000) * 1000 + HOURS * HOUR_MS,
    );
    expect((row?.payload as Record<string, unknown> | undefined)?.reason).toBe(
      "idle",
    );
    // The resolve row of an `on_resolve` agent is a different row, and nothing armed it.
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "OBSERVE",
          dedupeKey: observeDedupeKey(thread(501), agentId),
        },
      }),
    ).toBe(0);
  });

  test("a private note or our own bot's message arms nothing", async () => {
    await customerWrites(502);
    await attendantWrites(502, new Date(), { privateNote: true });
    await attendantWrites(502, new Date(), { botSender: true });
    expect(await idleRow(502)).toBeNull();
  });

  test("with the pass switched off, a reply arms nothing", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: { ...ON_RESOLVE, idle: { enabled: false, hours: 2 } },
        },
      },
    });
    await customerWrites(503);
    await attendantWrites(503, new Date());
    expect(await idleRow(503)).toBeNull();
  });

  test("the customer answering retires the row, on an agent that looks only at the end", async () => {
    await customerWrites(504);
    await attendantWrites(504, new Date());
    expect(await pendingIdle(504)).not.toBeNull();
    await customerWrites(504);
    expect(await pendingIdle(504)).toBeNull();
  });

  test("the deadline counts from the LAST reply of the person", async () => {
    const first = new Date(Date.now() - 30 * 60_000);
    const second = new Date(Date.now() - 5 * 60_000);
    await customerWrites(505);
    await attendantWrites(505, first);
    await attendantWrites(505, second);
    const row = await pendingIdle(505);
    expect(row?.runAt.getTime()).toBe(
      Math.floor(second.getTime() / 1000) * 1000 + HOURS * HOUR_MS,
    );
  });

  test("a resolve retires the row: the resolution's own pass is the one that runs", async () => {
    await customerWrites(506);
    await attendantWrites(506, new Date());
    expect(await pendingIdle(506)).not.toBeNull();
    await resolves(506);
    expect(await pendingIdle(506)).toBeNull();
    const resolveRow = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(thread(506), agentId),
      },
      select: { status: true },
    });
    expect(resolveRow?.status).toBe("PENDING");
  });

  test("past the deadline the drain runs ONE observation, reason idle, that answers nobody", async () => {
    await customerWrites(507);
    const replyId = await attendantWrites(
      507,
      new Date(Date.now() - HOURS * HOUR_MS - 60_000),
    );
    const before = (await observeLines(507)).length;
    const run = await drain(507);
    expect(run.claimed).toBe(1);
    expect(run.modelCalls).toBeGreaterThan(0);
    expect(run.sends).toBe(0);
    const lines = (await observeLines(507)).slice(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe("ok");
    expect(
      (lines[0]?.detail as Record<string, unknown> | undefined)?.reason,
    ).toBe("idle");
    expect(customerFacing).toEqual([]);
    // Done once: the drain finds nothing more, and the same reply delivered again (a redelivery, a
    // recovery after a restart) arms nothing new.
    expect((await drain(507)).claimed).toBe(0);
    await attendantWrites(
      507,
      new Date(Date.now() - HOURS * HOUR_MS - 60_000),
      { id: replyId },
    );
    expect(await pendingIdle(507)).toBeNull();
    expect((await drain(507)).claimed).toBe(0);
    expect((await observeLines(507)).slice(before)).toHaveLength(1);
  });

  test("before the deadline the drain claims nothing", async () => {
    await customerWrites(508);
    await attendantWrites(508, new Date(Date.now() - 10 * 60_000));
    expect((await drain(508)).claimed).toBe(0);
    expect(await pendingIdle(508)).not.toBeNull();
  });

  test("a pass switched off after the arm runs nothing when it comes due", async () => {
    await customerWrites(509);
    await attendantWrites(509, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: { ...ON_RESOLVE, idle: { enabled: false, hours: 2 } },
        },
      },
    });
    const before = (await observeLines(509)).length;
    const run = await drain(509);
    expect(run.claimed).toBe(1);
    expect(run.modelCalls).toBe(0);
    expect((await observeLines(509)).slice(before)).toHaveLength(0);
  });

  test("an agent switched off before the deadline observes nothing", async () => {
    await customerWrites(510);
    await attendantWrites(510, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    await suDb.agent.update({
      where: { id: agentId },
      data: { enabled: false },
    });
    const before = (await observeLines(510)).length;
    const run = await drain(510);
    expect(run.modelCalls).toBe(0);
    expect((await observeLines(510)).slice(before)).toHaveLength(0);
    expect(run.sends).toBe(0);
  });

  // The retirement is the receiver's, and a customer message it never saw (the agent was off when
  // it came) is still in the conversation the tick reads: the tick does not observe an answered one.
  test("a tick that finds the customer spoke last observes nothing", async () => {
    await customerWrites(511);
    await attendantWrites(511, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    const before = (await observeLines(511)).length;
    const run = await drain(511, { customerLast: true });
    expect(run.claimed).toBe(1);
    expect(run.modelCalls).toBe(0);
    expect((await observeLines(511)).slice(before)).toHaveLength(0);
  });

  test("an agent that looks at every burst gets the inactivity pass too", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: {
            analysis: "incremental",
            idle: { enabled: true, hours: HOURS },
          },
        },
      },
    });
    await customerWrites(512);
    // The customer's burst has its own row; the reply arms the idle one beside it.
    await attendantWrites(512, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    expect(await pendingIdle(512)).not.toBeNull();
    await suDb.schedulerJob.updateMany({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(thread(512), agentId),
      },
      data: { status: "DONE" },
    });
    const before = (await observeLines(512)).length;
    const run = await drain(512);
    expect(run.claimed).toBe(1);
    const lines = (await observeLines(512)).slice(before);
    expect(lines).toHaveLength(1);
    expect(
      (lines[0]?.detail as Record<string, unknown> | undefined)?.reason,
    ).toBe("idle");
  });

  test("a conversation the contact gate keeps from the agent is not armed", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: ON_RESOLVE,
          contactAuth: {
            enabled: true,
            rule: {
              kind: "conversation_type",
              type: "individual",
              effect: "exclude",
            },
          },
        },
      },
    });
    await customerWrites(513);
    await attendantWrites(513, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    expect(await pendingIdle(513)).toBeNull();
  });
  test("a reply stamped in the future counts from now, not from its own clock", async () => {
    const before = Date.now();
    await customerWrites(514);
    await attendantWrites(514, new Date(before + 5 * HOUR_MS));
    const after = Date.now();
    const row = await pendingIdle(514);
    expect(row).not.toBeNull();
    const due = row?.runAt.getTime() ?? 0;
    expect(due).toBeGreaterThanOrEqual(before + HOURS * HOUR_MS - 1000);
    expect(due).toBeLessThanOrEqual(after + HOURS * HOUR_MS);
  });

  test("a conversation found resolved when the row comes due observes nothing", async () => {
    await customerWrites(515);
    await attendantWrites(515, new Date(Date.now() - HOURS * HOUR_MS - 60_000));
    // Resolved without the receiver seeing it (a lost delivery): the row is still there.
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: 515 },
      data: { status: "resolved" },
    });
    const before = (await observeLines(515)).length;
    const run = await drain(515);
    expect(run.claimed).toBe(1);
    expect(run.modelCalls).toBe(0);
    expect((await observeLines(515)).slice(before)).toHaveLength(0);
  });

  test("a control command typed by a person arms nothing", async () => {
    await customerWrites(516);
    await attendantWrites(516, new Date(Date.now() - 60_000), {
      content: "/teste",
    });
    expect(await idleRow(516)).toBeNull();
  });

  test("the arm itself refuses a pass that is switched off", async () => {
    const res = await armObserveIdle({
      tenantId,
      instanceId,
      conversationId: 517,
      agentId,
      cfg: readMonitoringConfig({ idle: { enabled: false, hours: HOURS } }),
      base: appDb,
      atMessageId: 1,
      messageAt: new Date(),
    });
    expect(res).toBe("off");
    expect(await idleRow(517)).toBeNull();
  });
});
