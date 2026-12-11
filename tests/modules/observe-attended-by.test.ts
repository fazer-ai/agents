import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import {
  monitoringReaderKeys,
  observationToForm,
  observationToStored,
} from "@/client/pages/agents/observationFormState";
import { chatwootThreadId } from "@/graph/checkpointer";
import { assertSettingsClosedValues } from "@/modules/agents/service";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  normalizeChatwootEvent,
  previousStatusOf,
} from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import {
  armObserve,
  observeDedupeKey,
  observeNoteDedupeKey,
  runObserve,
} from "@/modules/observe/job";
import {
  attendanceAllows,
  attendanceOf,
  readMonitoringConfig,
} from "@/modules/observe/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { ScriptedCaptureModel } from "../utils/scripted-models";

// WHO IS ATTENDING (docs/chatwoot.md, "Who is attending"): `monitoring.attendedBy` keeps a
// watcher off the conversations the other side is handling, before any model call.

describe("the setting and the reading", () => {
  test("an agent that never set it reads `any`, and so does a value nobody knows", () => {
    expect(readMonitoringConfig({ monitoring: {} }).attendedBy).toBe("any");
    expect(readMonitoringConfig({}).attendedBy).toBe("any");
    expect(
      readMonitoringConfig({ monitoring: { attendedBy: "bots" } }).attendedBy,
    ).toBe("any");
    expect(
      readMonitoringConfig({ monitoring: { attendedBy: "human" } }).attendedBy,
    ).toBe("human");
    expect(
      readMonitoringConfig({ monitoring: { attendedBy: "ai" } }).attendedBy,
    ).toBe("ai");
  });

  const observer = { ownAgentBotId: 77, isInboxResponder: false };
  const responder = { ownAgentBotId: 77, isInboxResponder: true };

  test("`pending` held by another bot is the AI; everything else is a person", () => {
    const at = (
      status: string | null,
      assigneeType: string | null,
      assigneeId: number | null,
      w = observer,
    ) => attendanceOf({ status, assigneeType, assigneeId }, w);
    expect(at("pending", "AgentBot", 12)).toBe("ai");
    expect(at("pending", null, null)).toBe("ai");
    expect(at("open", "AgentBot", 12)).toBe("human");
    expect(at("open", null, null)).toBe("human");
    expect(at("snoozed", null, null)).toBe("human");
    expect(at("pending", "User", 3)).toBe("human");
    // The watcher's own bot holds new conversations without answering any.
    expect(at("pending", "AgentBot", 77)).toBe("human");
    expect(at("pending", null, null, responder)).toBe("human");
    // ...but another bot on an inbox it is the responder of is still an AI attending.
    expect(at("pending", "AgentBot", 12, responder)).toBe("ai");
  });

  test("`any` lets everything through, the others only their side, and an unknown reading runs", () => {
    const cfg = (attendedBy: string) =>
      readMonitoringConfig({ monitoring: { attendedBy } });
    for (const a of ["human", "ai", null] as const)
      expect(attendanceAllows(cfg("any"), a)).toBe(true);
    expect(attendanceAllows(cfg("human"), "human")).toBe(true);
    expect(attendanceAllows(cfg("human"), "ai")).toBe(false);
    expect(attendanceAllows(cfg("ai"), "ai")).toBe(true);
    expect(attendanceAllows(cfg("ai"), "human")).toBe(false);
    expect(attendanceAllows(cfg("human"), null)).toBe(true);
  });

  test("the status a resolve moved from is read off `changed_attributes`", () => {
    expect(
      previousStatusOf([
        { updated_at: { previous_value: 1, current_value: 2 } },
        { status: { previous_value: "pending", current_value: "resolved" } },
      ]),
    ).toBe("pending");
    expect(previousStatusOf(undefined)).toBeNull();
    expect(previousStatusOf([{ status: {} }])).toBeNull();
    expect(previousStatusOf({ status: { previous_value: "open" } })).toBeNull();
  });

  test("the write boundary takes the three values and refuses anything else", () => {
    for (const attendedBy of ["any", "human", "ai"])
      expect(() =>
        assertSettingsClosedValues({ monitoring: { attendedBy } }, {}),
      ).not.toThrow();
    expect(() =>
      assertSettingsClosedValues({ monitoring: { attendedBy: "bots" } }, {}),
    ).toThrow();
  });

  test("the console's form carries it both ways, and the reader's keys include it", () => {
    expect(monitoringReaderKeys()).toContain("attendedBy");
    const form = observationToForm({ monitoring: { attendedBy: "human" } });
    expect(form.attendedBy).toBe("human");
    expect(observationToStored({ ...form, attendedBy: "ai" }).attendedBy).toBe(
      "ai",
    );
    expect(observationToForm({}).attendedBy).toBe("any");
  });
});

