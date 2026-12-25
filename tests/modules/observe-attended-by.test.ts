import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIMessage } from "@langchain/core/messages";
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
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import {
  armObserve,
  attendanceNow,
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

  test("`pending` held by a bot that answers is the AI, everything else is a person", () => {
    const at = (
      status: string | null,
      assigneeType: string | null,
      holderAnswers: boolean,
    ) => attendanceOf({ status, assigneeType }, holderAnswers);
    expect(at("pending", "AgentBot", true)).toBe("ai");
    expect(at("pending", null, true)).toBe("ai");
    // A watcher holding it answers nobody.
    expect(at("pending", "AgentBot", false)).toBe("human");
    expect(at("pending", null, false)).toBe("human");
    expect(at("open", "AgentBot", true)).toBe("human");
    expect(at("snoozed", null, true)).toBe("human");
    expect(at("pending", "User", true)).toBe("human");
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
let sdrId = 0n;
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
    sdrId = sdr.id;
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
    extra: { mark?: number } = {},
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

  test("the inbox's responder answers whichever of our bots holds it", async () => {
    const a = await seedConversation(
      { status: "pending", assigneeType: "AgentBot", assigneeId: MONITOR_BOT },
      "B",
    );
    expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe("armed");
    expect(await arm(a.convId, "burst", { attendedBy: "ai" })).toBe("off");
    // On inbox B the bound agent is the monitor itself, so an unassigned pending is the team's.
    const b = await seedConversation({ status: "pending" }, "B");
    expect(await arm(b.convId, "burst", { attendedBy: "ai" })).toBe("off");
    // On inbox A the bound agent is the SDR, which answers.
    const c = await seedConversation({ status: "pending" }, "A");
    expect(await arm(c.convId, "burst", { attendedBy: "human" })).toBe("off");
    // On inbox A the monitor's bot holding it is answered by the inbox's responder, the SDR.
    const d = await seedConversation(
      { status: "pending", assigneeType: "AgentBot", assigneeId: MONITOR_BOT },
      "A",
    );
    expect(await arm(d.convId, "burst", { attendedBy: "human" })).toBe("off");
  });

  test("an answering agent switched off or put on monitoring is no AI attending, a bot nobody here knows is", async () => {
    const a = await seedConversation(aiHolds);
    await suDb.agent.update({ where: { id: sdrId }, data: { enabled: false } });
    try {
      expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe(
        "armed",
      );
    } finally {
      await suDb.agent.update({
        where: { id: sdrId },
        data: { enabled: true },
      });
    }
    await suDb.agent.update({
      where: { id: sdrId },
      data: { mode: "monitoring" },
    });
    try {
      expect(await arm(a.convId, "burst", { attendedBy: "ai" })).toBe("off");
    } finally {
      await suDb.agent.update({
        where: { id: sdrId },
        data: { mode: "production" },
      });
    }
    const b = await seedConversation({ ...aiHolds, assigneeId: 99_999 });
    expect(await arm(b.convId, "burst", { attendedBy: "human" })).toBe("off");
  });

  test("on an inbox with no responder, an unassigned conversation is the team's and a held one its bot's", async () => {
    const inboxC = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 1986,
        name: "Sem agente",
      },
      select: { id: true },
    });
    const convId = nextConv++;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "pending",
        inboxId: inboxC.id,
        threadId: chatwootThreadId(tenantId, instanceId, convId),
      },
    });
    expect(
      await attendanceNow({
        tenantId,
        instanceId,
        conversationId: convId,
        base: appDb,
      }),
    ).toBe("human");
    // ...while the SDR's bot holding a conversation there is answered by the SDR itself.
    const heldId = nextConv++;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: heldId,
        status: "pending",
        assigneeType: "AgentBot",
        assigneeId: AI_BOT,
        inboxId: inboxC.id,
        threadId: chatwootThreadId(tenantId, instanceId, heldId),
      },
    });
    expect(
      await attendanceNow({
        tenantId,
        instanceId,
        conversationId: heldId,
        base: appDb,
      }),
    ).toBe("ai");
  });

  test("after a rebind, the old answering bot still holding it is answered by the new responder", async () => {
    // The SDR's bot holds a pending conversation on inbox B, whose responder is now the monitor.
    const a = await seedConversation(aiHolds, "B");
    expect(await arm(a.convId, "burst", { attendedBy: "human" })).toBe("armed");
    expect(await arm(a.convId, "burst", { attendedBy: "ai" })).toBe("off");
  });

  test("an attendance that cannot be read runs", async () => {
    expect(
      await attendanceNow({
        tenantId,
        instanceId,
        conversationId: 1,
        base: {} as PrismaClient,
      }),
    ).toBeNull();
    // No mirror row either: nothing says the other side holds it.
    expect(
      await attendanceNow({
        tenantId,
        instanceId,
        conversationId: 1_998_400,
        base: appDb,
      }),
    ).toBeNull();
    expect(await arm(1_998_401, "burst", { attendedBy: "human" })).toBe(
      "armed",
    );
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

  test("the fence: a conversation handed to the AI while the model answered gets no write", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(personHolds);
    const notes: string[] = [];
    let n = 0;
    const model = {
      invoke: async () => new AIMessage(""),
      bindTools: () => ({
        invoke: async () => {
          n++;
          if (n > 1) return new AIMessage("");
          await heldBy(a.convId, aiHolds);
          return new AIMessage({
            content: "",
            tool_calls: [
              { name: "private_note", args: { content: "visto" }, id: "c1" },
            ],
          });
        },
      }),
    };
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: a.convId,
        agentId: monitorId,
        reason: "burst",
        atMessageId: a.convId,
      },
      appDb,
      {
        makeClient: async () =>
          ({
            ...stubClient([fromCustomer(a.convId, "Quero fechar o pedido.")]),
            sendPrivateNote: async (_id: number, text: string) => {
              notes.push(text);
              return {};
            },
          }) as unknown as ChatwootClient,
        makeModel: () => model as never,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(n).toBeGreaterThan(0);
    expect(notes).toEqual([]);
    expect((await observeLines(a.rowId)).at(-1)?.detail).toMatchObject({
      skipped: "attended_by",
    });
    await setMonitoring({});
  });

  test("the fence: a watcher's own handoff still assigns after its status change", async () => {
    await setMonitoring({ attendedBy: "ai" });
    await suDb.agent.update({
      where: { id: monitorId },
      data: {
        settings: {
          monitoring: { attendedBy: "ai" },
          handoff: { mode: "pinned", targetAgentId: 7 },
        } as never,
      },
    });
    const a = await seedConversation(aiHolds);
    const assigned: number[] = [];
    const model = new ScriptedCaptureModel([
      {
        call: "handoff_to_human",
        args: { reason: "cliente pediu uma pessoa", customerMessage: "" },
      },
      { reply: "" },
    ]);
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: a.convId,
        agentId: monitorId,
        reason: "burst",
        atMessageId: a.convId,
      },
      appDb,
      {
        makeClient: async () =>
          ({
            ...stubClient([fromCustomer(a.convId, "Quero falar com alguém.")]),
            muted: true,
            // The status webhook lands before the assignment: the mirror already says `open`.
            toggleStatus: async () => {
              await heldBy(a.convId, { status: "open" });
              return {};
            },
            assignToAgent: async (_id: number, agent: number) => {
              assigned.push(agent);
              return {};
            },
          }) as unknown as ChatwootClient,
        makeModel: () => model as never,
      },
    );
    expect(assigned).toEqual([7]);
    await setMonitoring({});
  });

  // The bug it catches: the tick goes on after its transfer or its close, and the status it wrote
  // itself refused the note its prompt asked for next.
  for (const [reason, call, status] of [
    ["burst", "handoff_to_human", "pending"],
    ["burst", "resolve_conversation", "pending"],
    ["resolved", "handoff_to_human", "resolved"],
  ] as const) {
    test(`the fence: a note asked for after the tick's own ${call} is written on a ${reason} tick`, async () => {
      await setMonitoring({ attendedBy: "ai" });
      const a = await seedConversation({ ...aiHolds, status });
      const notes: string[] = [];
      const model = new ScriptedCaptureModel([
        { call, args: { reason: "cliente pediu", customerMessage: "" } },
        { call: "private_note", args: { content: "resumo do caso" } },
        { reply: "" },
      ]);
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: a.convId,
          agentId: monitorId,
          reason,
          atMessageId: reason === "burst" ? a.convId : null,
        },
        appDb,
        {
          makeClient: async () =>
            ({
              ...stubClient([fromCustomer(a.convId, "Pode encerrar.")]),
              muted: true,
              toggleStatus: async (_id: number, to: string) => {
                await heldBy(a.convId, { status: to });
                return {};
              },
              sendPrivateNote: async (_id: number, text: string) => {
                notes.push(text);
                return {};
              },
            }) as unknown as ChatwootClient,
          makeModel: () => model as never,
        },
      );
      expect(notes.filter((n) => n.includes("resumo do caso"))).toHaveLength(1);
      const line = (await observeLines(a.rowId)).at(-1);
      expect(line?.status).toBe("ok");
      await setMonitoring({});
    });
  }

  test("the final pass on resolve runs whoever was attending", async () => {
    const human = { attendedBy: "human" };
    await setMonitoring(human);
    const a = await seedConversation({ ...aiHolds, status: "resolved" });
    expect(await arm(a.convId, "resolved", human, { mark: 1 })).toBe("armed");
    // ...also when the mirror still names the AI as the holder when the resolve arms.
    const b = await seedConversation(aiHolds);
    expect(await arm(b.convId, "resolved", human, { mark: 1 })).toBe("armed");
    const model = new ScriptedCaptureModel([{ reply: "" }]);
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: a.convId,
        agentId: monitorId,
        reason: "resolved",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([fromCustomer(a.convId, "Obrigado!")]),
        makeModel: () => model as never,
      },
    );
    expect(model.seen.length).toBeGreaterThan(0);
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
  test("the receiver: a resolve the AI was attending still arms under `human`", async () => {
    await setMonitoring({ attendedBy: "human" });
    const a = await seedConversation(aiHolds);
    await deliver(
      "conversation_resolved",
      {
        id: a.convId,
        inbox_id: INBOX_A,
        status: "resolved",
        contact_inbox: { id: a.convId + 500_000 },
        meta: { assignee_type: null, assignee: null },
        channel: "Channel::Api",
        updated_at: 1_000.5,
      },
      MONITOR_BOT,
    );
    expect((await mainRow(a.convId))?.payload).toMatchObject({
      reason: "resolved",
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
