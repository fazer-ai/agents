import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { ingestHandler } from "@/graph/ingest-job";
import { isProactiveRecord } from "@/graph/markers";
import { buildThreadStateGraph } from "@/graph/thread-state";
import { processLeaseId } from "@/lib/process-lease";
import {
  openForTeamDedupeKey,
  resumeDedupeKey,
} from "@/modules/availability/resume";
import { deliveryRecoveryDedupeKey } from "@/modules/chatwoot/constants";
import {
  type ActionRun,
  runActionTool,
} from "@/modules/proactive-messages/action";
import type { ProactiveConversationActions } from "@/modules/proactive-messages/channel";
import type { ProactiveOption } from "@/modules/proactive-messages/definition";
import { listProactiveDispatches } from "@/modules/proactive-messages/service";
import {
  handleProactiveTap,
  type TapDeps,
} from "@/modules/proactive-messages/tap";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// A customer's tap on an option of a proactive message (docs/proactive-messages.md), against the real
// database: the dispatch it answers, the once-per-option run that lives in a unique key, the repeated
// text, and the record the agent's thread gets. The channel's writes and the tool are fakes that
// remember what they were asked, the only way to see what reached the customer and the tool.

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
  const convId = 7000 + n;
  const contactInboxId = 9000 + n;
  const templateMessageId = 100_000 + n * 10;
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
  const runTool: TapDeps["runTool"] = async (p) => {
    calls.push(p.args);
    return answer(p.args);
  };
  return { calls, runTool };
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
      messageId: 500_000 + ++tapSeq,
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