// ---------------------------------------------------------------------------------------------
// Against a database: the arm, the tick and the receiver's resolve.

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

// Inbox A is answered by an AI agent and watched by the monitor; on inbox B the monitor is the
// inbox's own agent.
const INBOX_A = 1984;
const INBOX_B = 1985;
const MONITOR_BOT = 19_840;
const AI_BOT = 19_841;
let tenantId = 0n;
let instanceId = 0n;
let monitorId = 0n;
let inboxA = 0n;
let inboxB = 0n;
let nextConv = 19_840_000;
let deliverySeq = 0;
const realFetch = globalThis.fetch;

function stubClient(messages: unknown[]): ChatwootClient {
  return {
    getMessages: async () => ({ payload: messages }),
    getConversationLabels: async () => [],
    setConversationLabels: async () => ({}),
    sendPrivateNote: async () => ({}),
    sendMessage: async () => ({}),
    toggleTyping: async () => ({}),
    toggleStatus: async () => ({}),
    assignConversation: async () => ({}),
  } as unknown as ChatwootClient;
}

const fromCustomer = (id: number, content: string) => ({
  id,
  content,
  message_type: 0,
  private: false,
  attachments: [],
});
const note = (id: number, content: string) => ({
  id,
  content,
  message_type: 1,
  private: true,
  attachments: [],
  sender: { type: "user", id: 3, name: "Ana" },
});

