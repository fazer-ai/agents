import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { ingestHandler } from "@/graph/ingest-job";
import { isProactiveRecord } from "@/graph/markers";
import { buildThreadStateGraph } from "@/graph/thread-state";
import { runScopedOn } from "@/lib/tenancy";
import {
  admitChatwootDelivery,
  resetChatwootAdmissionForTest,
} from "@/modules/chatwoot/delivery-queue";
import { runInDeliverySlot } from "@/modules/chatwoot/delivery-slot";
import {
  type ActionRun,
  runActionTool,
  TOOL_CHANGED,
} from "@/modules/proactive-messages/action";
import {
  resetActionCallsForTest,
  TapNotStarted,
  takeActionCall,
  tryActionCall,
} from "@/modules/proactive-messages/action-limit";
import type { ProactiveConversationActions } from "@/modules/proactive-messages/channel";
import {
  optionKey,
  type ProactiveOption,
} from "@/modules/proactive-messages/definition";
import {
  handleProactiveTap,
  type TapDeps,
} from "@/modules/proactive-messages/tap";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { formatVaultRef, vaultEntryRevision } from "@/modules/vault/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { until } from "../utils/poll";

// A fixed action's short retry and its failure escape (docs/proactive-messages.md, "When the tool
// fails"), against the real database: how many times the tool runs, what the customer gets and when,
// what the conversation gets after the last failure, and what the agent's record says. The clock is a
// fake that the retry's pauses move, and the channel and the tool are fakes that remember what they
// were asked.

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

const SUCCESS = "Consulta confirmada!";
const FAILURE =
  "Não consegui confirmar agora, um atendente vai falar com você.";
const NOW = new Date("2026-12-17T15:00:00Z");

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let inboxDbId = 0n;
let integrationId = 0n;
let toolId = 0n;
let seq = 0;

function actionOption(overrides: Partial<ProactiveOption["behavior"]> = {}) {
  return {
    index: 0,
    text: "Confirmar",
    behavior: {
      type: "action",
      tool: { kind: "http", id: String(toolId) },
      args: { appointment: "{{data.appointment_id}}", who: "{{data.name}}" },
      handoffTeamId: 4,
      labels: ["confirmado"],
      resolve: false,
      reply: { success: SUCCESS, failure: FAILURE, field: null },
      ...overrides,
    },
  } as ProactiveOption;
}

const AGENT_OPTION: ProactiveOption = {
  index: 1,
  text: "Remarcar",
  behavior: { type: "agent" },
};

// One dispatch of its own per test, sent on its own conversation: the template message, the answer
// window, the data, and the conversation as the mirror holds it.
async function seedDispatch(p: {
  options?: ProactiveOption[];
  answerUntil?: Date;
  assigneeType?: string | null;
  assigneeId?: number | null;
  mode?: string;
  testActivatedAt?: Date | null;
  // The inbox the definition names (null: none), and the one the conversation is on.
  definitionInboxId?: bigint | null;
  conversationInboxId?: bigint;
}) {
  const n = ++seq;
  const convId = 17000 + n;
  const contactInboxId = 19000 + n;
  const templateMessageId = 300_000 + n * 10;
  if (p.mode)
    await suDb.agent.update({
      where: { id: agentId },
      data: { mode: p.mode },
    });
  const def = await suDb.proactiveMessageDefinition.create({
    data: {
      tenantId,
      agentId,
      key: `lembrete-${process.pid}-${n}`,
      name: "Lembrete de consulta",
      inboxId:
        p.definitionInboxId === undefined ? inboxDbId : p.definitionInboxId,
      template: {
        name: "lembrete",
        language: "pt_BR",
        category: "UTILITY",
        bodyFields: ["name"],
        headerFields: [],
        buttonFields: [],
      },
      options: (p.options ?? [actionOption(), AGENT_OPTION]) as never,
    },
  });
  const delivery = await suDb.inboundDelivery.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      dedupeKey: `proactive:ev-${process.pid}-${n}`,
      payload: {
        kind: "proactive_message",
        phone: "+5521999990000",
        data: { appointment_id: 4512, name: "Ana", date: "18/12" },
      },
      status: "PROCESSED",
    },
  });
  const conv = await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      inboxId: p.conversationInboxId ?? inboxDbId,
      contactInboxId,
      status: "open",
      threadId: `${tenantId}:${instanceId}:${convId}`,
      assigneeType: p.assigneeType ?? null,
      assigneeId: p.assigneeId ?? null,
      testActivatedAt: p.testActivatedAt ?? null,
    },
  });
  const dispatch = await suDb.proactiveDispatch.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      definitionId: def.id,
      definitionKey: def.key,
      eventId: `ev-${process.pid}-${n}`,
      inboundDeliveryId: delivery.id,
      status: "sent",
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      chatwootMessageId: templateMessageId,
      conversationId: conv.id,
      sentAt: new Date(NOW.getTime() - 3_600_000),
      answerUntil: p.answerUntil ?? new Date(NOW.getTime() + 86_400_000),
    },
  });
  return {
    convId,
    contactInboxId,
    templateMessageId,
    dispatchId: dispatch.id,
    definitionId: def.id,
    conversationRowId: conv.id,
  };
}

// The channel as the customer and the team see it: what was posted, labelled, handed over, closed.
function fakeConversation(live: { heldByPerson?: boolean } = {}) {
  const state = {
    replies: [] as string[],
    handOffs: [] as number[],
    labels: [] as string[][],
    resolved: 0,
  };
  const actions: ProactiveConversationActions = {
    heldByPerson: async () => live.heldByPerson === true,
    findReply: async () => false,
    reply: async (_c, text) => {
      state.replies.push(text);
      return { messageId: 1 };
    },
    handOff: async (_c, teamId) => {
      state.handOffs.push(teamId);
    },
    addLabels: async (_c, labels) => {
      state.labels.push(labels);
    },
    resolve: async () => {
      state.resolved += 1;
    },
  };
  return { state, actions };
}

// The tool as the operator's system sees it: every call with its arguments.
function fakeTool(answer: (args: Record<string, unknown>) => ActionRun) {
  const calls: Array<Record<string, unknown>> = [];
  const keys: Array<string | undefined> = [];
  const revisions: Array<string | undefined> = [];
  const runTool: TapDeps["runTool"] = async (p) => {
    calls.push(p.args);
    keys.push(p.idempotencyKey);
    revisions.push(p.revision);
    return answer(p.args);
  };
  return { calls, keys, revisions, runTool };
}

const succeeds = (): ActionRun => ({
  ok: true,
  toolName: "Confirmar consulta",
  response: { ok: true },
  detail: null,
  sensitive: false,
});

let tapSeq = 0;
function tapOn(
  d: { convId: number; templateMessageId: number },
  buttonId = "Confirmar",
) {
  return {
    conversation: {
      chatwootInstanceId: instanceId,
      chatwootConversationId: d.convId,
    },
    tap: {
      messageId: 700_000 + ++tapSeq,
      inReplyTo: d.templateMessageId,
      buttonId,
      title: buttonId,
    },
  };
}

// The records queued for this conversation's thread, written into a fresh thread as the drain would.
async function threadRecords(contactInboxId: number): Promise<BaseMessage[]> {
  const graphThreadId = contactInboxThreadId(
    tenantId,
    instanceId,
    contactInboxId,
  );
  const saver = new MemorySaver();
  const jobs = (
    await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
  ).filter(
    (j) =>
      j.kind === "INGEST_MESSAGE" &&
      (j.payload as { graphThreadId?: string }).graphThreadId === graphThreadId,
  );
  for (const job of jobs) await ingestHandler(job as never, appDb, saver);
  const state = await buildThreadStateGraph(saver).getState({
    configurable: { thread_id: graphThreadId },
  });
  return ((state.values as { messages?: BaseMessage[] }).messages ??
    []) as BaseMessage[];
}