describe.skipIf(!dbUp)("a tap on a proactive message's option", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Taps", slug: `taps-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 71,
      baseUrl: "https://chat.taps.example",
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
        chatwootInboxId: 31,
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
      "chatwoot_webhook_deliveries",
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
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("a fixed action runs its tool once with the mapped arguments, answers with the success text, and the next turn reads the record", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const verdict = await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    expect(verdict).toBe("consumed");
    expect(tool.calls).toEqual([{ appointment: 4512, who: "Ana" }]);
    expect(conv.state.replies).toEqual([SUCCESS]);
    expect(conv.state.labels).toEqual([["confirmado"]]);
    expect(conv.state.handOffs).toEqual([4]);

    const records = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    expect(records).toHaveLength(1);
    const text = String(records[0]?.content);
    expect(text).toContain('Opção tocada: "Confirmar"');
    expect(text).toContain("Ação executada: Confirmar consulta");
    expect(text).toContain("concluída com sucesso");
    expect(text).toContain(SUCCESS);

    const [listed] = await listProactiveDispatches(
      { tenantId, userId: null, role: "TENANT_ADMIN" },
      d.definitionId,
      5,
      appDb,
    );
    expect(listed?.taps).toMatchObject([
      { optionText: "Confirmar", outcome: "succeeded", replyText: SUCCESS },
    ]);
  });

  test("the tool fails: the failure text goes out, the record says it failed, and nothing after it runs", async () => {
    const d = await seedDispatch({
      options: [actionOption({ resolve: true } as never)],
    });
    const conv = fakeConversation();
    const tool = fakeTool(() => ({
      ok: false,
      toolName: "Confirmar consulta",
      response: null,
      detail: "HTTP 503: indisponível",
      sensitive: false,
    }));
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("consumed");
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.resolved).toBe(0);
    expect(conv.state.labels).toEqual([]);
    expect(conv.state.handOffs).toEqual([]);
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    expect(String(record?.content)).toContain("Resultado: falhou");
    expect(String(record?.content)).toContain(FAILURE);
    const tap = await suDb.proactiveTap.findFirstOrThrow({
      where: { dispatchId: d.dispatchId },
    });
    expect(tap.outcome).toBe("failed");
  });

  // What takes the tap away from the agent while its tool runs, and what puts the shared rows back.
  const WITHDRAWALS: Record<
    string,
    (d: { conversationRowId: bigint }, messageId: number) => Promise<unknown>
  > = {
    "a reset": (d, messageId) =>
      suDb.conversation.update({
        where: { id: d.conversationRowId },
        data: { resetAtMessageId: messageId + 1 },
      }),
    "the agent switched off": () =>
      suDb.agent.update({ where: { id: agentId }, data: { enabled: false } }),
    "the agent moved to monitoring": () =>
      suDb.agent.update({
        where: { id: agentId },
        data: { mode: "monitoring" },
      }),
    "the inbox taken from the agent": () =>
      suDb.inbox.update({
        where: { id: inboxDbId },
        data: { agentId: null },
      }),
  };
  const restore = async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: { enabled: true, mode: "production" },
    });
    await suDb.inbox.update({ where: { id: inboxDbId }, data: { agentId } });
  };
  const EVERY_STEP = {
    resolve: true,
    onFailure: { labels: ["falhou"], handoffTeamId: 9 },
  } as never;

  test.each(
    Object.keys(WITHDRAWALS).flatMap((what) => [
      [what, "succeeds"] as const,
      [what, "fails"] as const,
    ]),
  )(
    "%s while the tool runs, and the tool %s: nothing more is written on the conversation",
    async (what, end) => {
      const d = await seedDispatch({ options: [actionOption(EVERY_STEP)] });
      const conv = fakeConversation();
      const tap = tapOn(d);
      try {
        await handleProactiveTap({
          tenantId,
          ...tap,
          base: appDb,
          deps: {
            now: () => NOW,
            actions: () => conv.actions,
            runTool: async () => {
              await WITHDRAWALS[what]?.(d, tap.tap.messageId);
              return { ...succeeds(), ok: end === "succeeds" };
            },
          },
        });
      } finally {
        await restore();
      }
      expect(conv.state).toEqual({
        replies: [],
        labels: [],
        handOffs: [],
        resolved: 0,
      });
      const row = await suDb.proactiveTap.findFirstOrThrow({
        where: { dispatchId: d.dispatchId },
      });
      expect(row.outcome).toBe(end === "succeeds" ? "succeeded" : "failed");
      expect(row.replyText).toBeNull();
      expect(row.detail).toContain("the conversation was reset");
    },
  );

  test("a reset between the reply and the labels stops the steps that are left", async () => {
    const d = await seedDispatch({ options: [actionOption(EVERY_STEP)] });
    const conv = fakeConversation();
    const tap = tapOn(d);
    await handleProactiveTap({
      tenantId,
      ...tap,
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => ({
          ...conv.actions,
          addLabels: async (c, labels) => {
            await conv.actions.addLabels(c, labels);
            await WITHDRAWALS["a reset"]?.(d, tap.tap.messageId);
          },
        }),
        runTool: async () => succeeds(),
      },
    });
    expect(conv.state).toEqual({
      replies: [SUCCESS],
      labels: [["confirmado"]],
      handOffs: [],
      resolved: 0,
    });
  });

  test("a reset during the pause of a retry: the tool is not called again", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tap = tapOn(d);
    const tool = fakeTool(() => ({
      ...succeeds(),
      ok: false,
      transient: true,
      retryAfterMs: null,
    }));
    await handleProactiveTap({
      tenantId,
      ...tap,
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: tool.runTool,
        sleep: async () => {
          await WITHDRAWALS["a reset"]?.(d, tap.tap.messageId);
        },
      },
    });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([]);
  });

  test("a repeated tap withdrawn before its resend sends nothing, and says why", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const first = tapOn(d);
    const again = tapOn(d);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: async () => succeeds(),
    };
    await handleProactiveTap({ tenantId, ...first, base: appDb, deps });
    await handleProactiveTap({
      tenantId,
      ...again,
      base: appDb,
      deps: {
        ...deps,
        dispense: async () => {
          await WITHDRAWALS["a reset"]?.(d, again.tap.messageId);
        },
      },
    });
    expect(conv.state.replies).toEqual([SUCCESS]);
    const row = await suDb.proactiveTap.findFirstOrThrow({
      where: { chatwootMessageId: again.tap.messageId },
    });
    expect(row.outcome).toBe("repeat_unsent");
    expect(row.detail).toContain("the conversation was reset");
  });

  type Waiting = {
    delivery?: "PENDING" | "PROCESSING" | "PROCESSED" | "DEAD";
    observed?: boolean;
    recovery?: "PENDING" | "DONE";
    flush?: "PENDING" | "CLAIMED" | "DONE";
    opening?: "PENDING" | "CLAIMED" | "DONE";
    forTeam?: true;
    itself?: boolean;
    unreadable?: boolean;
    // The option closes nothing.
    noClosing?: boolean;
  };
  test.each<[string, Waiting, boolean]>([
    ["nothing", {}, true],
    ["a flush armed by an earlier message", { flush: "PENDING" }, false],
    ["a flush answering it now", { flush: "CLAIMED" }, false],
    ["a flush that ended", { flush: "DONE" }, true],
    ["the answer at the opening armed", { opening: "PENDING" }, false],
    ["the opening answering it now", { opening: "CLAIMED" }, false],
    ["the opening already answered", { opening: "DONE" }, true],
    [
      "a refused opening for the team still being retried",
      { opening: "PENDING", forTeam: true },
      false,
    ],
    ["a message still in the queue", { delivery: "PENDING" }, false],
    ["a turn running for a message", { delivery: "PROCESSING" }, false],
    ["a message already settled", { delivery: "PROCESSED" }, true],
    [
      "a lost message with its recovery ahead",
      { delivery: "DEAD", recovery: "PENDING" },
      false,
    ],
    [
      "a lost message whose recovery ended",
      { delivery: "DEAD", recovery: "DONE" },
      true,
    ],
    [
      "an observer's delivery",
      { delivery: "PROCESSING", observed: true },
      true,
    ],
    ["the tap's own delivery", { delivery: "PROCESSING", itself: true }, true],
    ["a check the database would not answer", { unreadable: true }, false],
    [
      "a flush armed and no closing set",
      { flush: "PENDING", noClosing: true },
      true,
    ],
  ])(
    "the closing step of an action, with %s on the conversation",
    async (_n, w, closes) => {
      const d = await seedDispatch({
        options: [actionOption({ resolve: !w.noClosing } as never)],
      });
      const conv = fakeConversation();
      const tap = tapOn(d);
      if (w.delivery) {
        const row = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `tap-close-${process.pid}-${tap.tap.messageId}`,
            event: "message_created",
            status: w.delivery,
            conversationId: d.convId,
            inboundMessageId: tap.tap.messageId - (w.itself ? 0 : 1),
            routeObserved: w.observed === true,
          },
        });
        if (w.recovery)
          await suDb.schedulerJob.create({
            data: {
              tenantId,
              kind: "DELIVERY_RECOVERY",
              dedupeKey: deliveryRecoveryDedupeKey(row.id),
              status: w.recovery,
              runAt: new Date(Date.now() + 3_600_000),
            },
          });
      }
      if (w.flush)
        await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DEBOUNCE",
            dedupeKey: `debounce:${tenantId}:${instanceId}:${d.convId}`,
            status: w.flush,
            runAt: new Date(Date.now() + 3_600_000),
          },
        });
      if (w.opening)
        await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "RESUME_AT_OPENING",
            dedupeKey: (w.forTeam ? openForTeamDedupeKey : resumeDedupeKey)(
              `${tenantId}:${instanceId}:${d.convId}`,
            ),
            status: w.opening,
            runAt: new Date(Date.now() + 3_600_000),
          },
        });
      const base = w.unreadable
        ? (appDb.$extends({
            query: {
              chatwootWebhookDelivery: {
                findMany() {
                  throw new Error("the connection is gone");
                },
              },
            },
          }) as unknown as PrismaClient)
        : appDb;
      await handleProactiveTap({
        tenantId,
        ...tap,
        base,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: async () => succeeds(),
        },
      });
      expect(conv.state.replies).toEqual([SUCCESS]);
      expect(conv.state.resolved).toBe(closes && !w.noClosing ? 1 : 0);
      const records = (await threadRecords(d.contactInboxId)).map((m) =>
        String(m.content),
      );
      expect(records.join().includes("Encerramento não feito")).toBe(!closes);
    },
  );

  test("a tap read only after a later reset runs nothing", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const tap = tapOn(d);
    await WITHDRAWALS["a reset"]?.(d, tap.tap.messageId);
    expect(
      await handleProactiveTap({
        tenantId,
        ...tap,
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("none");
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([]);
  });

  test("a test conversation whose test ended while the tool ran gets nothing more", async () => {
    const d = await seedDispatch({ mode: "test", testActivatedAt: NOW });
    const conv = fakeConversation();
    try {
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: async () => {
            await suDb.conversation.update({
              where: { id: d.conversationRowId },
              data: { testActivatedAt: null },
            });
            return succeeds();
          },
        },
      });
    } finally {
      await restore();
    }
    expect(conv.state.replies).toEqual([]);
  });

  test("a reset the tap came after, or a check the database would not answer, withholds nothing", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tap = tapOn(d);
    await suDb.conversation.update({
      where: { id: d.conversationRowId },
      data: { resetAtMessageId: tap.tap.messageId - 1 },
    });
    let down = false;
    const flaky = appDb.$extends({
      query: {
        agent: {
          findUnique({ args, query }) {
            if (down) throw new Error("the connection is gone");
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    for (const breaks of [false, true]) {
      await handleProactiveTap({
        tenantId,
        ...(breaks ? tapOn(d) : tap),
        base: flaky,
        deps: {
          now: () => {
            down = breaks;
            return NOW;
          },
          actions: () => conv.actions,
          runTool: async () => succeeds(),
        },
      });
    }
    expect(conv.state.replies).toEqual([SUCCESS, SUCCESS]);
    expect(conv.state.labels).toEqual([["confirmado"]]);
  });

  test("the same option tapped twice: one tool run, the same text twice", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS, SUCCESS]);
    const outcomes = (
      await suDb.proactiveTap.findMany({
        where: { dispatchId: d.dispatchId },
        orderBy: { id: "asc" },
      })
    ).map((t) => t.outcome);
    expect(outcomes).toEqual(["succeeded", "repeated"]);
  });

  test("two taps on the same option at the same time run the tool once, and only the first answers", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let called: () => void = () => {};
    const running = new Promise<void>((r) => {
      called = r;
    });
    const calls: unknown[] = [];
    const runTool: TapDeps["runTool"] = async (p) => {
      calls.push(p.args);
      called();
      await gate;
      return succeeds();
    };
    const deps = { now: () => NOW, actions: () => conv.actions, runTool };
    const first = handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps,
    });
    await running;
    // The second tap lands while the first one's tool runs: it answers nothing, and the first does.
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual([]);
    release();
    await first;
    expect(calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  test("two deliveries of the same tapped message answer it once", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    const one = tapOn(d);
    expect(
      await handleProactiveTap({ tenantId, ...one, base: appDb, deps }),
    ).toBe("consumed");
    expect(
      await handleProactiveTap({ tenantId, ...one, base: appDb, deps }),
    ).toBe("consumed");
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  // A run whose process is gone: the row it left, and what of it was already written.
  type Left = {
    claim?: "old" | "dead lease" | "live lease" | "own process" | "none";
    delivery?: "PROCESSING" | "DEAD";
    ran?: boolean;
    landed?: boolean;
  };
  const FAILS_TOO = {
    onFailure: { labels: ["falhou"], handoffTeamId: 9 },
  } as Partial<ProactiveOption["behavior"]>;

  async function leftRunning(
    d: Awaited<ReturnType<typeof seedDispatch>>,
    messageId: number,
    left: Left,
  ) {
    const lease = randomUUID();
    if (left.claim === "live lease" || left.claim === "dead lease")
      await suDb.$executeRaw`
        INSERT INTO process_leases (id, started_at, heartbeat_at, host, pid)
        VALUES (${lease}::uuid, now(), now() - make_interval(secs => ${left.claim === "live lease" ? 0 : 120}), 'x', 1)`;
    if (left.delivery)
      await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `cut-${process.pid}-${messageId}`,
          event: "message_created",
          status: left.delivery,
          conversationId: d.convId,
          inboundMessageId: messageId,
          routeObserved: false,
        },
      });
    const at = new Date(
      Date.now() - (left.claim === "old" ? 31 * 60_000 : 90_000),
    );
    return suDb.proactiveTap.create({
      data: {
        tenantId,
        dispatchId: d.dispatchId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: messageId,
        optionIndex: 0,
        optionText: "Confirmar",
        behavior: "action",
        outcome: "running",
        runKey: `${d.dispatchId}:Confirmar`,
        createdAt: at,
        ...(left.claim === "none" || left.claim === "old"
          ? {}
          : {
              claimedAt: at,
              claimedBy:
                left.claim === "own process" ? processLeaseId() : lease,
            }),
        ...(left.ran === undefined
          ? {}
          : {
              ranOk: left.ran,
              toolName: "Confirmar consulta",
              answerText: left.ran ? "Confirmada para 18/12" : FAILURE,
              answerSendId: "proactive-tap:cut",
            }),
      },
    });
  }

  const cutDeps = (
    conv: ReturnType<typeof fakeConversation>,
    landed = false,
  ) => {
    const tool = fakeTool(succeeds);
    return {
      tool,
      deps: {
        now: () => NOW,
        actions: () => ({ ...conv.actions, findReply: async () => landed }),
        runTool: tool.runTool,
      },
    };
  };

  test.each<[string, Left]>([
    ["long ago", { claim: "old" }],
    ["by a process whose lease lapsed", { claim: "dead lease" }],
    ["by this process, which is no longer on it", { claim: "own process" }],
    [
      "by no named process, its delivery lost",
      { claim: "none", delivery: "DEAD" },
    ],
  ])(
    "a tap left running %s ends with the failure text and steps, and its tool is not called again",
    async (_n, left) => {
      const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
      const conv = fakeConversation();
      const { tool, deps } = cutDeps(conv);
      const tap = tapOn(d);
      await leftRunning(d, tap.tap.messageId, left);
      const again = () =>
        handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
      // Two deliveries of it at once, and one more after.
      expect(await Promise.all([again(), again()])).toEqual([
        "consumed",
        "consumed",
      ]);
      await again();
      expect(tool.calls).toEqual([]);
      expect(conv.state).toEqual({
        replies: [FAILURE],
        labels: [["falhou"]],
        handOffs: [9],
        resolved: 0,
      });
      const row = await suDb.proactiveTap.findFirstOrThrow({
        where: { dispatchId: d.dispatchId },
      });
      expect(row.outcome).toBe("failed");
      expect(row.replyText).toBe(FAILURE);
      expect(row.finishedAt).not.toBeNull();
      const records = await threadRecords(d.contactInboxId);
      expect(records).toHaveLength(1);
      expect(String(records[0]?.content)).toContain("Resultado: falhou");
    },
  );

  test.each<[string, Left]>([
    ["a process that is alive", { claim: "live lease" }],
    [
      "no named process, its delivery under way",
      { claim: "none", delivery: "PROCESSING" },
    ],
    ["no named process, a moment ago", { claim: "none" }],
  ])(
    "a tap running on %s is left to it, by its redelivery and by a second tap",
    async (_n, left) => {
      const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
      const conv = fakeConversation();
      const { tool, deps } = cutDeps(conv);
      const tap = tapOn(d);
      const row = await leftRunning(d, tap.tap.messageId, left);
      await handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
      await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
      expect(tool.calls).toEqual([]);
      expect(conv.state.replies).toEqual([]);
      expect(
        (await suDb.proactiveTap.findUniqueOrThrow({ where: { id: row.id } }))
          .outcome,
      ).toBe("running");
    },
  );

  test("a tap still running on this process is left to it by a second tap", async () => {
    const d = await seedDispatch({ options: [actionOption({})] });
    const conv = fakeConversation();
    let calls = 0;
    const deps: TapDeps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: async () => {
        calls += 1;
        await suDb.proactiveTap.updateMany({
          where: { dispatchId: d.dispatchId },
          data: { claimedBy: processLeaseId() },
        });
        await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
        return succeeds();
      },
    };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(calls).toBe(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  test("a takeover another process wins says so, and leaves the tap free for later", async () => {
    const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
    const conv = fakeConversation();
    const { deps } = cutDeps(conv);
    const tap = tapOn(d);
    const row = await leftRunning(d, tap.tap.messageId, {
      claim: "dead lease",
    });
    let taken = 0;
    const losesTheRace = {
      $extends: (ext: never) => {
        const real = appDb.$extends(ext) as unknown as typeof appDb;
        return {
          $transaction: (fn: (tx: unknown) => Promise<unknown>, o: object) =>
            real.$transaction((tx) => {
              const taps = new Proxy(tx.proactiveTap, {
                get: (t, k) =>
                  k === "updateMany"
                    ? async (args: never) => {
                        if (taken++ === 0)
                          await suDb.proactiveTap.update({
                            where: { id: row.id },
                            data: { claimedAt: new Date(Date.now() - 80_000) },
                          });
                        return t.updateMany(args);
                      }
                    : Reflect.get(t, k),
              });
              return fn(
                new Proxy(tx, {
                  get: (t, k) =>
                    k === "proactiveTap" ? taps : Reflect.get(t, k),
                }),
              );
            }, o),
        };
      },
    } as unknown as typeof appDb;
    let elsewhere = 0;
    await handleProactiveTap({
      tenantId,
      ...tap,
      base: losesTheRace,
      deps: { ...deps, onRunningElsewhere: () => (elsewhere += 1) },
    });
    expect(taken).toBe(1);
    expect(elsewhere).toBe(1);
    expect(conv.state.replies).toEqual([]);
    await handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
    expect(conv.state.replies).toEqual([FAILURE]);
  });

  test("a takeover whose transaction does not commit leaves the tap to the next attempt", async () => {
    const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
    const conv = fakeConversation();
    const { tool, deps } = cutDeps(conv);
    const tap = tapOn(d);
    const row = await leftRunning(d, tap.tap.messageId, {
      claim: "dead lease",
    });
    let refused = 0;
    // The database, but the transaction that takes the tap over is lost at its end.
    const losesTheTakeover = {
      $extends: (ext: never) => {
        const real = appDb.$extends(ext) as unknown as typeof appDb;
        return {
          $transaction: (fn: (tx: unknown) => Promise<unknown>, o: object) =>
            real.$transaction(async (tx) => {
              const done = await fn(tx);
              const now = await tx.proactiveTap.findUnique({
                where: { id: row.id },
                select: { claimedAt: true },
              });
              const taken =
                now?.claimedAt?.getTime() !== row.claimedAt?.getTime();
              if (refused === 0 && taken) {
                refused += 1;
                throw new Error("the connection dropped at the commit");
              }
              return done;
            }, o),
        };
      },
    } as unknown as typeof appDb;
    await expect(
      handleProactiveTap({ tenantId, ...tap, base: losesTheTakeover, deps }),
    ).rejects.toThrow("dropped at the commit");
    expect(refused).toBe(1);
    await handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(tool.calls).toEqual([]);
  });

  test("a second tap on a button whose first run was cut short gets the failure text, once, and a third the same text again", async () => {
    const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
    const conv = fakeConversation();
    const { tool, deps } = cutDeps(conv);
    await leftRunning(d, tapOn(d).tap.messageId, { claim: "dead lease" });
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual([FAILURE]);
    expect(conv.state.labels).toEqual([["falhou"]]);
    expect(await threadRecords(d.contactInboxId)).toHaveLength(1);
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual([FAILURE, FAILURE]);
    expect(conv.state.labels).toHaveLength(1);
    expect(tool.calls).toEqual([]);
    const outcomes = (
      await suDb.proactiveTap.findMany({
        where: { dispatchId: d.dispatchId },
        orderBy: { id: "asc" },
      })
    ).map((t) => t.outcome);
    expect(outcomes).toEqual(["failed", "repeated", "repeated"]);
  });

  test.each([
    ["not sent yet", false, ["Confirmada para 18/12"]],
    ["already in the conversation", true, []],
  ] as const)(
    "a run cut after its tool answered keeps that answer: %s",
    async (_n, landed, replies) => {
      const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
      const conv = fakeConversation();
      const { tool, deps } = cutDeps(conv, landed);
      const tap = tapOn(d);
      await leftRunning(d, tap.tap.messageId, {
        claim: "dead lease",
        ran: true,
      });
      await handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
      expect(tool.calls).toEqual([]);
      expect(conv.state.replies).toEqual([...replies]);
      expect(conv.state.labels).toEqual([["confirmado"]]);
      expect(conv.state.handOffs).toEqual([4]);
      const row = await suDb.proactiveTap.findFirstOrThrow({
        where: { dispatchId: d.dispatchId },
      });
      expect(row.outcome).toBe("succeeded");
      expect(row.replyText).toBe("Confirmada para 18/12");
    },
  );

  test("a second tap over a cut run whose text had landed is an ordinary repeat", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const { deps } = cutDeps(conv, true);
    await leftRunning(d, tapOn(d).tap.messageId, {
      claim: "dead lease",
      ran: true,
    });
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual(["Confirmada para 18/12"]);
  });

  test("a run taken for dead sends nothing when it wakes", async () => {
    const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
    const conv = fakeConversation();
    const tap = tapOn(d);
    await handleProactiveTap({
      tenantId,
      ...tap,
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: async () => {
          // Another process ends it meanwhile.
          await suDb.proactiveTap.updateMany({
            where: { dispatchId: d.dispatchId },
            data: { claimedAt: new Date(), claimedBy: randomUUID() },
          });
          return succeeds();
        },
      },
    });
    expect(conv.state).toEqual({
      replies: [],
      labels: [],
      handOffs: [],
      resolved: 0,
    });
  });

  test("a run cut inside the answer window still ends after it", async () => {
    const d = await seedDispatch({
      options: [actionOption(FAILS_TOO)],
      answerUntil: new Date(NOW.getTime() - 1000),
    });
    const conv = fakeConversation();
    const { deps } = cutDeps(conv);
    const tap = tapOn(d);
    await leftRunning(d, tap.tap.messageId, { claim: "dead lease" });
    expect(
      await handleProactiveTap({ tenantId, ...tap, base: appDb, deps }),
    ).toBe("consumed");
    expect(conv.state.replies).toEqual([FAILURE]);
  });

  const resetAfter = (convId: number, messageId: number) =>
    suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: convId },
      data: { resetAtMessageId: messageId },
    });

  test("the same button tapped on both sides of a reset, the first call still running: the customer gets one answer, and the agent's history has it", async () => {
    const d = await seedDispatch({
      options: [actionOption(EVERY_STEP)],
      mode: "test",
      testActivatedAt: new Date(),
    });
    try {
      const conv = fakeConversation();
      const first = tapOn(d);
      tapSeq += 1;
      const reset = first.tap.messageId + 1;
      const second = tapOn(d);
      let calls = 0;
      const deps: TapDeps = {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: async () => {
          calls += 1;
          await resetAfter(d.convId, reset);
          await handleProactiveTap({ tenantId, ...second, base: appDb, deps });
          expect(await threadRecords(d.contactInboxId)).toHaveLength(0);
          return succeeds();
        },
      };
      await handleProactiveTap({ tenantId, ...first, base: appDb, deps });
      expect(calls).toBe(1);
      expect(conv.state.replies).toEqual([SUCCESS]);
      expect(conv.state.labels).toEqual([["confirmado"]]);
      const records = await threadRecords(d.contactInboxId);
      expect(records).toHaveLength(1);
      expect(String(records[0]?.content)).toContain(
        "Resultado: concluída com sucesso",
      );
      // The other order: the second tap comes once the first was withdrawn.
      const e = await seedDispatch({
        mode: "test",
        testActivatedAt: new Date(),
      });
      const late = fakeConversation();
      const one = tapOn(e);
      tapSeq += 1;
      const lateDeps: TapDeps = {
        now: () => NOW,
        actions: () => late.actions,
        runTool: async () => {
          await resetAfter(e.convId, one.tap.messageId + 1);
          return succeeds();
        },
      };
      await handleProactiveTap({
        tenantId,
        ...one,
        base: appDb,
        deps: lateDeps,
      });
      expect(late.state.replies).toEqual([]);
      await handleProactiveTap({
        tenantId,
        ...tapOn(e),
        base: appDb,
        deps: lateDeps,
      });
      expect(late.state.replies).toEqual([SUCCESS]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });

  test("a run cut short with a tap from after the reset waiting on it answers that tap", async () => {
    const d = await seedDispatch({ options: [actionOption(FAILS_TOO)] });
    const conv = fakeConversation();
    const { deps } = cutDeps(conv);
    const first = tapOn(d);
    tapSeq += 1;
    const row = await leftRunning(d, first.tap.messageId, {
      claim: "live lease",
    });
    await resetAfter(d.convId, first.tap.messageId + 1);
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual([]);
    await suDb.proactiveTap.update({
      where: { id: row.id },
      data: { claimedBy: randomUUID() },
    });
    await handleProactiveTap({ tenantId, ...first, base: appDb, deps });
    expect(conv.state.replies).toEqual([FAILURE]);
    const records = await threadRecords(d.contactInboxId);
    expect(records).toHaveLength(1);
  });

  test("the row says whether the action closed the conversation, and not what the option is set to", async () => {
    for (const [refuses, closed] of [
      [false, true],
      [true, false],
    ] as const) {
      const d = await seedDispatch({ options: [actionOption(EVERY_STEP)] });
      const conv = fakeConversation();
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => ({
            ...conv.actions,
            resolve: async () => {
              if (refuses) throw new Error("502");
            },
          }),
          runTool: async () => succeeds(),
        },
      });
      const row = await suDb.proactiveTap.findFirstOrThrow({
        where: { dispatchId: d.dispatchId },
      });
      expect(row.outcome).toBe("succeeded");
      expect(row.closedAt !== null).toBe(closed);
    }
  });

  test("a write that fails right after the tap's row was created does not lose the tap to its redelivery", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const tap = tapOn(d);
    let failed = false;
    const flaky = appDb.$extends({
      query: {
        proactiveTap: {
          update({ args, query }) {
            if (!failed && args.data.outcome === undefined) {
              failed = true;
              throw new Error("the connection is gone");
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({ tenantId, ...tap, base: flaky, deps }).catch(
      () => {},
    );
    expect(
      await handleProactiveTap({ tenantId, ...tap, base: appDb, deps }),
    ).toBe("consumed");
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  test("a tap's row the database would not take leaves nothing behind, and the redelivery runs the action", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const tap = tapOn(d);
    let failed = false;
    const flaky = appDb.$extends({
      query: {
        proactiveTap: {
          create({ args, query }) {
            if (!failed) {
              failed = true;
              throw new Error("the connection is gone");
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    let dispensed = 0;
    await expect(
      handleProactiveTap({
        tenantId,
        ...tap,
        base: flaky,
        deps: {
          ...deps,
          dispense: async () => {
            dispensed += 1;
          },
        },
      }),
    ).rejects.toThrow("the connection is gone");
    // Still open to the agent, in case no delivery comes back for it.
    expect(dispensed).toBe(0);
    await handleProactiveTap({ tenantId, ...tap, base: appDb, deps });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
  });

  test("another option of the same dispatch runs its own action", async () => {
    const cancel = {
      ...actionOption(),
      index: 1,
      text: "Cancelar",
    } as ProactiveOption;
    const d = await seedDispatch({ options: [actionOption(), cancel] });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Confirmar"),
      base: appDb,
      deps,
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Cancelar"),
      base: appDb,
      deps,
    });
    expect(tool.calls).toHaveLength(2);
  });

  test("a person holds the conversation: the same action and text, and the holder is not changed", async () => {
    const d = await seedDispatch({ assigneeType: "User", assigneeId: 12 });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("consumed");
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
    expect(conv.state.handOffs).toEqual([]);
    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: d.conversationRowId },
    });
    expect(row.assigneeType).toBe("User");
    expect(row.assigneeId).toBe(12);
  });

  test("an option left to the agent: no tool, no text, and a record that no action happened, before the turn", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d, "Remarcar"),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("agent");
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([]);
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    expect(String(record?.content)).toContain(
      "Nenhuma ação automática foi executada",
    );
    expect(String(record?.content)).toContain('Opção tocada: "Remarcar"');
    expect(String(record?.content)).toContain("name: Ana");
    // It ran nothing, so it holds no claim on the option.
    expect(
      await suDb.proactiveTap.findFirstOrThrow({
        where: { dispatchId: d.dispatchId },
        select: { runKey: true, outcome: true },
      }),
    ).toEqual({ runKey: null, outcome: "agent" });
  });

  test("a tap after the answer window is an ordinary message", async () => {
    const d = await seedDispatch({
      answerUntil: new Date(NOW.getTime() - 1000),
    });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("none");
    expect(tool.calls).toEqual([]);
    expect(conv.state.replies).toEqual([]);
    expect(
      await suDb.proactiveTap.count({ where: { dispatchId: d.dispatchId } }),
    ).toBe(0);
  });

  test("a tap on a button no option names, or on a message that is no dispatch, is an ordinary message", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d, "Talvez"),
        base: appDb,
        deps,
      }),
    ).toBe("none");
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn({ convId: d.convId, templateMessageId: 42 }),
        base: appDb,
        deps,
      }),
    ).toBe("none");
    expect(tool.calls).toEqual([]);
  });

  test("a test agent acts only where the test was switched on", async () => {
    const silent = await seedDispatch({ mode: "test" });
    const on = await seedDispatch({ mode: "test", testActivatedAt: NOW });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    try {
      expect(
        await handleProactiveTap({
          tenantId,
          ...tapOn(silent),
          base: appDb,
          deps,
        }),
      ).toBe("none");
      expect(
        await handleProactiveTap({ tenantId, ...tapOn(on), base: appDb, deps }),
      ).toBe("consumed");
      expect(tool.calls).toHaveLength(1);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });
  // A tap whose tool is a real definition, called through the action's own runner with only the
  // provider's answer faked: what the customer, the dispatch list and the agent's record get of it.
  async function tapThrough(
    tool: { kind: "http" | "code"; id: bigint },
    provider: Response,
    field: string | null = null,
  ) {
    const d = await seedDispatch({
      options: [
        actionOption({
          tool: { kind: tool.kind, id: String(tool.id) },
          args: {},
          reply: { success: SUCCESS, failure: FAILURE, field },
        } as never),
      ],
    });
    const conv = fakeConversation();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => provider) as unknown as typeof fetch;
    try {
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: { now: () => NOW, actions: () => conv.actions },
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    const listed = (
      await listProactiveDispatches(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        d.definitionId,
        50,
        appDb,
      )
    ).find((x) => x.id === String(d.dispatchId))?.taps[0];
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    return {
      replies: conv.state.replies,
      detail: listed?.detail ?? null,
      outcome: listed?.outcome,
      record: String(record?.content),
    };
  }

  const httpTool = (name: string, outputSchema: object) =>
    suDb.toolDefinition.create({
      data: {
        tenantId,
        name: `${name}_${process.pid}`,
        label: name,
        method: "GET",
        urlTemplate: "https://8.8.8.8/confirm",
        allowedHosts: ["8.8.8.8"],
        outputSchema,
      },
    });

  test("a tool with a response template: the list and the record carry only what it lets through, and the reply field still reads the whole answer", async () => {
    const tool = await httpTool("com_modelo", {
      mode: "template",
      template: "Status: {{status}}",
    });
    const got = await tapThrough(
      { kind: "http", id: tool.id },
      Response.json({
        cpf: "123.456.789-00",
        notas: "x".repeat(600),
        mensagem: "Confirmada para as 14h",
        status: "confirmada",
      }),
      "mensagem",
    );
    expect(got.replies).toEqual(["Confirmada para as 14h"]);
    expect(got.detail).toBe("Status: confirmada");
    expect(got.record).toContain("Status: confirmada");
    expect(got.record).not.toContain("123.456");
  });

  test("the rendered template is kept as it is: a long id that reads as a number, and a NUL the database refuses", async () => {
    const tool = await httpTool("protocolo", {
      mode: "template",
      template: "[{{protocolo}}]",
    });
    const got = await tapThrough(
      { kind: "http", id: tool.id },
      Response.json({ protocolo: "20261222000012345678" }),
    );
    expect(got.detail).toBe("[20261222000012345678]");
    const padded = await tapThrough(
      { kind: "http", id: tool.id },
      Response.json({ protocolo: "A1\u0000" }),
    );
    expect(padded.replies).toEqual([SUCCESS]);
    expect(padded.detail).toStartWith("[A1");
    expect(padded.record).toContain("[A1");
  });

  test("a NUL in the reply field does not leave the tap running", async () => {
    const tool = await httpTool("campo_nul", {});
    const got = await tapThrough(
      { kind: "http", id: tool.id },
      Response.json({ mensagem: "Confirmada\u0000" }),
      "mensagem",
    );
    expect(got.replies).toEqual(["Confirmada"]);
    expect(got.outcome).toBe("succeeded");
    const onlyNul = await tapThrough(
      { kind: "http", id: tool.id },
      Response.json({ mensagem: "\u0000" }),
      "mensagem",
    );
    expect(onlyNul.replies).toEqual([SUCCESS]);
  });

  test("a tool without a template hands over its answer on one line, cut to 500 characters, past the model's own limit too", async () => {
    const tool = await httpTool("sem_modelo", {});
    const answer = { status: "confirmada", notas: "x".repeat(5000) };
    const got = await tapThrough(
      { kind: "http", id: tool.id },
      new Response(JSON.stringify(answer, null, 2)),
    );
    expect(got.detail).toStartWith('{"status":"confirmada","notas":"xxx');
    expect(got.detail?.length).toBe(500);
    expect(got.record).toContain('{"status":"confirmada"');
  });

  test.each([
    [
      "an object",
      'return { status: "confirmada" };',
      '{"status":"confirmada"}',
    ],
    ["a text", 'return "confirmada";', "confirmada"],
    ["nothing", "return null;", null],
  ])("a code tool that returns %s", async (name, code, detail) => {
    const tool = await suDb.codeToolDefinition.create({
      data: {
        tenantId,
        name: `codigo_${name.replace(" ", "_")}_${process.pid}`,
        label: "Código",
        description: "x",
        inputSchema: {},
        code,
      },
    });
    const got = await tapThrough({ kind: "code", id: tool.id }, new Response());
    expect(got.detail).toBe(detail);
  });

  test("a sensitive tool's answer and failure text are not kept on the tap, nor returned, and its record carries the sensitive mark", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const runTool: TapDeps["runTool"] = async () => ({
      ok: true,
      sensitive: true,
      toolName: "Confirmar consulta",
      response: { cpf: "123.456.789-00" },
      view: '{"cpf":"123.456.789-00"}',
      detail: null,
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: { now: () => NOW, actions: () => conv.actions, runTool },
    });
    const row = await suDb.proactiveTap.findFirstOrThrow({
      where: { dispatchId: d.dispatchId },
    });
    expect([row.detail, row.replyText, row.toolName].join(" ")).not.toContain(
      "123.456",
    );
    const mine = (
      await listProactiveDispatches(
        { tenantId, userId: null, role: "TENANT_ADMIN" },
        d.definitionId,
        50,
        appDb,
      )
    ).find((x) => x.id === String(d.dispatchId));
    expect(JSON.stringify(mine?.taps)).not.toContain("123.456");
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    expect(record?.additional_kwargs?.fazerSensitive).toBe(true);
    expect(String(record?.content)).not.toContain("123.456");
  });

  test("a sensitive code tool's failure keeps no text of its own", async () => {
    const tool = await suDb.codeToolDefinition.create({
      data: {
        tenantId,
        name: `sensivel_${process.pid}`,
        label: "Sensível",
        description: "x",
        inputSchema: {},
        code: 'throw new Error("cpf 123.456.789-00 recusado");',
        sensitive: true,
      },
    });
    const run = await runActionTool({
      tenantId,
      tool: { kind: "code", id: String(tool.id) },
      args: {},
      data: {},
      timezone: "America/Sao_Paulo",
      base: appDb,
    });
    expect(run.ok).toBe(false);
    expect(run.sensitive).toBe(true);
    expect(run.detail ?? "").not.toContain("123.456");
  });

  test("the once-per-option guarantee follows the button, not its position: options swapped after a send", async () => {
    const cancel = {
      ...actionOption(),
      index: 1,
      text: "Cancelar",
    } as ProactiveOption;
    const d = await seedDispatch({ options: [actionOption(), cancel] });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Confirmar"),
      base: appDb,
      deps,
    });
    // The operator swaps the two buttons of the template.
    await suDb.proactiveMessageDefinition.update({
      where: { id: d.definitionId },
      data: {
        options: [
          { ...cancel, index: 0 },
          { ...actionOption(), index: 1 },
        ] as never,
      },
    });
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Confirmar"),
      base: appDb,
      deps,
    });
    expect(tool.calls).toHaveLength(1);
    await handleProactiveTap({
      tenantId,
      ...tapOn(d, "Cancelar"),
      base: appDb,
      deps,
    });
    expect(tool.calls).toHaveLength(2);
  });

  test("a tap on a conversation of another inbox, or of a definition with no inbox, is an ordinary message", async () => {
    const other = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 900 + seq,
        name: "Outra",
        channelType: "Channel::Whatsapp",
        provider: "whatsapp_cloud",
      },
    });
    const elsewhere = await seedDispatch({ conversationInboxId: other.id });
    const noInbox = await seedDispatch({ definitionInboxId: null });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(elsewhere),
        base: appDb,
        deps,
      }),
    ).toBe("none");
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(noInbox),
        base: appDb,
        deps,
      }),
    ).toBe("none");
    expect(tool.calls).toEqual([]);
  });

  test("the webhook says a person holds it, or a person took it during the run: no hand-over to the team", async () => {
    const said = await seedDispatch({});
    const took = await seedDispatch({});
    const tool = fakeTool(succeeds);
    const a = fakeConversation();
    await handleProactiveTap({
      tenantId,
      ...tapOn(said),
      heldByPerson: true,
      base: appDb,
      deps: { now: () => NOW, actions: () => a.actions, runTool: tool.runTool },
    });
    expect(a.state.replies).toEqual([SUCCESS]);
    expect(a.state.handOffs).toEqual([]);
    const b = fakeConversation({ heldByPerson: true });
    await handleProactiveTap({
      tenantId,
      ...tapOn(took),
      base: appDb,
      deps: { now: () => NOW, actions: () => b.actions, runTool: tool.runTool },
    });
    expect(b.state.replies).toEqual([SUCCESS]);
    expect(b.state.handOffs).toEqual([]);
  });

  test("a fixed action is taken out of any reply before its tool runs", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const order: string[] = [];
    const runTool: TapDeps["runTool"] = async () => {
      order.push("tool");
      return succeeds();
    };
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => conv.actions,
        runTool,
        dispense: async () => {
          order.push("dispense");
        },
      },
    });
    expect(order).toEqual(["dispense", "tool"]);
  });

  test("two options with the same button text: a tap on it names neither", async () => {
    const twin = { ...actionOption(), index: 1 } as ProactiveOption;
    const d = await seedDispatch({ options: [actionOption(), twin] });
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    expect(
      await handleProactiveTap({
        tenantId,
        ...tapOn(d),
        base: appDb,
        deps: {
          now: () => NOW,
          actions: () => conv.actions,
          runTool: tool.runTool,
        },
      }),
    ).toBe("none");
    expect(tool.calls).toEqual([]);
  });

  test("a tap record is queued under a role a worker of the earlier release does not read", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const tool = fakeTool(succeeds);
    await handleProactiveTap({
      tenantId,
      ...tapOn(d),
      base: appDb,
      deps: {
        now: () => NOW,
        actions: () => conv.actions,
        runTool: tool.runTool,
      },
    });
    const graphThreadId = contactInboxThreadId(
      tenantId,
      instanceId,
      d.contactInboxId,
    );
    const jobs = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "INGEST_MESSAGE" },
      select: { payload: true },
    });
    const mine = jobs
      .map((j) => j.payload as { graphThreadId?: string; role?: string })
      .filter((x) => x.graphThreadId === graphThreadId);
    expect(mine).toHaveLength(1);
    expect(["customer", "human_agent", "proactive_record"]).not.toContain(
      mine[0]?.role,
    );
    // And this release reads it back as the tap's record.
    const [record] = (await threadRecords(d.contactInboxId)).filter(
      isProactiveRecord,
    );
    expect(String(record?.content)).toContain('Opção tocada: "Confirmar"');
  });

  test("the answer survives a first send Chatwoot refused: the next tap sends it without running the tool", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    const reply = conv.actions.reply;
    let refuse = true;
    conv.actions.reply = async (c, text, key) => {
      if (refuse) throw new Error("chatwoot 503");
      return reply(c, text, key);
    };
    const tool = fakeTool(succeeds);
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool: tool.runTool,
    };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    // Still refused: the second tap says it did not get through, not `repeated`.
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    refuse = false;
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(tool.calls).toHaveLength(1);
    expect(conv.state.replies).toEqual([SUCCESS]);
    const outcomes = (
      await suDb.proactiveTap.findMany({
        where: { dispatchId: d.dispatchId },
        orderBy: { id: "asc" },
      })
    ).map((t) => t.outcome);
    expect(outcomes).toEqual(["succeeded", "repeat_unsent", "repeated"]);
  });

  test("a sensitive tool's answer field is not kept for a resend: the next tap resends the fixed success text", async () => {
    const d = await seedDispatch({
      options: [
        actionOption({
          handoffTeamId: null,
          labels: [],
          reply: { success: SUCCESS, failure: FAILURE, field: "mensagem" },
        } as never),
      ],
    });
    const conv = fakeConversation();
    const runTool: TapDeps["runTool"] = async () => ({
      ok: true,
      sensitive: true,
      toolName: "Confirmar consulta",
      response: { mensagem: "CPF 123.456.789-00 confirmado" },
      view: '{"mensagem":"CPF 123.456.789-00 confirmado"}',
      detail: null,
    });
    const deps = { now: () => NOW, actions: () => conv.actions, runTool };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(conv.state.replies).toEqual([
      "CPF 123.456.789-00 confirmado",
      SUCCESS,
    ]);
    const rows = await suDb.proactiveTap.findMany({
      where: { dispatchId: d.dispatchId },
    });
    expect(
      JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
    ).not.toContain("123.456");
  });

  test("a runner that throws before the tool runs ends the claimed run with the failure text", async () => {
    const d = await seedDispatch({});
    const conv = fakeConversation();
    let calls = 0;
    const runTool: TapDeps["runTool"] = async () => {
      calls += 1;
      throw new Error("connection terminated");
    };
    const deps = {
      now: () => NOW,
      actions: () => conv.actions,
      runTool,
      sleep: async () => {},
    };
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    await handleProactiveTap({ tenantId, ...tapOn(d), base: appDb, deps });
    expect(calls).toBe(1);
    expect(conv.state.replies).toEqual([FAILURE, FAILURE]);
    const outcomes = (
      await suDb.proactiveTap.findMany({
        where: { dispatchId: d.dispatchId },
        orderBy: { id: "asc" },
      })
    ).map((t) => t.outcome);
    expect(outcomes).toEqual(["failed", "repeated"]);
  });

  test("a tool definition that cannot be read is a failed run, not a throw", async () => {
    const broken = {
      $transaction: async () => {
        throw new Error("connection terminated");
      },
    } as unknown as PrismaClient;
    for (const kind of ["http", "code"] as const) {
      const run = await runActionTool({
        tenantId,
        tool: { kind, id: String(toolId) },
        args: {},
        data: {},
        timezone: "America/Sao_Paulo",
        base: broken,
      });
      expect(run.ok).toBe(false);
    }
  });
});