describe.skipIf(!dbUp)("who is attending, against a database", () => {
  beforeAll(async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    const t = await suDb.tenant.create({
      data: { name: "ATTENDED", slug: `attended-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 1984,
      baseUrl: "https://chat.attended.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const monitor = await suDb.agent.create({
      data: {
        tenantId,
        name: "Monitor",
        systemPrompt: "Você acompanha as conversas da equipe.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: {},
      },
    });
    monitorId = monitor.id;
    const sdr = await suDb.agent.create({
      data: {
        tenantId,
        name: "SDR",
        systemPrompt: "Você atende os clientes.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "production",
        settings: {},
      },
    });
    for (const [agentId, bot, name] of [
      [monitorId, MONITOR_BOT, "Monitor"],
      [sdr.id, AI_BOT, "SDR"],
    ] as const)
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
          chatwootAgentBotId: bot,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `attended-${name}-${process.pid}`,
          name,
        },
      });
    inboxA = (
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX_A,
          name: "Vendas",
          agentId: sdr.id,
        },
      })
    ).id;
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: inboxA, agentId: monitorId },
    });
    inboxB = (
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX_B,
          name: "Pós-venda",
          agentId: monitorId,
        },
      })
    ).id;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (!dbUp) return;
    for (const table of [
      "full_detail_refs",
      "full_detail_contents",
      "execution_logs",
      "llm_usage",
      "outbound_events",
      "audit_logs",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "flow_logs",
      "conversations",
      "inbox_observers",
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

  const setMonitoring = (monitoring: Record<string, unknown>) =>
    suDb.agent.update({
      where: { id: monitorId },
      data: { settings: { monitoring } as never },
    });
  const cfgOf = (monitoring: Record<string, unknown>) =>
    readMonitoringConfig({ monitoring });

  async function seedConversation(
    held: {
      status: string;
      assigneeType?: string | null;
      assigneeId?: number | null;
    },
    inbox: "A" | "B" = "A",
  ) {
    const convId = nextConv++;
    const row = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: held.status,
        assigneeType: held.assigneeType ?? null,
        assigneeId: held.assigneeId ?? null,
        inboxId: inbox === "A" ? inboxA : inboxB,
        threadId: chatwootThreadId(tenantId, instanceId, convId),
      },
      select: { id: true },
    });
    return { convId, rowId: row.id };
  }
  const heldBy = (convId: number, held: Record<string, unknown>) =>
    suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: convId },
      data: held,
    });

  const mainRow = (convId: number) =>
    suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(
          chatwootThreadId(tenantId, instanceId, convId),
          monitorId,
        ),
      },
      select: { status: true, payload: true },
    });
  const noteRow = (convId: number) =>
    suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeNoteDedupeKey(
          chatwootThreadId(tenantId, instanceId, convId),
          monitorId,
        ),
      },
      select: { status: true, payload: true },
    });

  const arm = (
    convId: number,
    reason: "burst" | "resolved" | "note",
    monitoring: Record<string, unknown>,
    extra: { previousStatus?: string | null; mark?: number } = {},
  ) =>
    armObserve({
      tenantId,
      instanceId,
      conversationId: convId,
      agentId: monitorId,
      reason,
      cfg: cfgOf(monitoring),
      atMessageId: reason === "resolved" ? null : convId,
      ...(reason === "note" ? { noteMessageId: convId } : {}),
      ...extra,
      base: appDb,
    });

  const aiHolds = {
    status: "pending",
    assigneeType: "AgentBot",
    assigneeId: AI_BOT,
  };
  const personHolds = { status: "open", assigneeType: "User", assigneeId: 3 };

  test("a burst while the AI attends arms nothing under `human`, and does under `any`", async () => {
    const a = await seedConversation(aiHolds);
    expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe("off");
    expect(await mainRow(a.convId)).toBeNull();
    expect(await arm(a.convId, "burst", {})).toBe("armed");
    const b = await seedConversation(personHolds);
    expect(await arm(b.convId, "burst", { attendedBy: "human" })).toBe("armed");
  });

  test("`ai` is the mirror image: a person attending arms nothing", async () => {
    const a = await seedConversation(personHolds);
    expect(await arm(a.convId, "burst", { attendedBy: "ai" })).toBe("off");
    const b = await seedConversation({ status: "open" });
    expect(await arm(b.convId, "burst", { attendedBy: "ai" })).toBe("off");
    const c = await seedConversation(aiHolds);
    expect(await arm(c.convId, "burst", { attendedBy: "ai" })).toBe("armed");
  });

  test("on the inbox the monitor itself is bound to, its own pending conversations are the team's", async () => {
    const a = await seedConversation(
      { status: "pending", assigneeType: "AgentBot", assigneeId: MONITOR_BOT },
      "B",
    );
    expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe("armed");
    const b = await seedConversation({ status: "pending" }, "B");
    expect(await arm(b.convId, "burst", { attendedBy: "ai" })).toBe("off");
  });

  const runBurst = async (convId: number, model: ScriptedCaptureModel) =>
    runObserve(
      tenantId,
      {
        instanceId,
        conversationId: convId,
        agentId: monitorId,
        reason: "burst",
        atMessageId: convId,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([fromCustomer(convId, "Quero fechar o pedido.")]),
        makeModel: () => model as never,
      },
    );
  const observeLines = (rowId: bigint) =>
    flowLogRows(suDb, {
      where: { conversationId: rowId, stage: "observe" },
      orderBy: { id: "asc" },
      select: { status: true, level: true, detail: true },
    });

  test("a window that spans a handoff to the AI is asked again at the tick, before the model", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(personHolds);
    expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe("armed");
    // The conversation went back to the AI inside the window.
    await heldBy(a.convId, aiHolds);
    const model = new ScriptedCaptureModel([{ reply: "" }]);
    expect(await runBurst(a.convId, model)).toEqual({ outcome: "done" });
    expect(model.seen.length).toBe(0);
    const lines = await observeLines(a.rowId);
    expect(lines.at(-1)?.status).toBe("skipped");
    expect(lines.at(-1)?.detail).toMatchObject({
      skipped: "attended_by",
      attendedBy: "human",
      attendance: "ai",
    });
  });

  test("a window that spans a handoff to a person runs under `human`", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(aiHolds);
    // Armed while the setting was `any`, then a person took over before the tick.
    expect(await arm(a.convId, "burst", {})).toBe("armed");
    await heldBy(a.convId, personHolds);
    const model = new ScriptedCaptureModel([{ reply: "" }]);
    await runBurst(a.convId, model);
    expect(model.seen.length).toBeGreaterThan(0);
  });

  test("a setting changed after the arm is the one the tick asks", async () => {
    await setMonitoring({});
    const a = await seedConversation(aiHolds);
    expect(await arm(a.convId, "burst", {})).toBe("armed");
    await setMonitoring({ attendedBy: "human" });
    const model = new ScriptedCaptureModel([{ reply: "" }]);
    await runBurst(a.convId, model);
    expect(model.seen.length).toBe(0);
    await setMonitoring({});
    const again = new ScriptedCaptureModel([{ reply: "" }]);
    await runBurst(a.convId, again);
    expect(again.seen.length).toBeGreaterThan(0);
  });

  test("a resolve is asked about who attended before it, and records it for the tick", async () => {
    const human = { attendedBy: "human" };
    const a = await seedConversation({ ...aiHolds, status: "resolved" });
    expect(
      await arm(a.convId, "resolved", human, {
        previousStatus: "pending",
        mark: 1,
      }),
    ).toBe("off");
    expect(await mainRow(a.convId)).toBeNull();
    // A person had taken it before the resolve: armed, with who attended carried on the row.
    expect(
      await arm(a.convId, "resolved", human, {
        previousStatus: "open",
        mark: 2,
      }),
    ).toBe("armed");
    expect((await mainRow(a.convId))?.payload).toMatchObject({
      reason: "resolved",
      attendedBefore: "human",
    });
    // A delivery that cannot place the previous status leaves the arm to the one that can.
    const b = await seedConversation({ ...aiHolds, status: "resolved" });
    expect(
      await arm(b.convId, "resolved", human, { previousStatus: null, mark: 1 }),
    ).toBe("off");
    // ...under `any` it arms as before.
    expect(
      await arm(b.convId, "resolved", {}, { previousStatus: null, mark: 1 }),
    ).toBe("armed");
  });

  test("the resolve tick asks the attendance its arm recorded, not the resolved mirror", async () => {
    const a = await seedConversation({ ...aiHolds, status: "resolved" });
    // Armed under `any` with the AI attending before the resolve; then switched to `human`.
    await setMonitoring({});
    expect(
      await arm(
        a.convId,
        "resolved",
        {},
        { previousStatus: "pending", mark: 1 },
      ),
    ).toBe("armed");
    expect((await mainRow(a.convId))?.payload).toMatchObject({
      attendedBefore: "ai",
    });
    await setMonitoring({ attendedBy: "human" });
    const model = new ScriptedCaptureModel([{ reply: "" }]);
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: a.convId,
        agentId: monitorId,
        reason: "resolved",
        atMessageId: null,
        attendedBefore: "ai",
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([fromCustomer(a.convId, "Obrigado!")]),
        makeModel: () => model as never,
      },
    );
    expect(model.seen.length).toBe(0);
    expect((await observeLines(a.rowId)).at(-1)?.detail).toMatchObject({
      skipped: "attended_by",
      attendance: "ai",
    });
    await setMonitoring({});
  });

  test("a note from a person is answered whoever is attending", async () => {
    const monitoring = { attendedBy: "human", notes: { trigger: "all" } };
    await setMonitoring(monitoring);
    const a = await seedConversation(aiHolds);
    expect(await arm(a.convId, "note", monitoring)).toBe("armed");
    expect((await noteRow(a.convId))?.payload).toMatchObject({
      reason: "note",
    });
    const model = new ScriptedCaptureModel([
      { call: "private_note", args: { content: "visto" } },
      { reply: "" },
    ]);
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: a.convId,
        agentId: monitorId,
        reason: "note",
        atMessageId: a.convId,
        noteIds: [a.convId],
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([note(a.convId, "o que você acha desta?")]),
        makeModel: () => model as never,
      },
    );
    expect(model.seen.length).toBeGreaterThan(0);
    await setMonitoring({});
  });

  async function deliver(
    event: string,
    conversation: Record<string, unknown>,
    agentBotId: number,
  ) {
    deliverySeq += 1;
    const n = normalizeChatwootEvent({ event, ...conversation });
    if (!n) throw new Error("payload did not normalize");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `attended-${process.pid}-${deliverySeq}`,
        event,
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId,
      normalized: n,
      base: appDb,
    });
  }
  const resolvedPayload = (
    convId: number,
    inboxId: number,
    updatedAt: number,
    previous?: string,
  ) => ({
    id: convId,
    inbox_id: inboxId,
    status: "resolved",
    contact_inbox: { id: convId + 500_000 },
    meta: { assignee_type: null, assignee: null },
    channel: "Channel::Api",
    updated_at: updatedAt,
    ...(previous
      ? {
          changed_attributes: [
            { status: { previous_value: previous, current_value: "resolved" } },
          ],
        }
      : {}),
  });

  test("the receiver: a resolve the AI was attending arms nothing under `human`, by either event", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(aiHolds);
    await deliver(
      "conversation_resolved",
      resolvedPayload(a.convId, INBOX_A, 1_000.5),
      MONITOR_BOT,
    );
    await deliver(
      "conversation_status_changed",
      resolvedPayload(a.convId, INBOX_A, 1_000.5, "pending"),
      MONITOR_BOT,
    );
    expect(await mainRow(a.convId)).toBeNull();
    await setMonitoring({});
  });

  test("the receiver: a resolve a person was attending arms under `human`, even after `conversation_resolved` came first", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(personHolds);
    await deliver(
      "conversation_resolved",
      resolvedPayload(a.convId, INBOX_A, 2_000.5),
      MONITOR_BOT,
    );
    await deliver(
      "conversation_status_changed",
      resolvedPayload(a.convId, INBOX_A, 2_000.5, "open"),
      MONITOR_BOT,
    );
    expect((await mainRow(a.convId))?.payload).toMatchObject({
      reason: "resolved",
      attendedBefore: "human",
    });
    await setMonitoring({});
  });

  test("the receiver: on the route that did not move the mirror, the event's own previous status decides", async () => {
    await setMonitoring({ attendedBy: "human" });
    // Another route already mirrored the resolve, so this delivery's transition replaces nothing.
    const a = await seedConversation({ ...personHolds, status: "resolved" });
    await deliver(
      "conversation_status_changed",
      resolvedPayload(a.convId, INBOX_A, 3_000.5, "open"),
      MONITOR_BOT,
    );
    expect((await mainRow(a.convId))?.payload).toMatchObject({
      reason: "resolved",
      attendedBefore: "human",
    });
    await setMonitoring({});
  });

  test("MCP stores the setting and refuses a value nobody knows", async () => {
    const principal: VerifiedToken = {
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    };
    await setMonitoring({ analysis: "on_resolve" });
    const ok = await agentSettingsSet(
      principal,
      {
        agent_id: String(monitorId),
        monitoring: { attendedBy: "human" },
        dry_run: false,
      },
      { base: suDb },
    );
    expect(ok.ok).toBe(true);
    const row = await suDb.agent.findUniqueOrThrow({
      where: { id: monitorId },
      select: { settings: true },
    });
    expect(row.settings).toMatchObject({
      monitoring: { analysis: "on_resolve", attendedBy: "human" },
    });
    const bad = await agentSettingsSet(
      principal,
      {
        agent_id: String(monitorId),
        monitoring: { attendedBy: "bots" },
        dry_run: false,
      } as never,
      { base: suDb },
    );
    expect(bad.ok).toBe(false);
    await setMonitoring({});
  });
});