// As the delivery queue runs it, with a slot of its own.
const queuedTap = (p: Parameters<typeof handleProactiveTap>[0]) =>
  runInDeliverySlot({ leave() {}, async retake() {} }, () =>
    handleProactiveTap(p),
  );

describe.skipIf(!dbUp)("a fixed action that fails", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Taps", slug: `taps-retry-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 72,
      baseUrl: "https://chat.taps-retry.example",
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
      },
    });
    agentId = agent.id;
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 32,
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
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "confirmar_consulta",
        label: "Confirmar consulta",
        method: "POST",
        urlTemplate: "https://agenda.example/confirm",
        allowedHosts: ["agenda.example"],
      },
    });
    toolId = tool.id;
  });

  afterAll(async () => {
    if (!dbUp) return;
    for (const table of [
      "scheduler_jobs",
      "proactive_taps",
      "proactive_dispatches",
      "proactive_message_definitions",
      "inbound_deliveries",
      "integration_instances",
      "tool_definitions",
      "conversations",
      "inboxes",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
    ])
      await suDb
        .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tenantId}`)
        .catch(() => {});
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
  });

  // A clock the retry's pauses move: `sleep` advances it, so a minute of retries takes no real time.
  function fakeClock() {
    let t = NOW.getTime();
    const pauses: number[] = [];
    return {
      pauses,
      now: () => new Date(t),
      advance: (ms: number) => {
        t += ms;
      },
      sleep: async (ms: number) => {
        pauses.push(ms);
        t += ms;
      },
    };
  }

  // A failure the system may answer differently later (a 503), or one it will not (a 404).
  const transient = (detail = "HTTP 503: indisponível"): ActionRun =>
    ({
      ok: false,
      toolName: "Confirmar consulta",
      response: null,
      detail,
      sensitive: false,
      transient: true,
      retryAfterMs: null,
    }) as ActionRun;
  const definite = (): ActionRun =>
    ({
      ok: false,
      toolName: "Confirmar consulta",
      response: null,
      detail: "HTTP 404: não encontrado",
      sensitive: false,
      transient: false,
      retryAfterMs: null,
    }) as ActionRun;

  function escapeOption(overrides: Record<string, unknown> = {}) {
    return actionOption({
      handoffTeamId: 11,
      labels: ["confirmada"],
      resolve: true,
      onFailure: { labels: ["pendente"], handoffTeamId: 22 },
      ...overrides,
    } as never);
  }

  test("a 503 then a 502 then a 200: three calls with the same arguments, silence until the success, then only the success's steps", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const answers = [transient(), transient("HTTP 502"), succeeds()];
    const repliesAtCall: number[] = [];
    const tool = fakeTool(() => {
      repliesAtCall.push(conv.state.replies.length);
      return answers.shift() as ActionRun;
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(tool.calls).toHaveLength(3);
    expect(new Set(tool.calls.map((c) => JSON.stringify(c))).size).toBe(1);
    expect(repliesAtCall).toEqual([0, 0, 0]);
    expect(conv.state.replies).toEqual([SUCCESS]);
    expect(conv.state.labels).toEqual([["confirmada"]]);
    expect(conv.state.handOffs).toEqual([11]);
    expect(conv.state.resolved).toBe(1);
    // About a minute: the second call after ~10 s, the third ~30 s after the first.
    expect(clock.pauses).toEqual([10_000, 20_000]);
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    const text = String(record?.content);
    expect(text).toContain("concluída com sucesso");
    expect(text).toContain("Tentativas: 3");
    const tap = await suDb.proactiveTap.findFirst({
      where: { dispatchId: d.dispatchId },
    });
    expect(tap?.outcome).toBe("succeeded");
  });

  // A system that deduplicates needs one key for the retries of a tap and another for a new tap; and
  // the calls after the first carry the revision the first one read.
  test("every call of one tap carries the same idempotency key and the first call's revision, and another tap gets another key", async () => {
    const keysOf = async () => {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const clock = fakeClock();
      const answers = [
        { ...transient(), revision: "r1" },
        { ...transient(), revision: "r2" },
        succeeds(),
      ];
      const tool = fakeTool(() => answers.shift() as ActionRun);
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: clock.now,
          sleep: clock.sleep,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      });
      expect(tool.revisions).toEqual([undefined, "r1", "r1"]);
      return tool.keys;
    };
    const first = await keysOf();
    expect(first).toHaveLength(3);
    expect(first[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(first).size).toBe(1);
    const second = await keysOf();
    expect(second[0]).not.toBe(first[0]);
  });

  test("a system that keeps failing: the default three calls, one failure text, then the failure's labels and team, never the success's", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const tool = fakeTool(() => transient());
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(tool.calls).toHaveLength(3);
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.labels).toEqual([["pendente"]]);
    expect(conv.state.handOffs).toEqual([22]);
    expect(conv.state.resolved).toBe(0);
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    const text = String(record?.content);
    expect(text).toContain("Resultado: falhou");
    expect(text).toContain("Tentativas: 3");
    expect(text).toContain("pendente");
    const tap = await suDb.proactiveTap.findFirst({
      where: { dispatchId: d.dispatchId },
    });
    expect(tap?.outcome).toBe("failed");
  });

  // A business system that is down must not hold the slots every other conversation is answered from:
  // with one slot, another delivery runs during the call and during the pause, and the tap's answer
  // waits for the slot like any other work on the conversation.
  test("another delivery runs while the tool is called and while the retry pauses", async () => {
    resetChatwootAdmissionForTest(1);
    resetActionCallsForTest(1);
    try {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const clock = fakeClock();
      let seq = 0n;
      const another = () =>
        new Promise<void>((resolve) => {
          admitChatwootDelivery(900n + ++seq, async () => resolve());
        });
      const ran: string[] = [];
      let release = () => {};
      let verdict = "";
      admitChatwootDelivery(1n, async () => {
        verdict = await handleProactiveTap({
          tenantId,
          ...tapOn(d),
          base: appDb,
          deps: {
            now: clock.now,
            sleep: async (ms) => {
              await another();
              ran.push("pause");
              await clock.sleep(ms);
            },
            actions: () => conv.actions,
            runTool: async () => {
              await another();
              ran.push("call");
              if (ran.length < 5) return transient();
              admitChatwootDelivery(
                2n,
                () =>
                  new Promise<void>((r) => {
                    release = r;
                    ran.push("busy");
                  }),
              );
              return transient();
            },
          },
        });
      });
      await until("the slot to be taken by another", () =>
        ran.includes("busy"),
      );
      await Bun.sleep(20);
      expect(conv.state.replies).toEqual([]);
      release();
      await until("the tap to end", () => verdict !== "");
      expect(ran).toEqual(["call", "pause", "call", "pause", "call", "busy"]);
      expect(conv.state.replies).toEqual([FAILURE]);
      expect(conv.state.handOffs).toEqual([22]);
    } finally {
      resetChatwootAdmissionForTest();
      resetActionCallsForTest();
    }
  });

  // Freed from the slots, a crowd of taps would otherwise all call a system that is already down.
  test("no more calls than the limit run at once, a pause holds none, and the wait for a turn takes no retry", async () => {
    resetActionCallsForTest(1);
    try {
      const clock = fakeClock();
      let running = 0;
      let peak = 0;
      let calls = 0;
      const tap = async () => {
        const d = await seedDispatch({ options: [escapeOption()] });
        const conv = fakeConversation();
        await queuedTap({
          tenantId,
          ...tapOn(d),
          base: appDb,
          deps: {
            now: clock.now,
            // Each tap's own pause; the shared clock moves with the calls.
            sleep: async () => {},
            actions: () => conv.actions,
            runTool: async () => {
              peak = Math.max(peak, ++running);
              calls++;
              // A system that never answers: each call takes its whole timeout.
              await Bun.sleep(2);
              clock.advance(20_000);
              running--;
              return transient();
            },
          },
        });
        return conv.state.replies;
      };
      const replies = await Promise.all([tap(), tap(), tap(), tap()]);
      expect(peak).toBe(1);
      expect(calls).toBe(12);
      expect(replies).toEqual([[FAILURE], [FAILURE], [FAILURE], [FAILURE]]);
    } finally {
      resetActionCallsForTest();
    }
  });

  test("a /reset while the tap waits for its first call's turn: nothing runs for it", async () => {
    resetActionCallsForTest(1);
    try {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const tool = fakeTool(() => succeeds());
      const release = await takeActionCall();
      const tap = tapOn(d);
      let asked = 0;
      const verdict = queuedTap({
        tenantId,
        ...tap,
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          stopping: () => ++asked === 0,
          ...tool,
        },
      });
      // Asked once for a free turn and once more to wait for one.
      await until("the tap to wait for its turn", () => asked >= 2);
      await suDb.conversation.update({
        where: { id: d.conversationRowId },
        data: { resetAtMessageId: tap.tap.messageId + 1 },
      });
      release?.();
      expect(await verdict).toBe("none");
      expect(tool.calls).toHaveLength(0);
      expect(conv.state.replies).toEqual([]);
    } finally {
      resetActionCallsForTest();
    }
  });

  // A row left `running` would close the option for good, with the customer never answered.
  test("a shutdown while the tap waits for its first call's turn leaves no row, so a later process answers it", async () => {
    resetActionCallsForTest(1);
    try {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const tool = fakeTool(() => succeeds());
      const release = await takeActionCall();
      const tap = tapOn(d);
      const deps = { now: () => NOW, actions: () => conv.actions, ...tool };
      await expect(
        queuedTap({
          tenantId,
          ...tap,
          base: appDb,
          deps: { ...deps, stopping: () => true },
        }),
      ).rejects.toBeInstanceOf(TapNotStarted);
      expect(conv.state.replies).toEqual([]);
      release?.();
      expect(
        await handleProactiveTap({ tenantId, ...tap, base: appDb, deps }),
      ).toBe("consumed");
      expect(tool.calls).toHaveLength(1);
      expect(conv.state.replies).toEqual([SUCCESS]);
    } finally {
      resetActionCallsForTest();
    }
  });

  // The calls a shutdown cuts give their turns to the taps that wait: the action would run for none of
  // them, and its row would close the option.
  test("a turn that comes once the process is stopping runs nothing and leaves no row", async () => {
    resetActionCallsForTest(1);
    try {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const tool = fakeTool(() => succeeds());
      const release = await takeActionCall();
      let draining = false;
      const verdict = queuedTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          stopping: () => draining,
          ...tool,
        },
      }).catch((err) => err);
      await Bun.sleep(20);
      draining = true;
      release?.();
      expect(await verdict).toBeInstanceOf(TapNotStarted);
      expect(tool.calls).toHaveLength(0);
      expect(
        await suDb.proactiveTap.count({ where: { dispatchId: d.dispatchId } }),
      ).toBe(0);
      expect(tryActionCall()).not.toBeNull();
    } finally {
      resetActionCallsForTest();
    }
  });

  test("a tap outside a delivery's slot does not wait for a turn", async () => {
    resetActionCallsForTest(1);
    try {
      const d = await seedDispatch({ options: [escapeOption()] });
      const conv = fakeConversation();
      const clock = fakeClock();
      const tool = fakeTool(() => transient());
      await takeActionCall();
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: clock.now,
          sleep: clock.sleep,
          actions: () => conv.actions,
          ...tool,
        },
      });
      expect(tool.calls).toHaveLength(3);
      expect(conv.state.replies).toEqual([FAILURE]);
    } finally {
      resetActionCallsForTest();
    }
  });

  // A deploy waits a few seconds for the work in flight, less than a pause: a tap cut in its pause
  // would stay running with no answer and no escape, so a shutdown ends the retries at once.
  test("a shutdown during a pause ends the retries: the last failure is answered and escaped", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    let draining = false;
    const tool = fakeTool(() => transient());
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        sleep: async (ms) => {
          await clock.sleep(ms);
          draining = true;
        },
        stopping: () => draining,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.handOffs).toEqual([22]);
    const tap = await suDb.proactiveTap.findFirst({
      where: { dispatchId: d.dispatchId },
    });
    expect(tap?.outcome).toBe("failed");
  });

  test("a pause that ends past the window starts no other call", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const tool = fakeTool(() => transient());
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        // The timer fires a minute late, as it can on a busy or suspended process.
        sleep: async (ms) => clock.sleep(ms + 60_000),
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([FAILURE]);
  });

  test("a 404 is not tried again, and still takes the failure escape", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const tool = fakeTool(definite);
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(tool.calls).toHaveLength(1);
    expect(clock.pauses).toEqual([]);
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.labels).toEqual([["pendente"]]);
    expect(conv.state.handOffs).toEqual([22]);
  });

  test("the retry switched off: one call; the attempts and the window the option sets bound the rest", async () => {
    const off = await seedDispatch({
      options: [
        escapeOption({
          retry: { enabled: false, attempts: 3, windowSeconds: 60 },
        }),
      ],
    });
    const conv = fakeConversation();
    const tool = fakeTool(() => transient());
    const clock = fakeClock();
    const deps = {
      now: clock.now,
      sleep: clock.sleep,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({ tenantId, ...tapOn(off), base: appDb, deps });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([FAILURE]);

    const two = await seedDispatch({
      options: [
        escapeOption({
          retry: { enabled: true, attempts: 2, windowSeconds: 60 },
        }),
      ],
    });
    tool.calls.length = 0;
    await handleProactiveTap({ tenantId, ...tapOn(two), base: appDb, deps });
    expect(tool.calls).toHaveLength(2);

    // A window of 15 s: the first call takes 12 s, and the pause of 10 s would start the next past it.
    const short = await seedDispatch({
      options: [
        escapeOption({
          retry: { enabled: true, attempts: 5, windowSeconds: 15 },
        }),
      ],
    });
    tool.calls.length = 0;
    const slow = fakeTool(() => {
      clock.advance(12_000);
      return transient();
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(short),
      base: appDb,
      deps: { ...deps, runTool: slow.runTool },
    });
    expect(slow.calls).toHaveLength(1);
  });

  test("Retry-After is waited when it fits the window, and ends the retries when it does not", async () => {
    const fits = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const answers = [
      { ...transient("HTTP 429"), retryAfterMs: 25_000 } as ActionRun,
      succeeds(),
    ];
    const tool = fakeTool(() => answers.shift() as ActionRun);
    const deps = {
      now: clock.now,
      sleep: clock.sleep,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({ tenantId, ...tapOn(fits), base: appDb, deps });
    expect(clock.pauses).toEqual([25_000]);
    expect(conv.state.replies).toEqual([SUCCESS]);

    const beyond = await seedDispatch({ options: [escapeOption()] });
    clock.pauses.length = 0;
    const later = fakeTool(
      () => ({ ...transient("HTTP 429"), retryAfterMs: 600_000 }) as ActionRun,
    );
    await handleProactiveTap({
      tenantId,
      ...tapOn(beyond),
      base: appDb,
      deps: { ...deps, runTool: later.runTool },
    });
    expect(later.calls).toHaveLength(1);
    expect(clock.pauses).toEqual([]);
  });

  test("a second tap while the retries run answers nothing and runs nothing: the first one answers once", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    let second: Promise<unknown> | null = null;
    const answers = [transient(), succeeds()];
    const tool = fakeTool(() => answers.shift() as ActionRun);
    const deps = {
      now: clock.now,
      actions: () => conv.actions,
      runTool: tool.runTool,
      sleep: async (ms: number) => {
        // The customer taps again during the pause, and that tap is handled to its end first.
        if (!second) {
          second = handleProactiveTap({
            tenantId,
            ...tapOn(d),
            base: appDb,
            deps: { ...deps, sleep: async () => {} },
          });
          await second;
        }
        await clock.sleep(ms);
      },
    };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(tool.calls).toHaveLength(2);
    expect(conv.state.replies).toEqual([SUCCESS]);
    const taps = await suDb.proactiveTap.findMany({
      where: { dispatchId: d.dispatchId },
      orderBy: { id: "asc" },
    });
    expect(taps.map((t) => t.outcome)).toEqual(["succeeded", "repeat_unsent"]);
    expect(taps[1]?.detail).toBe("the first tap's action was still running");
  });

  // What the customer tapped last is what stands. `at` is when the later taps come: in the pause after a
  // failed call, or while a call runs.
  test.each([
    [
      "Cancelar in a pause",
      "pause",
      ["Cancelar"],
      transient(),
      1,
      ["Cancelada"],
    ],
    [
      "Cancelar and Confirmar again in a pause",
      "pause",
      ["Cancelar", "Confirmar"],
      transient(),
      2,
      ["Cancelada", SUCCESS],
    ],
    [
      "Cancelar during a call that fails",
      "call",
      ["Cancelar"],
      definite(),
      1,
      ["Cancelada"],
    ],
    [
      "Cancelar during a call that works",
      "call",
      ["Cancelar"],
      succeeds(),
      1,
      ["Cancelada", SUCCESS],
    ],
  ] as const)(
    "after a tap on Confirmar, %s",
    async (_n, at, later, first, calls, replies) => {
      const cancel = {
        ...actionOption({
          reply: { success: "Cancelada", failure: "Falhou", field: null },
        }),
        index: 1,
        text: "Cancelar",
      };
      const d = await seedDispatch({ options: [escapeOption(), cancel] });
      const conv = fakeConversation();
      const clock = fakeClock();
      const answers = [first as ActionRun, succeeds()];
      let confirmCalls = 0;
      const tapLater = async () => {
        for (const button of later)
          await handleProactiveTap({
            tenantId,
            ...tapOn(d, button),
            base: appDb,
            deps: {
              now: clock.now,
              actions: () => conv.actions,
              runTool: async () => succeeds(),
            },
          });
      };
      const tap = tapOn(d);
      await handleProactiveTap({
        tenantId,
        ...tap,
        base: appDb,
        deps: {
          now: clock.now,
          actions: () => conv.actions,
          runTool: async () => {
            confirmCalls += 1;
            if (at === "call") await tapLater();
            return answers.shift() as ActionRun;
          },
          sleep: async (ms: number) => {
            if (at === "pause") await tapLater();
            await clock.sleep(ms);
          },
        },
      });
      expect(confirmCalls).toBe(calls);
      expect(conv.state.replies).toEqual([...replies]);
      expect(conv.state.labels.flat()).not.toContain("pendente");
      expect(conv.state.handOffs).not.toContain(22);
      const row = await suDb.proactiveTap.findFirstOrThrow({
        where: { chatwootMessageId: tap.tap.messageId },
      });
      const worked = replies.length === 2;
      expect(row.outcome).toBe(worked ? "succeeded" : "failed");
      if (!worked)
        expect(row.detail).toContain("the customer chose another option");
    },
  );

  // Confirmar fails while the customer taps something else, and `moments` say when that happens.
  async function confirmFails(moments: {
    // The text the first run sent is found in the conversation.
    landed?: boolean;
    // As a later tap looks for that text.
    onFind?: (tapOnce: (button: string) => Promise<unknown>) => Promise<void>;
    during?: (tapOnce: (button: string) => Promise<unknown>) => Promise<void>;
    onReply?: (tapOnce: (button: string) => Promise<unknown>) => Promise<void>;
    // As the read of the customer's last choice comes back.
    onChoiceRead?: (
      tapOnce: (button: string) => Promise<unknown>,
      nth: number,
    ) => Promise<void>;
  }) {
    const cancel = {
      ...actionOption({
        reply: { success: "Cancelada", failure: "Falhou", field: null },
      }),
      index: 1,
      text: "Cancelar",
    };
    const d = await seedDispatch({ options: [escapeOption(), cancel] });
    const conv = fakeConversation();
    const clock = fakeClock();
    let confirmCalls = 0;
    const others = {
      now: clock.now,
      actions: () => ({
        ...conv.actions,
        findReply: async () => {
          await moments.onFind?.(tapOnce);
          return moments.landed === true;
        },
      }),
      runTool: async () => succeeds(),
    };
    const tapOnce = (button: string): Promise<unknown> =>
      handleProactiveTap({
        tenantId,
        ...tapOn(d, button),
        base: appDb,
        deps: others,
      });
    let reads = 0;
    const base = !moments.onChoiceRead
      ? appDb
      : ({
          $extends: (ext: never) => {
            const real = appDb.$extends(ext) as unknown as typeof appDb;
            return {
              $transaction: (
                fn: (tx: unknown) => Promise<unknown>,
                o: object,
              ) => {
                let read = false;
                return real
                  .$transaction((tx) => {
                    const dispatches = new Proxy(tx.proactiveDispatch, {
                      get: (t, k) =>
                        k === "findUnique"
                          ? (args: never) => {
                              read = true;
                              return t.findUnique(args);
                            }
                          : Reflect.get(t, k),
                    });
                    return fn(
                      new Proxy(tx, {
                        get: (t, k) =>
                          k === "proactiveDispatch"
                            ? dispatches
                            : Reflect.get(t, k),
                      }),
                    );
                  }, o)
                  .then(async (v) => {
                    if (read) await moments.onChoiceRead?.(tapOnce, ++reads);
                    return v;
                  });
              },
            };
          },
        } as unknown as typeof appDb);
    const first = tapOn(d);
    await handleProactiveTap({
      tenantId,
      ...first,
      base,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => ({
          ...conv.actions,
          reply: async (
            c: Parameters<typeof conv.actions.reply>[0],
            text: string,
            id: string,
          ) => {
            await moments.onReply?.(tapOnce);
            return conv.actions.reply(c, text, id);
          },
        }),
        runTool: async () => {
          confirmCalls += 1;
          await moments.during?.(tapOnce);
          return definite();
        },
      },
    });
    return {
      conv: conv.state,
      tapOnce,
      calls: () => confirmCalls,
      rows: async () =>
        (
          await suDb.proactiveTap.findMany({
            where: { dispatchId: d.dispatchId },
            orderBy: { chatwootMessageId: "asc" },
          })
        ).map((t) => [t.optionText, t.outcome, t.gaveWayAt !== null]),
      firstDetail: async () =>
        (
          await suDb.proactiveTap.findFirstOrThrow({
            where: { chatwootMessageId: first.tap.messageId },
          })
        ).detail,
      lastDetail: async (optionText: string) =>
        (
          await suDb.proactiveTap.findFirstOrThrow({
            where: { dispatchId: d.dispatchId, optionText },
            orderBy: { chatwootMessageId: "desc" },
          })
        ).detail,
      records: async () =>
        (await threadRecords(d.contactInboxId)).map((m) => String(m.content)),
    };
  }

  test("a return to the first option once its failure gave way gets the failure's text and steps, once, and no new call", async () => {
    const r = await confirmFails({
      during: async (tapOnce) => {
        await tapOnce("Cancelar");
      },
    });
    expect(r.conv.replies).toEqual(["Cancelada"]);
    expect(r.conv.labels.flat()).not.toContain("pendente");
    expect(await r.rows()).toEqual([
      ["Confirmar", "failed", true],
      ["Cancelar", "succeeded", false],
    ]);
    expect(await r.firstDetail()).toContain("chose another option");
    await r.tapOnce("Confirmar");
    expect(await r.firstDetail()).not.toContain("chose another option");
    // The agent reads that the steps were taken, beside the record that said the failure gave way.
    const records = await r.records();
    expect(records.join("\n")).toContain("Etiquetas aplicadas: pendente");
    expect(
      records.filter((c) => c.includes("chose another option")),
    ).toHaveLength(1);
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE]);
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
    expect(r.conv.handOffs.filter((t) => t === 22)).toHaveLength(1);
    await r.tapOnce("Confirmar");
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE, FAILURE]);
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
    expect(r.calls()).toBe(1);
    expect(await r.rows()).toEqual([
      ["Confirmar", "failed", false],
      ["Cancelar", "succeeded", false],
      ["Confirmar", "repeated", false],
      ["Confirmar", "repeated", false],
    ]);
  });

  test("a return that lands as the first run is giving way is answered by it", async () => {
    const r = await confirmFails({
      during: async (tapOnce) => {
        await tapOnce("Cancelar");
      },
      onChoiceRead: async (tapOnce, nth) => {
        // The first read is the one before the tool is called.
        if (nth === 2) await tapOnce("Confirmar");
      },
    });
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE]);
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
    expect(r.conv.handOffs.filter((t) => t === 22)).toHaveLength(1);
    expect(await r.rows()).toEqual([
      ["Confirmar", "failed", false],
      ["Cancelar", "succeeded", false],
      ["Confirmar", "repeat_unsent", false],
    ]);
  });

  test("another option tapped as the failure text goes out leaves its steps out, and a return takes them", async () => {
    let once = false;
    const r = await confirmFails({
      landed: true,
      onReply: async (tapOnce) => {
        if (once) return;
        once = true;
        await tapOnce("Cancelar");
      },
    });
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE]);
    expect(r.conv.labels.flat()).not.toContain("pendente");
    expect(await r.rows()).toEqual([
      ["Confirmar", "failed", true],
      ["Cancelar", "succeeded", false],
    ]);
    await r.tapOnce("Confirmar");
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE, FAILURE]);
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
    expect(r.conv.handOffs.filter((t) => t === 22)).toHaveLength(1);
    // The resend does not write over the record that tells the steps.
    expect((await r.records()).join("\n")).toContain(
      "Etiquetas aplicadas: pendente",
    );
  });

  test("another option tapped while a repeat waits to resend the failure: the resend does not go over it", async () => {
    const r = await confirmFails({});
    expect(r.conv.replies).toEqual([FAILURE]);
    let done = false;
    await runInDeliverySlot(
      {
        leave() {},
        async retake() {
          if (done) return;
          done = true;
          await r.tapOnce("Cancelar");
        },
      },
      () => r.tapOnce("Confirmar"),
    );
    expect(r.conv.replies).toEqual([FAILURE, "Cancelada"]);
  });

  test("another option tapped while a return ends the failure it left: no text over it, and the steps stay owed", async () => {
    let left = false;
    let again = false;
    const r = await confirmFails({
      landed: true,
      onReply: async (tapOnce) => {
        if (left) return;
        left = true;
        await tapOnce("Cancelar");
      },
      onFind: async (tapOnce) => {
        if (again) return;
        again = true;
        await tapOnce("Cancelar");
      },
    });
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE]);
    await r.tapOnce("Confirmar");
    expect(again).toBe(true);
    // The second Cancelar repeats its own text, and nothing of Confirmar comes after it.
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE, "Cancelada"]);
    expect(r.conv.labels.flat()).not.toContain("pendente");
    expect((await r.rows())[0]).toEqual(["Confirmar", "failed", true]);
    expect(await r.lastDetail("Confirmar")).toContain(
      "had given way to another option",
    );
    await r.tapOnce("Confirmar");
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
  });

  test("a tap delivered late does not take the place of a newer one still waiting for its turn", async () => {
    const other = { ...actionOption(), index: 1, text: "Cancelar" };
    const d = await seedDispatch({ options: [escapeOption(), other] });
    const conv = fakeConversation();
    const tool = fakeTool(() => succeeds());
    const late = tapOn(d);
    const noted = {
      lastTapMessageId: tapOn(d, "Cancelar").tap.messageId,
      lastTapOption: "Cancelar",
    };
    // Noted, and with no row yet.
    await suDb.proactiveDispatch.update({
      where: { id: d.dispatchId },
      data: noted,
    });
    const deps = { now: () => NOW, actions: () => conv.actions, ...tool };
    await handleProactiveTap({ tenantId, ...late, base: appDb, deps });
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([]);
    expect(
      await suDb.proactiveDispatch.findUniqueOrThrow({
        where: { id: d.dispatchId },
        select: { lastTapMessageId: true, lastTapOption: true },
      }),
    ).toEqual(noted);
    // The agent is told that nothing ran, not that it ran and failed.
    const [record] = (await threadRecords(d.contactInboxId)).map((m) =>
      String(m.content),
    );
    expect(record).toContain("NÃO foi executada");
    expect(record).toContain("outra opção");
    expect(record).not.toContain("falhou");
  });

  test("a `/reset` before the first call: the action is not run and the option stays free", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const tool = fakeTool(() => succeeds());
    const deps = { now: () => NOW, actions: () => conv.actions, ...tool };
    const first = tapOn(d);
    const reset = {
      where: { id: d.conversationRowId },
      data: { resetAtMessageId: first.tap.messageId },
    };
    await handleProactiveTap({
      tenantId,
      ...first,
      base: appDb,
      deps: {
        ...deps,
        dispense: async () => {
          await suDb.conversation.update(reset);
        },
      },
    });
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([]);
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  // Confirmar arrives after Cancelar was chosen, and `at` runs inside the transaction that ends it unrun,
  // with its row locked and, for `after`, everything already read.
  async function unrunWhile(p: {
    when: "before" | "after";
    at: (d: Awaited<ReturnType<typeof seedDispatch>>) => Promise<void>;
  }) {
    const other = { ...actionOption(), index: 1, text: "Cancelar" };
    const d = await seedDispatch({ options: [escapeOption(), other] });
    const conv = fakeConversation();
    const tool = fakeTool(() => succeeds());
    const deps = { now: () => NOW, actions: () => conv.actions, ...tool };
    const first = tapOn(d);
    await suDb.proactiveDispatch.update({
      where: { id: d.dispatchId },
      data: {
        lastTapMessageId: tapOn(d, "Cancelar").tap.messageId,
        lastTapOption: "Cancelar",
      },
    });
    let reads = 0;
    const base = {
      $extends: (ext: never) => {
        const real = appDb.$extends(ext) as unknown as typeof appDb;
        return {
          $transaction: (fn: (tx: unknown) => Promise<unknown>, o: object) =>
            real.$transaction((tx) => {
              const dispatches = new Proxy(tx.proactiveDispatch, {
                get: (t, k) =>
                  k === "findUnique"
                    ? async (args: never) => {
                        // The first read is the one before the call.
                        const mine = ++reads === 2;
                        if (mine && p.when === "before") await p.at(d);
                        return t.findUnique(args);
                      }
                    : Reflect.get(t, k),
              });
              const taps = new Proxy(tx.proactiveTap, {
                get: (t, k) =>
                  k === "updateMany"
                    ? async (args: { data: { runKey?: null } }) => {
                        if (args.data.runKey === null && p.when === "after")
                          await p.at(d);
                        return t.updateMany(args as never);
                      }
                    : Reflect.get(t, k),
              });
              return fn(
                new Proxy(tx, {
                  get: (t, k) =>
                    k === "proactiveDispatch"
                      ? dispatches
                      : k === "proactiveTap"
                        ? taps
                        : Reflect.get(t, k),
                }),
              );
            }, o),
        };
      },
    } as unknown as typeof appDb;
    const run = () => handleProactiveTap({ tenantId, ...first, base, deps });
    return { d, conv: conv.state, tool, deps, run };
  }

  test("the customer back on the option before it is ended unrun: it is run, once", async () => {
    const r = await unrunWhile({
      when: "before",
      at: async (d) => {
        await suDb.proactiveDispatch.update({
          where: { id: d.dispatchId },
          data: {
            lastTapMessageId: tapOn(d).tap.messageId,
            lastTapOption: "Confirmar",
          },
        });
      },
    });
    expect(await r.run()).toBe("consumed");
    expect(r.tool.calls).toHaveLength(1);
    expect(r.conv.replies).toEqual([SUCCESS]);
  });

  test("a return that finds the option taken by a tap being ended unrun runs it itself", async () => {
    let back: Promise<unknown> | undefined;
    const r = await unrunWhile({
      when: "after",
      at: async (d) => {
        const tap = tapOn(d);
        back = handleProactiveTap({
          tenantId,
          ...tap,
          base: appDb,
          deps: r.deps,
        });
        // Its row is in without the option's key, and it waits for the lock on the first one's.
        await until(
          "the return's row",
          async () =>
            (await suDb.proactiveTap.count({
              where: { chatwootMessageId: tap.tap.messageId },
            })) === 1,
        );
      },
    });
    await r.run();
    await back;
    expect(r.tool.calls).toHaveLength(1);
    expect(r.conv.replies).toEqual([SUCCESS]);
    const rows = await suDb.proactiveTap.findMany({
      where: { dispatchId: r.d.dispatchId },
      orderBy: { chatwootMessageId: "asc" },
      select: { outcome: true },
    });
    expect(rows.map((t) => t.outcome)).toEqual(["failed", "succeeded"]);
  });

  test("a repeat that ends the run a stopped process left, whose text had landed, is recorded as a repeat", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const tool = fakeTool(() => succeeds());
    await suDb.proactiveTap.create({
      data: {
        tenantId,
        dispatchId: d.dispatchId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: tapOn(d).tap.messageId,
        optionIndex: 0,
        optionText: "Confirmar",
        behavior: "action",
        outcome: "running",
        runKey: `${d.dispatchId}:${optionKey("Confirmar")}`,
        claimedAt: new Date(Date.now() - 40 * 60_000),
        ranOk: true,
        toolName: "Confirmar consulta",
        answerText: SUCCESS,
        answerSendId: "sent-before",
      },
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => ({ ...conv.actions, findReply: async () => true }),
        ...tool,
      },
    });
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([SUCCESS]);
    const records = (await threadRecords(d.contactInboxId)).map((m) =>
      String(m.content),
    );
    expect(records.join("\n")).toContain(
      "o cliente recebeu de novo o mesmo texto",
    );
  });

  test("another option still waiting for its call's turn already counts as the choice", async () => {
    resetActionCallsForTest(1);
    try {
      const cancel = {
        ...actionOption({
          reply: { success: "Cancelada", failure: "Falhou", field: null },
        }),
        index: 1,
        text: "Cancelar",
      };
      const d = await seedDispatch({ options: [escapeOption(), cancel] });
      const conv = fakeConversation();
      const deps = { now: () => NOW, actions: () => conv.actions };
      let other: Promise<unknown> | undefined;
      await queuedTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          ...deps,
          // Holds the only turn while the other tap arrives and waits for it.
          runTool: async () => {
            other = queuedTap({
              tenantId,
              ...tapOn(d, "Cancelar"),
              base: appDb,
              deps: { ...deps, runTool: async () => succeeds() },
            });
            for (let i = 0; i < 100; i++) {
              const [row] = await suDb.$queryRaw<Array<{ o: string | null }>>`
                SELECT "last_tap_option" AS o FROM "proactive_dispatches"
                 WHERE "id" = ${d.dispatchId}`;
              if (row?.o === "Cancelar") break;
              await Bun.sleep(20);
            }
            return definite();
          },
        },
      });
      await other;
      expect(conv.state.replies).toEqual(["Cancelada"]);
      expect(conv.state.labels.flat()).not.toContain("pendente");
      expect(conv.state.handOffs).not.toContain(22);
    } finally {
      resetActionCallsForTest();
    }
  });

  test("a customer who leaves and comes back while the failure's end is given reads its text once", async () => {
    let left = false;
    let back = false;
    const r = await confirmFails({
      onReply: async (tapOnce) => {
        if (left) return;
        left = true;
        await tapOnce("Cancelar");
      },
      onChoiceRead: async (tapOnce) => {
        if (!left || back) return;
        back = true;
        await tapOnce("Confirmar");
      },
    });
    expect(back).toBe(true);
    expect(r.conv.replies).toEqual(["Cancelada", FAILURE]);
    expect(r.conv.labels.filter((l) => l.includes("pendente"))).toHaveLength(1);
    expect(r.conv.handOffs.filter((t) => t === 22)).toHaveLength(1);
  });

  test("a tap whose turn or delivery comes after another option was chosen is not run, and a return to it is", async () => {
    const other = { ...actionOption(), index: 1, text: "Cancelar" };
    const d = await seedDispatch({ options: [escapeOption(), other] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const older = tapOn(d, "Cancelar");
    const answers = [transient(), succeeds()];
    let calls = 0;
    const olderTool = fakeTool(() => succeeds());
    const deps = {
      now: clock.now,
      actions: () => conv.actions,
      runTool: olderTool.runTool,
    };
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        ...deps,
        runTool: async () => {
          calls += 1;
          return answers.shift() as ActionRun;
        },
        sleep: async (ms: number) => {
          expect(
            await handleProactiveTap({ tenantId, ...older, base: appDb, deps }),
          ).toBe("consumed");
          await clock.sleep(ms);
        },
      },
    });
    expect(calls).toBe(2);
    expect(olderTool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([SUCCESS]);
    const row = await suDb.proactiveTap.findFirstOrThrow({
      where: { chatwootMessageId: older.tap.messageId },
    });
    expect(row.outcome).toBe("failed");
    expect(row.detail).toContain("chose another option");
    expect(row.finishedAt).not.toBeNull();
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Cancelar"),
      base: appDb,
      deps,
    });
    expect(olderTool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS, SUCCESS]);
  });

  test("another option chosen while this one waits for its first turn: the action is not run", async () => {
    resetActionCallsForTest(1);
    try {
      const other = {
        index: 1,
        text: "Falar com alguém",
        behavior: { type: "agent" },
      };
      const d = await seedDispatch({
        options: [escapeOption(), other as never],
      });
      const conv = fakeConversation();
      const tool = fakeTool(() => succeeds());
      const deps = { now: () => NOW, actions: () => conv.actions, ...tool };
      const release = await takeActionCall();
      const waiting = queuedTap({ tenantId, ...tapOn(d), base: appDb, deps });
      const lastChoice = async () =>
        (
          await suDb.proactiveDispatch.findUniqueOrThrow({
            where: { id: d.dispatchId },
          })
        ).lastTapOption;
      while ((await lastChoice()) !== "Confirmar") await Bun.sleep(10);
      expect(
        await handleProactiveTap({
          tenantId,
          ...tapOn(d, "Falar com alguém"),
          base: appDb,
          deps,
        }),
      ).toBe("agent");
      release?.();
      expect(await waiting).toBe("consumed");
      expect(tool.calls).toEqual([]);
      expect(conv.state.replies).toEqual([]);
      expect(conv.state.labels).toEqual([]);
    } finally {
      resetActionCallsForTest();
    }
  });

  test("a choice handled by a process of an earlier release, which writes only the tap's row, counts", async () => {
    const other = { ...actionOption(), index: 1, text: "Cancelar" };
    const d = await seedDispatch({ options: [escapeOption(), other] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const tool = fakeTool(() => transient());
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        actions: () => conv.actions,
        runTool: tool.runTool,
        sleep: async (ms: number) => {
          await suDb.proactiveTap.create({
            data: {
              tenantId,
              dispatchId: d.dispatchId,
              chatwootInstanceId: instanceId,
              chatwootMessageId: tapOn(d).tap.messageId,
              optionIndex: 1,
              optionText: "Cancelar",
              behavior: "action",
              outcome: "succeeded",
              runKey: `${d.dispatchId}:Cancelar`,
            },
          });
          await clock.sleep(ms);
        },
      },
    });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([]);
    expect(conv.state.labels).toEqual([]);
    // The call that was refused is not counted.
    const first = await suDb.proactiveTap.findFirstOrThrow({
      where: { dispatchId: d.dispatchId, optionText: "Confirmar" },
    });
    expect(first.detail).not.toContain("attempts");
  });

  test.each([{ taps: ["Confirmar"] }, { taps: ["Confirmar", "Cancelar"] }])(
    "a `/reset` during the call, then $taps as the run is being withdrawn: the new tap on it is answered",
    async ({ taps }) => {
      const other = {
        ...actionOption({
          reply: { success: "Cancelada", failure: "Falhou", field: null },
        }),
        index: 1,
        text: "Cancelar",
      };
      const d = await seedDispatch({ options: [escapeOption(), other] });
      const conv = fakeConversation();
      const others = {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: async () => succeeds(),
      };
      const first = tapOn(d);
      let reset = false;
      let tapped = false;
      // The new taps arrive once the run has read that the reset withdrew it.
      const base = {
        $extends: (ext: never) => {
          const real = appDb.$extends(ext) as unknown as typeof appDb;
          return {
            $transaction: async (
              fn: (tx: unknown) => Promise<unknown>,
              o: object,
            ) => {
              const v = await real.$transaction(fn as never, o);
              if (reset && !tapped && v === null) {
                tapped = true;
                for (const button of taps)
                  await handleProactiveTap({
                    tenantId,
                    ...tapOn(d, button),
                    base: appDb,
                    deps: others,
                  });
              }
              return v;
            },
          };
        },
      } as unknown as typeof appDb;
      await handleProactiveTap({
        tenantId,
        ...first,
        base,
        deps: {
          ...others,
          runTool: async () => {
            await suDb.conversation.update({
              where: { id: d.conversationRowId },
              data: { resetAtMessageId: first.tap.messageId },
            });
            reset = true;
            return succeeds();
          },
        },
      });
      expect(tapped).toBe(true);
      expect(conv.state.replies.filter((t) => t === SUCCESS)).toHaveLength(1);
    },
  );

  test("another option tapped before this one changes nothing", async () => {
    const other = { ...actionOption(), index: 1, text: "Cancelar" };
    const d = await seedDispatch({ options: [escapeOption(), other] });
    const conv = fakeConversation();
    const clock = fakeClock();
    const answers = [succeeds(), transient(), succeeds()];
    const tool = fakeTool(() => answers.shift() as ActionRun);
    const deps = {
      now: clock.now,
      sleep: clock.sleep,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    for (const button of ["Cancelar", "Confirmar"])
      await handleProactiveTap({
        tenantId,
        ...tapOn(d, button),
        base: appDb,
        deps,
      });
    expect(tool.calls).toHaveLength(3);
    expect(conv.state.replies).toEqual([SUCCESS, SUCCESS]);
  });

  test("what the customer tapped since cannot be read in a pause: no more calls, and the failure's text goes out", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation();
    const clock = fakeClock();
    let failing = true;
    const tool = fakeTool(() => {
      failing = true;
      return transient();
    });
    let unreadable = 0;
    // The database, but for the read of the last choice on a dispatch.
    const base = {
      $extends: (ext: never) => {
        const real = appDb.$extends(ext) as unknown as typeof appDb;
        return {
          $transaction: (fn: (tx: unknown) => Promise<unknown>, o: object) =>
            real.$transaction((tx) => {
              const dispatches = new Proxy(tx.proactiveDispatch, {
                get: (t, k) =>
                  k === "findUnique" && failing
                    ? () => {
                        unreadable += 1;
                        throw new Error("the read failed");
                      }
                    : Reflect.get(t, k),
              });
              return fn(
                new Proxy(tx, {
                  get: (t, k) =>
                    k === "proactiveDispatch" ? dispatches : Reflect.get(t, k),
                }),
              );
            }, o),
        };
      },
    } as unknown as typeof appDb;
    const run = {
      tenantId,
      ...tapOn(d),
      base,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    };
    // Unread before the first call, nothing is recorded and the delivery is tried again.
    await expect(handleProactiveTap(run)).rejects.toThrow("could not be read");
    expect(tool.calls).toHaveLength(0);
    expect(
      await suDb.proactiveTap.count({ where: { dispatchId: d.dispatchId } }),
    ).toBe(0);
    failing = false;
    unreadable = 0;
    await handleProactiveTap(run);
    expect(unreadable).toBeGreaterThan(0);
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.labels).toEqual([["pendente"]]);
  });

  test("the failure's team is not assigned while a person holds the conversation, and its labels still go on", async () => {
    const d = await seedDispatch({ options: [escapeOption()] });
    const conv = fakeConversation({ heldByPerson: true });
    const clock = fakeClock();
    const tool = fakeTool(() => transient());
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: clock.now,
        sleep: clock.sleep,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.labels).toEqual([["pendente"]]);
    expect(conv.state.handOffs).toEqual([]);
  });
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.$disconnect();
  await appDb.$disconnect();
});

// Which failures a fixed action's HTTP tool may answer differently on a later call, read from the
// exchange itself, with the provider faked at `fetch`.
describe.skipIf(!dbUp)("a fixed action's HTTP failure, sorted", () => {
  let tid = 0n;
  let tool = 0n;
  let write = 0n;
  const realFetch = globalThis.fetch;
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Taps sort", slug: `taps-sort-${process.pid}` },
    });
    tid = t.id;
    tool = (
      await suDb.toolDefinition.create({
        data: {
          tenantId: tid,
          name: "confirmar",
          label: "Confirmar",
          method: "GET",
          urlTemplate: "https://8.8.8.8/confirm",
          allowedHosts: ["8.8.8.8"],
        },
      })
    ).id;
    write = (
      await suDb.toolDefinition.create({
        data: {
          tenantId: tid,
          name: "agendar",
          label: "Agendar",
          method: "POST",
          urlTemplate: "https://8.8.8.8/book",
          allowedHosts: ["8.8.8.8"],
        },
      })
    ).id;
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (!dbUp) return;
    await suDb.$executeRawUnsafe(
      `DELETE FROM tool_definitions WHERE tenant_id = ${tid}`,
    );
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
  });

  async function runWith(
    answer: () => Promise<Response>,
    id = tool,
    revision?: string,
  ) {
    globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
    try {
      return (await runActionTool({
        tenantId: tid,
        revision,
        tool: { kind: "http", id: String(id) },
        args: {},
        data: {},
        timezone: "America/Sao_Paulo",
        base: appDb,
      })) as ActionRun & { transient?: boolean; retryAfterMs?: number | null };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test("5xx, 408, 429 and a connection that broke may answer later; another 4xx will not", async () => {
    for (const status of [500, 503, 599, 408, 429]) {
      const run = await runWith(async () => new Response("x", { status }));
      expect({ status, transient: run.transient }).toEqual({
        status,
        transient: true,
      });
    }
    for (const status of [400, 401, 404, 422]) {
      const run = await runWith(async () => new Response("x", { status }));
      expect({ status, transient: run.transient }).toEqual({
        status,
        transient: false,
      });
    }
    const broken = await runWith(async () => {
      throw new TypeError("fetch failed: ECONNRESET");
    });
    expect(broken.ok).toBe(false);
    expect(broken.transient).toBe(true);
  });

  // A tool that changes data is retried as a read is: its route must be idempotent, and the tap's key
  // lets the provider spot the repeat.
  test("a write is retried on the same failures as a read", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await suDb.toolDefinition.update({
        where: { id: write },
        data: { method },
      });
      for (const [status, transient] of [
        [408, true],
        [429, true],
        [500, true],
        [503, true],
        [404, false],
      ] as const) {
        const run = await runWith(
          async () => new Response("x", { status }),
          write,
        );
        expect({ method, status, transient: run.transient }).toEqual({
          method,
          status,
          transient,
        });
      }
      const reset = await runWith(async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      }, write);
      expect({ method, transient: reset.transient }).toEqual({
        method,
        transient: true,
      });
    }
    await suDb.toolDefinition.update({
      where: { id: write },
      data: { method: "POST" },
    });
  });

  test("the call carries the tap's Idempotency-Key, over one the definition sets", async () => {
    await suDb.toolDefinition.update({
      where: { id: write },
      data: { headers: { "Idempotency-Key": "fixo", "X-Outro": "1" } },
    });
    const seen: Array<Headers> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      for (const idempotencyKey of ["k-1", undefined]) {
        const run = await runActionTool({
          tenantId: tid,
          tool: { kind: "http", id: String(write) },
          args: {},
          data: {},
          timezone: "America/Sao_Paulo",
          base: appDb,
          idempotencyKey,
        });
        expect(run.ok).toBe(true);
      }
    } finally {
      globalThis.fetch = realFetch;
      await suDb.toolDefinition.update({
        where: { id: write },
        data: { headers: {} },
      });
    }
    expect(seen[0]?.get("idempotency-key")).toBe("k-1");
    expect(seen[0]?.get("x-outro")).toBe("1");
    expect(seen[1]?.get("idempotency-key")).toBe("fixo");
  });

  // An operator who edits the tool during the pauses (another URL, method or credential) must not get
  // this customer's arguments sent to the new definition.
  test("a tool changed since the first call is not called again", async () => {
    let calls = 0;
    const first = await runWith(async () => {
      calls++;
      return new Response("x", { status: 503 });
    });
    expect(first.revision).toBeTruthy();
    await suDb.toolDefinition.update({
      where: { id: tool },
      data: { urlTemplate: "https://8.8.8.8/other" },
    });
    const again = await runWith(
      async () => {
        calls++;
        return new Response("{}", { status: 200 });
      },
      tool,
      first.revision,
    );
    expect(calls).toBe(1);
    expect(again.ok).toBe(false);
    expect(again.transient).toBe(false);
    expect(again.detail).toBe(TOOL_CHANGED);
  });

  test("a credential edited since the first call is not sent, and one whose own use renewed it is", async () => {
    const entry = await suDb.vaultEntry.create({
      data: {
        tenantId: tid,
        name: "agenda",
        kind: "bearer_token",
        secret: encryptJson("segredo-1"),
        baseUrl: "https://8.8.8.8",
      },
    });
    const authed = await suDb.toolDefinition.create({
      data: {
        tenantId: tid,
        name: "confirmar_com_credencial",
        label: "Confirmar",
        method: "GET",
        urlTemplate: "https://8.8.8.8/confirm",
        allowedHosts: ["8.8.8.8"],
        credentialRef: formatVaultRef(entry.id),
      },
    });
    let calls = 0;
    const call = (revision?: string) =>
      runWith(
        async () => {
          calls++;
          return new Response("x", { status: 503 });
        },
        authed.id,
        revision,
      );
    const first = await call();
    // The same value saved again, under another name.
    await suDb.vaultEntry.update({
      where: { id: entry.id },
      data: { name: "agenda nova", secret: encryptJson("segredo-1") },
    });
    expect((await call(first.revision)).detail).not.toBe(TOOL_CHANGED);
    expect(calls).toBe(2);
    await suDb.vaultEntry.update({
      where: { id: entry.id },
      data: { secret: encryptJson("segredo-2") },
    });
    const again = await call(first.revision);
    expect(again.detail).toBe(TOOL_CHANGED);
    expect(again.transient).toBe(false);
    expect(calls).toBe(2);

    const revisionOf = async (data: Record<string, unknown>) => {
      await suDb.vaultEntry.update({ where: { id: entry.id }, data });
      return runScopedOn(
        appDb,
        { tenantId: tid, userId: null, role: "TENANT_ADMIN" },
        (db) => vaultEntryRevision(db, formatVaultRef(entry.id)),
      );
    };
    const google = (access: string, email: string) => ({
      kind: "google_oauth",
      secret: encryptJson({
        clientId: "c",
        email,
        accessToken: access,
        refreshToken: `r-${access}`,
      }),
    });
    const consented = await revisionOf(google("a1", "ana@example.com"));
    expect(await revisionOf(google("a2", "ana@example.com"))).toBe(consented);
    expect(await revisionOf(google("a2", "bia@example.com"))).not.toBe(
      consented,
    );
    const own = {
      baseUrl: "https://8.8.8.8",
      paramName: null,
      status: "active",
      kind: "oauth_client_credentials",
      secret: encryptJson({ clientId: "c", clientSecret: "s" }),
      oauth: { tokenUrl: "https://8.8.8.8/token" },
    };
    const minted = await revisionOf(own);
    for (const edit of [
      { oauth: { tokenUrl: "https://8.8.4.4/token" } },
      { baseUrl: "https://8.8.4.4" },
      { paramName: "X-Chave" },
      { kind: "basic_auth" },
      { status: "pending" },
    ])
      expect(await revisionOf({ ...own, ...edit })).not.toBe(minted);
  });

  test("Retry-After in seconds or as a date is read as the wait", async () => {
    const secs = await runWith(
      async () =>
        new Response("x", { status: 429, headers: { "Retry-After": "7" } }),
    );
    expect(secs.retryAfterMs).toBe(7000);
    const when = new Date(Date.now() + 20_000).toUTCString();
    const dated = await runWith(
      async () =>
        new Response("x", { status: 503, headers: { "Retry-After": when } }),
    );
    expect(dated.retryAfterMs ?? 0).toBeGreaterThan(15_000);
    expect(dated.retryAfterMs ?? 0).toBeLessThanOrEqual(20_000);
  });
});
