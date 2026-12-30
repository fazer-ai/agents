import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { modelPermitReading } from "@/graph/model-limit";
import {
  clearMediaAnnotations,
  stashMediaAnnotation,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { __resetChatwootVocabCache } from "@/modules/chatwoot/vocab";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import {
  armObserve,
  observeDedupeKey,
  runObserve,
  runObserveJob,
} from "@/modules/observe/job";
import { readMonitoringConfig } from "@/modules/observe/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import { until } from "../utils/poll";
import { captureProcessLog } from "../utils/process-log";
import {
  EmptyThenReplyModel,
  ResolveAndHandoffModel,
  UsageReportingModel,
} from "../utils/scripted-models";

// The OBSERVE job end to end: a burst arms one row per conversation, the tick reads
// Chatwoot, asks the model once, writes the label set deterministically, posts one private note
// when a label moved, and writes one `observe` line — with no customer-facing call anywhere.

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

const INBOX_ID = 91;
const OUR_BOT = 29;
const CONV = 9101;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let convRowId = 0n;
let inboxRowId = 0n;

const MONITORING = {
  labelGroups: [
    {
      name: "assunto",
      exclusive: true,
      values: ["cancelamento", "compra-de-ingresso", "outros"],
    },
  ],
};

interface ClientLog {
  labelsWritten: string[][];
  notes: string[];
  publicSends: number;
}

function message(
  id: number,
  content: string,
  type: "incoming" | "outgoing" = "incoming",
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    content,
    message_type: type === "incoming" ? 0 : 1,
    private: false,
    attachments: [],
    ...extra,
  };
}

// A Chatwoot double: the messages and labels the job reads, and a record of what it writes. The
// customer-facing sends are counted so the invariant of the whole feature can be asserted on it.
function stubClient(
  messages: unknown[],
  labels: string[],
  log: ClientLog,
): ChatwootClient {
  return {
    getMessages: async () => ({ payload: messages }),
    getConversationLabels: async () => [...labels],
    setConversationLabels: async (_id: number, next: string[]) => {
      log.labelsWritten.push(next);
      labels.splice(0, labels.length, ...next);
      return {};
    },
    sendPrivateNote: async (_id: number, text: string) => {
      log.notes.push(text);
      return {};
    },
    sendMessage: async () => {
      log.publicSends++;
      return {};
    },
    toggleTyping: async () => {
      log.publicSends++;
      return {};
    },
  } as unknown as ChatwootClient;
}

// THE SAME STUB WITH THE ACCOUNT'S OWN LABEL LIST, which is what the tool puts in its description
// (`<existing_labels>`); the plain stub above has no `listLabels`, so that read fails there. The trail
// itself names no title either way (label-writes.ts).
function stubClientWithVocab(
  messages: unknown[],
  labels: string[],
  log: ClientLog,
  vocabulary: string[],
): ChatwootClient {
  return {
    ...stubClient(messages, labels, log),
    listLabels: async () => [...vocabulary],
    listCustomAttributeDefinitions: async () => [],
  } as unknown as ChatwootClient;
}

// A model double that answers BOTH call shapes with usage metadata, so the usage row the job files
// under its own node can be asserted on: `withStructuredOutput` rides the same `invoke`, parsing
// the text the way an adapter would, and a text that is not JSON arrives with no parsed answer.
class VerdictModel extends UsageReportingModel {
  constructor(
    answer: unknown,
    private readonly counter: { n: number },
  ) {
    super([typeof answer === "string" ? answer : JSON.stringify(answer)]);
  }
  override async _generate(
    ...args: Parameters<UsageReportingModel["_generate"]>
  ): ReturnType<UsageReportingModel["_generate"]> {
    this.counter.n++;
    return super._generate(...args);
  }
  override withStructuredOutput(): never {
    return {
      invoke: async (
        messages: Parameters<UsageReportingModel["invoke"]>[0],
        options: Parameters<UsageReportingModel["invoke"]>[1],
      ) => {
        const raw = await this.invoke(messages, options);
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(String(raw.content));
        } catch {
          parsed = null;
        }
        return { raw, parsed };
      },
    } as never;
  }
}

function verdictModel(answer: unknown, calls: { n: number }): BaseChatModel {
  return new VerdictModel(answer, calls);
}

// A WATCHER'S TURN IS ITS TOOL CALLS. The graph asks the model, runs whatever it called, asks again,
// and the second answer is prose nobody delivers — so a double that calls a tool on the first hop
// and answers on the second is what an observation turn looks like end to end.
class LabellingModel {
  calls = 0;
  constructor(
    private readonly labels: string[],
    // Runs after the model "answers" and before the tool node asks the fence, which is the window
    // every one of these fences exists for: the world moved while the model was generating.
    private readonly whileGenerating?: () => Promise<unknown>,
  ) {}
  async invoke(): Promise<AIMessage> {
    this.calls++;
    return new AIMessage("pronto");
  }
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(): Promise<AIMessage> {
        self.calls++;
        n++;
        if (n === 1 && self.whileGenerating) await self.whileGenerating();
        return n === 1
          ? new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "set_labels",
                  args: { add: self.labels },
                  id: "call_labels",
                },
              ],
            })
          : new AIMessage("classifiquei a conversa.");
      },
    };
  }
}

// A LABELLING MODEL THAT REMEMBERS WHAT IT WAS SENT, for the wrap-up wording: the tick
// has no reply channel, so the instruction the budget adds must not tell it to answer a customer.
// A call the toolset does not have, answered with an error: beside a write it keeps the observation
// going to another model round (graph.ts `endsOnWrites`), which is the round the tests that use it
// are about. Without it a step of writes alone ends the turn.
const MISSING_TOOL_CALL = { name: "nao_existe", args: {}, id: "call_missing" };

class RecordingLabellingModel {
  calls = 0;
  readonly rounds: string[] = [];
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(msgs: BaseMessage[]): Promise<AIMessage> {
        self.calls++;
        n++;
        self.rounds.push(
          msgs
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : JSON.stringify(m.content),
            )
            .join("\n"),
        );
        return n === 1
          ? new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "set_labels",
                  args: { add: ["cancelamento"] },
                  id: "call_labels",
                },
                MISSING_TOOL_CALL,
              ],
            })
          : new AIMessage("");
      },
    };
  }
  async invoke(): Promise<AIMessage> {
    this.calls++;
    return new AIMessage("");
  }
}

// ...and one that decides nothing changed, which is what most ticks should look like.
class SilentModel {
  calls = 0;
  async invoke(): Promise<AIMessage> {
    this.calls++;
    return new AIMessage("");
  }
  bindTools(_tools: unknown) {
    const self = this;
    return {
      async invoke(): Promise<AIMessage> {
        self.calls++;
        return new AIMessage("nada mudou.");
      },
    };
  }
}

// ONE reader for this file, parameterised by stage: the tool logger writes `tool` lines and the
// tick writes `observe` ones, and a second `flowLogRows` call here would be a second reader for
// `flowlog-reader-scope.test.ts` to account for. Scoping stays in one place either way.
const stageLines = (stage: "observe" | "tool", withModel = false) =>
  flowLogRows(suDb, {
    where: { conversationId: convRowId, stage },
    orderBy: { id: "asc" },
    select: {
      status: true,
      level: true,
      detail: true,
      agentId: true,
      ...(withModel ? { model: true } : {}),
    },
  });
const observeLines = () => stageLines("observe");

describe.skipIf(!dbUp)("the OBSERVE job", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "OBS", slug: `obs-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 61,
      baseUrl: "https://chat.observe.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora",
        systemPrompt: "Você acompanha o SAC de uma bilheteria.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { monitoring: MONITORING },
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
        webhookRouteTokenHash: `obs-route-${process.pid}`,
        name: "Observadora",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ID,
        name: "SAC",
      },
    });
    // NOTE: the binding the tick asks about: a watcher only reaches a conversation because it is on
    // the inbox, and the job re-asks that at load and again before writing.
    inboxRowId = inbox.id;
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: inbox.id, agentId },
    });
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: CONV,
        inboxId: inbox.id,
        status: "open",
        threadId: chatwootThreadId(tenantId, instanceId, CONV),
      },
    });
    convRowId = conv.id;
  });

  afterAll(async () => {
    if (!dbUp) return;
    for (const table of [
      "full_detail_refs",
      "full_detail_contents",
      "execution_logs",
      "llm_usage",
      "scheduler_jobs",
      "conversations",
      "inbox_observers",
      "inboxes",
      "chatwoot_agent_bots",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
      "tenants",
    ]) {
      await suDb
        .$executeRawUnsafe(
          table === "tenants"
            ? `DELETE FROM tenants WHERE id = ${tenantId}`
            : `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        )
        .catch(() => {});
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const cfg = () => readMonitoringConfig({ monitoring: MONITORING });
  const detailOf = (
    lines: { detail: unknown }[],
    i: number,
  ): Record<string, unknown> => {
    const l = lines.at(i);
    if (!l) throw new Error(`no observe line at ${i}`);
    return l.detail as Record<string, unknown>;
  };
  const jobRow = () =>
    suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(
          chatwootThreadId(tenantId, instanceId, CONV),
          agentId,
        ),
      },
      select: { id: true, status: true, runAt: true, payload: true },
    });
  const mustRow = async () => {
    const r = await jobRow();
    if (!r) throw new Error("no OBSERVE row");
    return r;
  };

  test("a burst arms one row per conversation, and a second message joins it inside the window", async () => {
    const t0 = new Date("2026-09-03T12:00:00Z");
    const first = await armObserve({
      tenantId,
      instanceId,
      conversationId: CONV,
      agentId,
      reason: "burst",
      cfg: cfg(),
      base: appDb,
      now: t0,
    });
    expect(first).toBe("armed");
    const a = await mustRow();
    expect(a.status).toBe("PENDING");
    expect(a.runAt.getTime()).toBe(t0.getTime() + 20_000);

    const t1 = new Date(t0.getTime() + 15_000);
    await armObserve({
      tenantId,
      instanceId,
      conversationId: CONV,
      agentId,
      reason: "burst",
      cfg: cfg(),
      base: appDb,
      now: t1,
    });
    const b = await mustRow();
    expect(b.id).toBe(a.id);
    expect(b.runAt.getTime()).toBe(t1.getTime() + 20_000);
    expect((b.payload as { burstStartedAt: number }).burstStartedAt).toBe(
      t0.getTime(),
    );

    // The max window caps how far a chatty burst can push the verdict out.
    const t2 = new Date(t0.getTime() + 55_000);
    await armObserve({
      tenantId,
      instanceId,
      conversationId: CONV,
      agentId,
      reason: "burst",
      cfg: cfg(),
      base: appDb,
      now: t2,
    });
    expect((await mustRow()).runAt.getTime()).toBe(t0.getTime() + 60_000);

    // A resolve pulls the same row to now.
    const t3 = new Date(t0.getTime() + 58_000);
    await armObserve({
      tenantId,
      instanceId,
      conversationId: CONV,
      agentId,
      reason: "resolved",
      cfg: cfg(),
      base: appDb,
      now: t3,
    });
    const c = await mustRow();
    expect(c.runAt.getTime()).toBe(t3.getTime());
    expect((c.payload as { reason: string }).reason).toBe("resolved");
    expect(await suDb.schedulerJob.count({ where: { tenantId } })).toBe(1);
  });

  test("a conversation with nobody from the customer in view is skipped without a model call", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(7, "Bom dia!", "outgoing")], [], log),
        makeModel: () => verdictModel({ assunto: "outros" }, calls),
      },
    );
    expect(calls.n).toBe(0);
    expect(log.labelsWritten).toEqual([]);
    const last = (await observeLines()).at(-1);
    expect(last?.status).toBe("skipped");
    // NOTE: nothing to classify yet pages nobody.
    expect(last?.level).toBe("info");
  });

  test("an agent that stopped observing between the arm and the tick writes nothing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    await suDb.agent.update({
      where: { id: agentId },
      data: { mode: "production" },
    });
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () => stubClient([message(8, "cancela")], [], log),
          makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "monitoring" },
      });
    }
  });

  // TWO CLASSIFIERS, TWO ROWS. An inbox can carry a monitoring responder and a different observer,
  // and both arm by design. One row per conversation made the second upsert overwrite the first's
  // agent, so which persona classified was decided by delivery order.
  test("two monitoring agents on one conversation arm one row each", async () => {
    const other = await suDb.agent.create({
      data: {
        tenantId,
        name: "Segunda",
        systemPrompt: "p",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { monitoring: MONITORING },
      },
    });
    try {
      for (const id of [agentId, other.id])
        expect(
          await armObserve({
            tenantId,
            instanceId,
            conversationId: CONV + 7,
            agentId: id,
            reason: "burst",
            cfg: cfg(),
            base: appDb,
          }),
        ).toBe("armed");
      const rows = await suDb.schedulerJob.findMany({
        where: {
          tenantId,
          kind: "OBSERVE",
          dedupeKey: { contains: `:${CONV + 7}:` },
        },
        select: { dedupeKey: true, payload: true },
      });
      expect(rows).toHaveLength(2);
      expect(
        rows.map((r) => (r.payload as Record<string, unknown>).agentId).sort(),
      ).toEqual([String(agentId), String(other.id)].sort());
    } finally {
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, dedupeKey: { contains: `:${CONV + 7}:` } },
      });
      await suDb.agent.delete({ where: { id: other.id } });
    }
  });

  // The OBSERVE row is not retired by a detach, and `agentObservesNow` asks about the AGENT. Without
  // the binding check a watcher taken off the inbox still spends a model call and moves its labels.
  test("an observer detached while the verdict was queued writes nothing", async () => {
    const row = await suDb.inboxObserver.findFirstOrThrow({
      where: { tenantId, agentId },
      select: { id: true, inboxId: true, agentId: true },
    });
    await suDb.inboxObserver.delete({ where: { id: row.id } });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    try {
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
          },
        ),
      ).toEqual({ outcome: "done" });
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.inboxObserver.create({
        data: { tenantId, inboxId: row.inboxId, agentId: row.agentId },
      });
    }
  });

  test("a monitoring agent that answers the conversation, observing no inbox, still observes it", async () => {
    const row = await suDb.inboxObserver.findFirstOrThrow({
      where: { tenantId, agentId },
      select: { id: true, inboxId: true, agentId: true },
    });
    const { agentId: before } = await suDb.inbox.findUniqueOrThrow({
      where: { id: row.inboxId },
      select: { agentId: true },
    });
    await suDb.inboxObserver.delete({ where: { id: row.id } });
    await suDb.inbox.update({ where: { id: row.inboxId }, data: { agentId } });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    try {
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"]) as unknown as BaseChatModel,
        },
      );
      expect(log.labelsWritten).toEqual([["cancelamento"]]);
    } finally {
      await suDb.inbox.update({
        where: { id: row.inboxId },
        data: { agentId: before },
      });
      await suDb.inboxObserver.create({
        data: { tenantId, inboxId: row.inboxId, agentId: row.agentId },
      });
    }
  });

  // One unanchored page is Chatwoot's newest ~20 rows, so a window above that read one page and
  // called it the window. `before` walks older until the window is covered.
  test("a window wider than one page reads older pages", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    // Two pages of twenty, newest first, the way Chatwoot answers.
    const all = Array.from({ length: 40 }, (_, i) =>
      message(i + 1, `linha ${i + 1}`),
    );
    const asked: (number | undefined)[] = [];
    const client = stubClient([], ["compra-de-ingresso"], log);
    (client as { getMessages: unknown }).getMessages = async (
      _conv: number,
      opts?: { before?: number },
    ) => {
      asked.push(opts?.before);
      const upTo = opts?.before === undefined ? 41 : opts.before;
      return { payload: all.filter((m) => m.id < upTo).slice(-20) };
    };
    let prompt = "";
    (client as { getConversationLabels: unknown }).getConversationLabels =
      async () => ["compra-de-ingresso"];
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: { ...MONITORING, window: { messages: 30 } },
        },
      },
    });
    try {
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () => {
            const m = verdictModel(
              { assunto: "cancelamento", confidence: 0.5, reason: "r" },
              calls,
            );
            const inner = m.invoke.bind(m);
            (m as { invoke: unknown }).invoke = async (
              msgs: Parameters<typeof inner>[0],
              opts: Parameters<typeof inner>[1],
            ) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs, opts);
            };
            return m;
          },
        },
      );
      // The first read is unanchored, the second is anchored on the oldest id the first returned.
      expect(asked).toEqual([undefined, 21]);
      // And the transcript actually reaches back past one page.
      expect(prompt).toContain("linha 11");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  // NOTE: the gate sits next to the billed call, and that placement is what the line says: asked at
  // the top it would answer for every exit before it, and a conversation with nothing from the
  // customer would read as a tenant out of budget.
  test("over the ceiling, an exit that was never going to spend says its own reason", async () => {
    const monthStart = new Date(
      Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
    );
    await suDb.tenant.update({
      where: { id: tenantId },
      data: {
        settings: { spendCeiling: { enabled: true, monthlyInboxUsd: 10 } },
      },
    });
    await suDb.spendCostSnapshot.upsert({
      where: {
        tenantId_source_monthStart: { tenantId, source: "inbox", monthStart },
      },
      create: {
        tenantId,
        source: "inbox",
        monthStart,
        costUsd: 1000,
        polledAt: new Date(),
      },
      update: { costUsd: 1000, polledAt: new Date() },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    const before = (await observeLines()).length;
    try {
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            // Nobody from the customer in view: an exit that costs nothing.
            makeClient: async () =>
              stubClient(
                [message(1, "Olá! Como posso ajudar?", "outgoing")],
                [],
                log,
              ),
            makeModel: () => verdictModel({ assunto: "outros" }, calls),
          },
        ),
      ).toEqual({ outcome: "done" });
      expect(calls.n).toBe(0);
      const lines = await observeLines();
      expect(lines.length).toBe(before + 1);
      expect(detailOf(lines, -1).skipped).toBe("no_customer_message");
      expect(lines.at(-1)?.level).toBe("info");
    } finally {
      await suDb.spendCostSnapshot.deleteMany({ where: { tenantId } });
      await suDb.tenant.update({
        where: { id: tenantId },
        data: { settings: {} },
      });
    }
  });

  // NOTE: the one skip that stays a warn. Every other reason is the world moving under the tick, at
  // `info`; an observation lost to the budget is the one an operator can act on.
  test("over the ceiling, an observation that would have spent is skipped at warn", async () => {
    const monthStart = new Date(
      Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
    );
    await suDb.tenant.update({
      where: { id: tenantId },
      data: {
        settings: { spendCeiling: { enabled: true, monthlyInboxUsd: 10 } },
      },
    });
    await suDb.spendCostSnapshot.upsert({
      where: {
        tenantId_source_monthStart: { tenantId, source: "inbox", monthStart },
      },
      create: {
        tenantId,
        source: "inbox",
        monthStart,
        costUsd: 1000,
        polledAt: new Date(),
      },
      update: { costUsd: 1000, polledAt: new Date() },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    const before = (await observeLines()).length;
    try {
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
          },
        ),
      ).toEqual({ outcome: "done" });
      expect(calls.n).toBe(0);
      const lines = await observeLines();
      expect(lines.length).toBe(before + 1);
      expect(detailOf(lines, -1).skipped).toBe("spend_ceiling");
      expect(lines.at(-1)?.level).toBe("warn");
    } finally {
      await suDb.spendCostSnapshot.deleteMany({ where: { tenantId } });
      await suDb.tenant.update({
        where: { id: tenantId },
        data: { settings: {} },
      });
    }
  });

  // A burst queued while the agent was incremental must not outlive a flip to `on_resolve`: the row
  // is not retired by the edit, and the reload has to re-ask what the arm asked.
  test("a queued burst is dropped when the agent now classifies only on resolve", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: { monitoring: { ...MONITORING, analysis: "on_resolve" } },
      },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    try {
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
          },
        ),
      ).toEqual({ outcome: "done" });
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
      // ...and the resolve pass still runs, which is what the setting asks for.
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { status: "resolved" },
      });
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "resolved",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () =>
              verdictModel(
                { assunto: "cancelamento", confidence: 0.8, reason: "r" },
                calls,
              ),
          },
        ),
      ).toEqual({ outcome: "done" });
      expect(calls.n).toBe(1);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { status: "open" },
      });
    }
  });

  // NOTE: a pending resolve is not the burst this message joins. Read as one,
  // the new burst inherits the resolve's `burstStartedAt` — by then past the max window — and runs
  // immediately instead of waiting the window it was configured with.
  test("a customer who reopens after a pending resolve opens a new burst", async () => {
    const CONV_R = CONV + 11;
    const t0 = new Date("2026-09-04T10:00:00Z");
    expect(
      await armObserve({
        tenantId,
        instanceId,
        conversationId: CONV_R,
        agentId,
        reason: "burst",
        cfg: cfg(),
        base: appDb,
        now: t0,
      }),
    ).toBe("armed");
    // The conversation resolves: the same row is pulled to now.
    expect(
      await armObserve({
        tenantId,
        instanceId,
        conversationId: CONV_R,
        agentId,
        reason: "resolved",
        cfg: cfg(),
        base: appDb,
        now: new Date(t0.getTime() + 30_000),
      }),
    ).toBe("armed");
    // ...and the customer writes again before the worker claims it.
    const reopened = new Date(t0.getTime() + 120_000);
    expect(
      await armObserve({
        tenantId,
        instanceId,
        conversationId: CONV_R,
        agentId,
        reason: "burst",
        cfg: cfg(),
        base: appDb,
        now: reopened,
      }),
    ).toBe("armed");
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(
          chatwootThreadId(tenantId, instanceId, CONV_R),
          agentId,
        ),
      },
      select: { runAt: true, payload: true },
    });
    const payload = row.payload as Record<string, unknown>;
    expect(payload.reason).toBe("burst");
    // Its own burst, not the resolve's: the window is measured from the reopening.
    expect(payload.burstStartedAt).toBe(reopened.getTime());
    expect(row.runAt.getTime()).toBe(
      reopened.getTime() + cfg().debounce.windowSeconds * 1000,
    );
    await suDb.schedulerJob.deleteMany({
      where: { tenantId, dedupeKey: { contains: `:${CONV_R}:` } },
    });
  });

  // NOTE: one verdict per resolution. Chatwoot emits both accepted resolve events, and on an inbox
  // with two bindings each reaches its own route: four deliveries for one resolve. They fold while
  // the row is PENDING; once the first verdict is CLAIMED, an upsert putting it back to PENDING
  // would buy a second billed classification of the same resolution.
  test("a resolve already armed for this version arms nothing again", async () => {
    const CONV_M = CONV + 21;
    const key = observeDedupeKey(
      chatwootThreadId(tenantId, instanceId, CONV_M),
      agentId,
    );
    const arm = (mark: number | null) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: CONV_M,
        agentId,
        reason: "resolved" as const,
        cfg: cfg(),
        base: appDb,
        mark,
      });
    try {
      expect(await arm(1700.5)).toBe("armed");
      // The second event type, and the observer's own route: same resolution, same version.
      expect(await arm(1700.5)).toBe("off");
      // NOTE: ...and it is still off once the first verdict has been claimed and finished, the case
      // that would buy a second model call.
      await suDb.schedulerJob.updateMany({
        where: { tenantId, kind: "OBSERVE", dedupeKey: key },
        data: { status: "DONE" },
      });
      expect(await arm(1700.5)).toBe("off");
      expect(
        (
          await suDb.schedulerJob.findFirstOrThrow({
            where: { tenantId, kind: "OBSERVE", dedupeKey: key },
            select: { status: true },
          })
        ).status,
      ).toBe("DONE");
      // A LATER resolution has a newer version and arms.
      expect(await arm(1800.25)).toBe("armed");
      // NOTE: ...and an OLDER one does not. Resolved, reopened, resolved again, with a delivery of
      // the FIRST resolution still in flight: compared for equality it would arm, overwrite the
      // newer mark with the older, and buy the standing resolution a second billed classification.
      expect(await arm(1700.5)).toBe("off");
      expect(
        (
          await suDb.schedulerJob.findFirstOrThrow({
            where: { tenantId, kind: "OBSERVE", dedupeKey: key },
            select: { payload: true },
          })
        ).payload,
      ).toMatchObject({ resolveMark: 1800.25 });
      // A payload with no version cannot be deduplicated, and arms rather than being dropped.
      expect(await arm(null)).toBe("armed");
    } finally {
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, dedupeKey: key },
      });
    }
  });

  // A burst clears the mark, so the NEXT resolution arms even at the same version.
  test("a burst between two resolves clears the mark", async () => {
    const CONV_M = CONV + 22;
    const key = observeDedupeKey(
      chatwootThreadId(tenantId, instanceId, CONV_M),
      agentId,
    );
    try {
      expect(
        await armObserve({
          tenantId,
          instanceId,
          conversationId: CONV_M,
          agentId,
          reason: "resolved",
          cfg: cfg(),
          base: appDb,
          mark: 900,
        }),
      ).toBe("armed");
      expect(
        await armObserve({
          tenantId,
          instanceId,
          conversationId: CONV_M,
          agentId,
          reason: "burst",
          cfg: cfg(),
          base: appDb,
        }),
      ).toBe("armed");
      expect(
        await armObserve({
          tenantId,
          instanceId,
          conversationId: CONV_M,
          agentId,
          reason: "resolved",
          cfg: cfg(),
          base: appDb,
          mark: 900,
        }),
      ).toBe("armed");
    } finally {
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, dedupeKey: key },
      });
    }
  });

  // An `on_resolve` agent arms nothing on a reopening message, so the row queued for the old
  // resolution is still there — and it would classify a live conversation as if it had ended.
  test("a resolve verdict on a conversation that reopened writes nothing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    const before = (await observeLines()).length;
    expect(
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "resolved",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            verdictModel(
              { assunto: "cancelamento", confidence: 0.9, reason: "r" },
              calls,
            ),
        },
      ),
    ).toEqual({ outcome: "done" });
    expect(calls.n).toBe(0);
    expect(log.labelsWritten).toEqual([]);
    const lines = await observeLines();
    expect(lines.length).toBe(before + 1);
    expect(detailOf(lines, -1).skipped).toBe("conversation_reopened");
    expect(lines.at(-1)?.level).toBe("info");
  });

  // NOTE: a credential the vault cannot hand over is not an operator switching observation off, and
  // the one-shot resolve verdict must not be discarded for it.
  test("a model configuration that cannot be built fails the tick", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        modelConfig: {
          provider: "openai",
          model: "gpt-5.4-mini",
          credentialRef: "missing-on-purpose",
        },
      },
    });
    // NOTE: the job must not be MOOT, or completing is the right answer for a different reason.
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { status: "resolved" },
    });
    try {
      const result = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "resolved",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
        },
      );
      expect(result.outcome).toBe("fail");
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { modelConfig: { provider: "openai", model: "gpt-5.4-mini" } },
      });
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { status: "open" },
      });
    }
  });

  // NOTE: `/reset` clears the labels and the memory, but Chatwoot keeps every message, and this
  // module reads Chatwoot. Without a boundary the next verdict would read the erased episode's
  // demands, find no labels standing, and write the old classification straight back.
  test("the transcript starts after the reset boundary", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    let seen = "";
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { resetAtMessageId: 600 },
    });
    try {
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: 601,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient(
              [
                message(599, "quero cancelar meu ingresso"),
                message(601, "como faço pra chegar no evento?"),
              ],
              [],
              log,
            ),
          makeModel: () => {
            const m = verdictModel(
              { assunto: "outros", confidence: 0.9, reason: "r" },
              calls,
            );
            const inner = m.invoke.bind(m);
            (m as { invoke: unknown }).invoke = async (
              msgs: Parameters<typeof inner>[0],
              opts: Parameters<typeof inner>[1],
            ) => {
              seen = JSON.stringify(msgs);
              return inner(msgs, opts);
            };
            return m;
          },
        },
      );
      expect(calls.n).toBe(1);
      expect(seen).toContain("como faço pra chegar");
      expect(seen).not.toContain("quero cancelar meu ingresso");
    } finally {
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { resetAtMessageId: null },
      });
    }
  });

  // NOTE: upstream Chatwoot 404s the attachment-meta write-back, so an eager transcription lives
  // only in the in-process store, and this read path overlays it as the other two do.
  test("a cached transcription reaches the observer's transcript", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    let seen = "";
    const MSG = 701;
    stashMediaAnnotation(
      { tenantId, instanceId, messageId: MSG },
      { transcribedText: "quero transferir o ingresso pro meu irmão" },
    );
    try {
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: MSG,
        },
        appDb,
        {
          makeClient: async () => {
            const row = message(MSG, "");
            (row as { attachments?: unknown }).attachments = [
              { id: 1, file_type: "audio", data_url: "https://x/a.ogg" },
            ];
            return stubClient([row], [], log);
          },
          makeModel: () => {
            const m = verdictModel(
              { assunto: "outros", confidence: 0.9, reason: "r" },
              calls,
            );
            const inner = m.invoke.bind(m);
            (m as { invoke: unknown }).invoke = async (
              msgs: Parameters<typeof inner>[0],
              opts: Parameters<typeof inner>[1],
            ) => {
              seen = JSON.stringify(msgs);
              return inner(msgs, opts);
            };
            return m;
          },
        },
      );
      expect(seen).toContain("transferir o ingresso");
    } finally {
      clearMediaAnnotations();
    }
  });

  // NOTE: Chatwoot delivers out of order, and this id is what the reset fence orders against: a
  // delayed older delivery joining a burst must not push it backwards.
  test("a burst keeps the newest message id, not the last one to arrive", async () => {
    const CONV_M = CONV + 31;
    const key = observeDedupeKey(
      chatwootThreadId(tenantId, instanceId, CONV_M),
      agentId,
    );
    const arm = (atMessageId: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: CONV_M,
        agentId,
        reason: "burst" as const,
        cfg: cfg(),
        base: appDb,
        atMessageId,
      });
    const idOf = async () =>
      (
        (
          await suDb.schedulerJob.findFirstOrThrow({
            where: { tenantId, kind: "OBSERVE", dedupeKey: key },
            select: { payload: true },
          })
        ).payload as { atMessageId?: number }
      ).atMessageId;
    try {
      expect(await arm(900)).toBe("armed");
      expect(await idOf()).toBe(900);
      // The delayed older delivery joins and must not win.
      expect(await arm(880)).toBe("armed");
      expect(await idOf()).toBe(900);
      // A genuinely newer one does.
      expect(await arm(910)).toBe("armed");
      expect(await idOf()).toBe(910);
    } finally {
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, dedupeKey: key },
      });
    }
  });

  // NOTE: enough ROWS is not enough CONTEXT: a reply inside the window can quote something on an
  // older page, and a terse "sim" without its question is what the resolver exists for.
  test("paging continues for a quote the window points at", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    let seen = "";
    // Page 1 is a full page, the way Chatwoot answers when there is more behind it, and only its
    // newest two rows are usable; the quoted target only appears on page 2.
    const pages: Record<string, unknown[]> = {
      first: [
        ...Array.from({ length: 18 }, (_, i) =>
          message(900 + i, "nota da equipe", "outgoing", { private: true }),
        ),
        message(802, "quer cancelar o ingresso?", "outgoing"),
        message(803, "sim", "incoming", {
          content_attributes: { in_reply_to: 801 },
        }),
      ],
      older: [message(801, "boa tarde"), message(800, "oi")],
    };
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: 803,
      },
      appDb,
      {
        makeClient: async () => {
          const c = stubClient([], [], log);
          (c as { getMessages: unknown }).getMessages = async (
            _id: number,
            opts?: { before?: number },
          ) => ({
            payload: opts?.before === undefined ? pages.first : pages.older,
          });
          return c;
        },
        makeModel: () => {
          const m = verdictModel(
            { assunto: "outros", confidence: 0.9, reason: "r" },
            calls,
          );
          const inner = m.invoke.bind(m);
          (m as { invoke: unknown }).invoke = async (
            msgs: Parameters<typeof inner>[0],
            opts: Parameters<typeof inner>[1],
          ) => {
            seen = JSON.stringify(msgs);
            return inner(msgs, opts);
          };
          return m;
        },
      },
    );
    expect(calls.n).toBe(1);
    // The quoted line is rendered WITH the reply that points at it, not only as a row of its own.
    expect(seen).toContain(
      JSON.stringify('Cliente: <em resposta a: "boa tarde">\nsim').slice(1, -1),
    );
  });

  // NOTE: the row not having landed reads identical to a detach on the row alone, and completing
  // is PERMANENT for a resolve: the mark suppresses every later delivery.
  test("a tick armed in the attach window retries instead of completing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    const rows = await suDb.inboxObserver.findMany({
      where: { tenantId, agentId },
      select: { id: true, inboxId: true },
    });
    await suDb.inboxObserver.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    try {
      // Without the flag the same state is a detach, and completing is right.
      expect(
        await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "resolved",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
          },
        ),
      ).toEqual({ outcome: "done" });
      // With it, the tick is retried until the row is visible.
      const result = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "resolved",
          atMessageId: null,
          attaching: true,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
        },
      );
      expect(result.outcome).toBe("fail");
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      for (const r of rows)
        await suDb.inboxObserver.create({
          data: { tenantId, inboxId: r.inboxId, agentId },
        });
    }
  });

  // NOTE: ...and the row says it itself. `observeInbox` writes the row before Chatwoot is asked and
  // stamps it after, so an unstamped row IS the attach window, whether or not the arm carried a
  // flag (a job armed by a delivery that could not tell carries none).
  test("a tick against a row Chatwoot has not confirmed retries, flag or no flag", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    const rows = await suDb.inboxObserver.findMany({
      where: { tenantId, agentId },
      select: { id: true },
    });
    await suDb.inboxObserver.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { attachedAt: null },
    });
    try {
      const result = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "resolved",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => verdictModel({ assunto: "cancelamento" }, calls),
        },
      );
      expect(result.outcome).toBe("fail");
      expect(calls.n).toBe(0);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.inboxObserver.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { attachedAt: new Date() },
      });
    }
  });

  // NOTE: a scheduler job that fails is retried, and this tick is stateless on purpose (its own
  // thread, an in-memory checkpointer), so the retry re-runs the WHOLE turn from the top. With the
  // ordinary toolset a booking, an outbound POST or a charge can already have committed.
  test("a failure AFTER a tool ran ends the tick instead of arming a retry", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    // Calls the tool on the first hop, then dies on the second — the shape of a provider blip, a
    // timeout, or the tick's own deadline landing between two rounds.
    class DiesAfterTheTool {
      calls = 0;
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        const self = this;
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            self.calls++;
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { add: ["cancelamento"] },
                    id: "call_labels",
                  },
                  MISSING_TOOL_CALL,
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    const model = new DiesAfterTheTool();
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    // DONE, not fail: the label is written, and a retry would run the whole turn again — with
    // whatever else the model chose to call the first time.
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten.length).toBeGreaterThan(0);
    // And it is not silent: the operator still learns the observation did not finish.
    const lines = await stageLines("observe");
    const stopped = lines.filter(
      (l) => (l.detail as { retried?: boolean } | null)?.retried === false,
    );
    expect(stopped.length).toBeGreaterThan(0);
    expect(stopped.at(-1)?.level).toBe("warn");
  });

  test("a failure after a READ-ONLY call still retries", async () => {
    // A calculator and a knowledge search leave nothing behind, so there is nothing a retry
    // would repeat, and refusing it there throws away the run for free, which for an `on_resolve`
    // observer is its only chance.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class CalculatesThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  { name: "calculator", args: { expression: "2+2" }, id: "c1" },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new CalculatesThenDies() as unknown as BaseChatModel,
      },
    );
    // FAIL, so the scheduler retries: the provider died AFTER the calculator ran, which left nothing.
    expect(res).toEqual({ outcome: "fail", error: "observe: provider error" });
    const ran = (await stageLines("tool")).map((l) => [
      (l.detail as { tool?: string } | null)?.tool,
      l.status,
    ]);
    expect(ran).toContainEqual(["calculator", "ok"]);
    const last = (await stageLines("observe")).at(-1)?.detail as {
      failed?: string;
      retried?: boolean;
    } | null;
    expect(last?.failed).toBe("model_call");
    expect(last?.retried).toBeUndefined();
  });

  test("a tenant tool wearing the search_knowledge name counts as an effect", async () => {
    // The exemption is for the RAG SEARCH, and `search_knowledge` is not a name the assembly
    // reserves (only natives are): RAG is assembled LAST, so a legacy tenant row carrying it wins
    // the name. Exempting by name would hand the exemption to whatever that row does, an HTTP POST
    // included, and the retry would send it twice.
    const td = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "search_knowledge",
        label: "Busca antiga",
        method: "POST",
        urlTemplate: "https://8.8.8.8/v1/legacy",
        allowedHosts: ["8.8.8.8"],
      },
    });
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "HTTP",
        toolDefinitionId: td.id,
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    const realFetch = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      sent.push(String(input));
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class PostsThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [{ name: "search_knowledge", args: {}, id: "s1" }],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new PostsThenDies() as unknown as BaseChatModel,
        },
      );
      // The request left, so the tick is over: a retry would send it again.
      expect(sent.length).toBe(1);
      expect(res.outcome).toBe("done");
    } finally {
      globalThis.fetch = realFetch;
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
      await suDb.toolDefinition.delete({ where: { id: td.id } });
    }
  });

  const grantNatives = (enabledTools: string[]) =>
    suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "NATIVE",
        enabledTools,
        knowledgeBaseIds: [],
      },
    });

  // The bug it catches: an observer told to write an attribute, set the priority and leave a note
  // wrote the attribute and stopped, because its model calls one tool per response.
  test("three actions called one per response all reach the conversation, once each", async () => {
    const wrote: unknown[] = [];
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const steps = [
      {
        name: "set_custom_attribute",
        args: { key: "motivo", value: "cobranca" },
      },
      { name: "set_conversation_priority", args: { priority: "urgent" } },
      { name: "private_note", args: { content: "cobrado duas vezes" } },
    ];
    let calls = 0;
    const model = {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("");
      },
      bindTools: () => ({
        async invoke(): Promise<AIMessage> {
          const step = steps[calls++];
          return step
            ? new AIMessage({
                content: "",
                tool_calls: [{ ...step, id: `s${calls}` }],
              })
            : new AIMessage("pronto");
        },
      }),
    };
    const grant = await grantNatives(steps.map((s) => s.name));
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            ({
              ...stubClient([message(1, "cobraram duas vezes")], [], log),
              listCustomAttributeDefinitions: async () => [],
              setConversationCustomAttributes: async (
                _id: number,
                attrs: unknown,
              ) => {
                wrote.push(attrs);
                return {};
              },
              togglePriority: async (_id: number, p: unknown) => {
                wrote.push(p);
                return {};
              },
            }) as unknown as ChatwootClient,
          makeModel: () => model as unknown as BaseChatModel,
        },
      );
      expect(res.outcome).toBe("done");
      expect(wrote).toEqual([{ motivo: "cobranca" }, "urgent"]);
      expect(log.notes).toHaveLength(1);
      expect(log.notes[0]).toContain("cobrado duas vezes");
      expect(log.publicSends).toBe(0);
      expect(calls).toBe(4);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
    }
  });

  // A write that changed nothing is not the end of the observation: the model sees why and can fix
  // the call (graph.ts `endsOnWrites`, which reads the tick's own no-effect count). The kanban move
  // reports no effect on that count alone, with no fence report beside it.
  test("a write that reported no effect takes the observation to another model call", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let calls = 0;
    let bound: string[] = [];
    const model = {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("");
      },
      bindTools(tools: { name: string }[]) {
        bound = tools.map((t) => t.name);
        return {
          async invoke(): Promise<AIMessage> {
            calls++;
            return calls === 1
              ? new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      name: "kanban_move_card",
                      args: { targetStep: "Fechado" },
                      id: "k1",
                    },
                  ],
                })
              : new AIMessage("");
          },
        };
      },
    };
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res.outcome).toBe("done");
    // The call reached the real tool, not the error a missing one gets.
    expect(bound).toContain("kanban_move_card");
    expect(calls).toBe(2);
  });

  // The read/write split rides the tool object through the assembly and both wrappers, like the
  // effect-free mark: a GET goes on to a second model call that reads its body, a POST that is the
  // only write granted ends the observation on the first (graph.ts `endsOnWrites`), unless the answer is a status the operator
  // declared a result (a 409 for a taken slot), which the model still has to read.
  for (const [method, status, calls] of [
    ["GET", 200, 2],
    ["POST", 200, 1],
    ["POST", 409, 2],
  ] as const) {
    test(`an HTTP ${method} tool answered ${status} takes the observation to ${calls} model call(s)`, async () => {
      const td = await suDb.toolDefinition.create({
        data: {
          tenantId,
          name: `consulta_${method.toLowerCase()}`,
          label: "Consulta",
          method,
          urlTemplate: "https://8.8.8.8/v1/consulta",
          allowedHosts: ["8.8.8.8"],
          expectedStatuses: [409],
        },
      });
      const grant = await suDb.agentToolSelection.create({
        data: {
          tenantId,
          agentId,
          source: "HTTP",
          toolDefinitionId: td.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
      });
      const natives = await grantNatives(["calculator"]);
      const realFetch = globalThis.fetch;
      const sent: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        sent.push(String(input));
        return new Response('{"corpo":"da-consulta"}', {
          status,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
      const seen: BaseMessage[][] = [];
      const model = {
        async invoke(): Promise<AIMessage> {
          return new AIMessage("");
        },
        bindTools(_tools: unknown) {
          return {
            async invoke(msgs: BaseMessage[]): Promise<AIMessage> {
              seen.push(msgs);
              return seen.length === 1
                ? new AIMessage({
                    content: "",
                    tool_calls: [{ name: td.name, args: {}, id: "h1" }],
                  })
                : new AIMessage("");
            },
          };
        },
      };
      try {
        const res = await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClient([message(1, "quero cancelar")], [], log),
            makeModel: () => model as unknown as BaseChatModel,
          },
        );
        expect(res.outcome).toBe("done");
        expect(sent).toHaveLength(1);
        expect(seen).toHaveLength(calls);
        if (calls === 2) {
          const body = (seen[1] ?? [])
            .filter((m) => m.getType() === "tool")
            .map((m) => String(m.content))
            .join("\n");
          expect(body).toContain("da-consulta");
        }
      } finally {
        globalThis.fetch = realFetch;
        await suDb.agentToolSelection.delete({ where: { id: natives.id } });
        await suDb.agentToolSelection.delete({ where: { id: grant.id } });
        await suDb.toolDefinition.delete({ where: { id: td.id } });
      }
    });
  }

  test("the knowledge search keeps the retry, and it is the RAG tool that says so", async () => {
    // The other half of the case above: the exemption belongs to the tool the RAG builder made, and
    // it travels on the OBJECT (tools/effect-free.ts), through the prototype both wrappers use. The
    // search may well fail here — there is no embedding credential in a test tenant — and that
    // changes nothing: the count is taken at the tool boundary, before the invoke, because it has
    // to exist when the invoke threw.
    const kb = await suDb.knowledgeBase.create({
      data: { tenantId, name: "Base" },
      select: { id: true },
    });
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "RAG",
        enabledTools: ["search_knowledge"],
        knowledgeBaseIds: [kb.id],
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("no egress in a test");
    }) as unknown as typeof fetch;
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class SearchesThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "search_knowledge",
                    args: { query: "cancelamento" },
                    id: "k1",
                  },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new SearchesThenDies() as unknown as BaseChatModel,
        },
      );
      expect(res.outcome).toBe("fail");
      expect(log.labelsWritten).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
      await suDb.knowledgeBase.delete({ where: { id: kb.id } });
    }
  });

  test("skip_reply beside a read-only call does not burn the retry", async () => {
    // `skip_reply` performs nothing: its RETURN is the whole tool. Alone it ends the turn, so
    // the case only exists beside a companion — and then the turn goes on to another model round,
    // which is where the transient lands. Counting the decision as an effect would discard the run
    // for free.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class SkipsThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  { name: "calculator", args: { expression: "2+2" }, id: "c1" },
                  {
                    name: "skip_reply",
                    args: { reason: "acknowledged" },
                    id: "s1",
                  },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new SkipsThenDies() as unknown as BaseChatModel,
      },
    );
    expect(res.outcome).toBe("fail");
    expect(log.labelsWritten).toEqual([]);
  });

  test("a call the precondition refused is not a commit", async () => {
    // The counter increments BEFORE dispatching, because it has to exist when the invoke
    // threw. A guarded call that was refused never reached the handler, so counting it as committed
    // would throw away a free retry, which for an `on_resolve` observer is its only pass.
    const before = await suDb.agent.findFirstOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          toolPreconditions: {
            set_labels: {
              kind: "attribute",
              scope: "conversation",
              key: "liberado_para_etiquetar",
            },
          },
        } as never,
      },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class LabelsThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { add: ["cancelamento"] },
                    id: "l1",
                  },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new LabelsThenDies() as unknown as BaseChatModel,
        },
      );
      // The guard refused, so nothing was written and the tick is still worth retrying.
      expect(log.labelsWritten).toEqual([]);
      expect(res.outcome).toBe("fail");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: before.settings as never },
      });
    }
  });

  test("a labels read that fails does not take the tick with it", async () => {
    // A watcher does not have to be a classifier. One that only writes a private note has
    // nothing to do with labels, and an uncaught throw on this read would end its tick before the
    // graph is invoked, retried whole and eventually dead-lettered over a read it never needed.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const client = stubClient([message(1, "quero cancelar")], [], log);
    (
      client as unknown as { getConversationLabels: () => Promise<string[]> }
    ).getConversationLabels = async () => {
      throw new Error("labels endpoint 500");
    };
    class NotesOnly {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            return n === 1
              ? new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      name: "private_note",
                      args: { content: "cliente pediu cancelamento" },
                      id: "n1",
                    },
                  ],
                })
              : new AIMessage("anotei.");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => client,
        makeModel: () => new NotesOnly() as unknown as BaseChatModel,
      },
    );
    expect(res.outcome).toBe("done");
    expect(log.notes).toEqual(["cliente pediu cancelamento"]);
  });

  test("a fence that failed INSIDE the handler leaves the tick retryable", async () => {
    // The handler asks the fence again after its own read and before its own write. When that
    // ask fails, the tool returns without writing, but the dispatch was already counted; the handler
    // reports what it did NOT do on a separate counter, or the tick would read itself as committed
    // and drop an observation a retry would recover for free.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let generating = false;
    let asks = 0;
    const unreadable = appDb.$extends({
      query: {
        conversation: {
          async findUnique({ args, query }) {
            const sel = args.select as Record<string, unknown> | undefined;
            // The FIRST ask is the graph's, at dispatch, and it must pass: what this test is about
            // is the second one, from inside the handler.
            if (generating && sel?.resetAtMessageId === true && ++asks >= 2) {
              throw new Error("conversation row unreadable");
            }
            return query(args);
          },
        },
      },
    }) as unknown as typeof appDb;
    const model = new LabellingModel(["cancelamento"], async () => {
      generating = true;
    });
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      unreadable,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten).toEqual([]);
    expect(res.outcome).toBe("fail");
  });

  // Nobody waits on an observation this second, so its model call queues as background and yields
  // to customer replies under contention.
  test("the observer's model call holds a background permit", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const heldBackground: number[] = [];
    const model = new LabellingModel(["cancelamento"], async () => {
      heldBackground.push(modelPermitReading().heldBackground);
    });
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(heldBackground).toEqual([1]);
  });

  test("a refused EFFECT-FREE tool does not cancel out a real write", async () => {
    // The counter does not count an effect-free dispatch, so a report from one must not
    // subtract: otherwise a guarded `calculator` refusing in the same turn as a real `set_labels`
    // write reads as nothing committed, and the retry writes again.
    const before = await suDb.agent.findFirstOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          toolPreconditions: {
            calculator: {
              kind: "attribute",
              scope: "conversation",
              key: "pode_calcular",
            },
          },
        } as never,
      },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class WritesAndIsRefused {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  { name: "calculator", args: { expression: "2+2" }, id: "c1" },
                  {
                    name: "set_labels",
                    args: { add: ["cancelamento"] },
                    id: "l1",
                  },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new WritesAndIsRefused() as unknown as BaseChatModel,
        },
      );
      // The label write happened, so the tick is over: a retry would write it again.
      expect(log.labelsWritten).toEqual([["cancelamento"]]);
      expect(res.outcome).toBe("done");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: before.settings as never },
      });
    }
  });

  // The tick's graph reads one rendered prompt (frame, notes, transcript), which is not what the
  // customer said: the choice judge reads the transcript the tick read, by role.
  test("a customer_choice rule is judged on the conversation, not on the tick's prompt", async () => {
    const before = await suDb.agent.findFirstOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          toolPreconditions: { set_labels: { kind: "customer_choice" } },
        } as never,
      },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const judged: string[] = [];
    const heldBackground: number[] = [];
    class LabelsOnce {
      async invoke(msgs: { content: unknown }[]): Promise<AIMessage> {
        judged.push(String(msgs[1]?.content));
        heldBackground.push(modelPermitReading().heldBackground);
        return new AIMessage("NO");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            return n === 1
              ? new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      name: "set_labels",
                      args: { add: ["cancelamento"] },
                      id: "l1",
                    },
                  ],
                })
              : new AIMessage("pronto");
          },
        };
      }
    }
    try {
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient(
              [
                message(1, "quero cancelar", "incoming", {
                  created_at: 1_793_800_000,
                }),
              ],
              [],
              log,
            ),
          makeModel: () => new LabelsOnce() as unknown as BaseChatModel,
        },
      );
      expect(log.labelsWritten).toEqual([]);
      expect(judged).toHaveLength(1);
      // NOTE: dated, as the line was written: 1_793_800_000 is 2026-11-04 13:46 UTC, 10:46 in the
      // agent's default zone.
      expect(judged[0]).toContain(
        '<customer sent="04/11/2026 10:46">\nquero cancelar\n</customer>',
      );
      expect(judged[0]).not.toContain("Turno de observação");
      // NOTE: queued as the tick's own model call is, behind customer replies.
      expect(heldBackground).toEqual([1]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: before.settings as never },
      });
    }
  });

  test("a label call that changed nothing leaves the tick retryable", async () => {
    // No label moved, so no POST left: the dispatch was counted on the way in and the tick may
    // safely run again.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class SameLabelsThenDies {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { add: ["ja-estava"] },
                    id: "l1",
                  },
                ],
              });
            throw new Error("provider 503");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], ["ja-estava"], log),
        makeModel: () => new SameLabelsThenDies() as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten).toEqual([]);
    expect(res.outcome).toBe("fail");
  });

  test("a failure BEFORE any tool ran still retries", async () => {
    // The control the case above needs: nothing committed, so the scheduler is still the right
    // answer — and this is the ordinary transient, which is most of them.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class DiesFirst {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        return {
          async invoke(): Promise<AIMessage> {
            throw new Error("provider 503");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new DiesFirst() as unknown as BaseChatModel,
      },
    );
    expect(res.outcome).toBe("fail");
    expect(log.labelsWritten).toEqual([]);
  });

  // An observer that keeps full turn detail keeps its tick's audited prompt whole, as a reply does.
  test("a tick of an observer that keeps full detail keeps its audited prompt", async () => {
    await clearFlowLog(suDb, { tenantId });
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          observability: { logToolValues: true, fullDetailRetentionDays: 7 },
        },
      },
    });
    try {
      const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"]) as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      await settleFlowEvents();
      const kept = await suDb.$queryRaw<{ body: string }[]>`
        SELECT c.body FROM full_detail_refs r
          JOIN full_detail_contents c ON c.tenant_id = r.tenant_id AND c.hash = r.content_hash
         WHERE r.tenant_id = ${tenantId} AND r.kind = 'system_prompt'`;
      expect(kept).toHaveLength(1);
      expect(kept[0]?.body).toContain("bilheteria");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  // NOTE: the per-tool line, which `buildCallbacks` does not carry. Without it a watcher whose tool
  // fails finishes the graph normally and the tick reports `ok` with `acted: true`: a tool error
  // with no line and no alert, and no second copy anywhere, since the observer's checkpoint is
  // discarded.
  test("a tool call writes its own flow line under the tick", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const model = new LabellingModel(["cancelamento"]);
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    // NOTE: exactly one line, the call's, attributed to the watcher that made it.
    expect((await stageLines("tool")) as unknown[]).toEqual([
      {
        status: "ok",
        level: "info",
        detail: {
          tool: "set_labels",
          args: { add: "array(1)" },
          output: expect.stringMatching(/^string\(\d+\)$/),
          outputCut: false,
          resultSize: { chars: expect.any(Number), tokens: expect.any(Number) },
        },
        agentId,
      },
    ]);
  });

  // NOTE: a fallback that cannot be built is indistinguishable from no fallback at all, and the
  // primary answering fine is exactly when nobody finds out, so it is reported at build time.
  test("a fallback that cannot be built is reported even when the primary answers", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          // A provider with no credential in this tenant: buildFallbackModel has nothing to build.
          modelFallback: { provider: "anthropic", model: "claude-opus-5" },
        },
      },
    });
    const before = (await observeLines()).length;
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new SilentModel() as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      const lines = (await observeLines()).slice(before);
      const warned = lines.find(
        (l) =>
          (l.detail as { fallbackUnavailable?: string } | null)
            ?.fallbackUnavailable !== undefined,
      );
      expect(warned).toBeDefined();
      expect(warned?.level).toBe("warn");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  // NOTE: both providers down leaves one alarm. The `observe` stage emits its own error when the
  // tick fails, and alert coalescing keys on (channel, stage, level), so a second `observe`/`error`
  // line would bump one delivery to "×2" or send two. The attribution line is `info` with
  // `status: "error"`: it only says WHICH model died, since the stage carries the primary's label.
  test("when the fallback fails too, the attribution line does not raise a second alarm", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const calls = { n: 0 };
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          modelFallback: { provider: "openai", model: "gpt-5.4" },
        },
      },
    });
    // Only THIS tick's lines: the rows accumulate on the conversation across the file.
    const before = (await observeLines()).length;
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient(
              [message(1, "quero cancelar, não vou conseguir ir")],
              ["agente-off"],
              log,
            ),
          makeModel: () => {
            const m = verdictModel({ assunto: "outros" }, calls);
            (m as { invoke: unknown }).invoke = async () => {
              const err = new Error("service unavailable") as Error & {
                status?: number;
              };
              err.status = 503;
              throw err;
            };
            return m;
          },
        },
      );
      expect(res.outcome).toBe("fail");
      const lines = (await observeLines()).slice(before);
      const errors = lines.filter((l) => l.level === "error");
      // ONE alerting line for one failed tick. The attribution rides at `info`.
      expect(errors.length).toBe(1);
      const attribution = lines.find(
        (l) =>
          l.level === "info" &&
          (l.detail as Record<string, unknown> | null)?.fallbackFailed !==
            undefined,
      );
      expect(attribution?.status).toBe("error");
      // Both lines carry the failure class, which is what an alert keys a cause on.
      expect(
        (attribution?.detail as Record<string, unknown> | null)?.failure,
      ).toBe("HTTP 503");
      // The tick's own line was labelled with the primary, so it records the fallback's class apart.
      expect(
        (errors[0]?.detail as Record<string, unknown> | null)?.failure,
      ).toBeUndefined();
      expect(
        (errors[0]?.detail as Record<string, unknown> | null)?.fallbackFailure,
      ).toBe("HTTP 503");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
      await clearFlowLog(suDb, {
        tenantId,
        conversationId: convRowId,
        stage: "observe",
      });
    }
  });

  // NOTE: the tick's closing line names the model that answered: with the primary down and the
  // fallback answering, a line under the primary's name would read as the primary having worked.
  test("a tick the fallback answered closes under the fallback's name", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          modelFallback: { provider: "openai", model: "gpt-5.4" },
        },
      },
    });
    // Only THIS tick's lines: the rows accumulate on the conversation across the file.
    const before = (await observeLines()).length;
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: ((mc: { model: string }) => {
            if (mc.model === "gpt-5.4")
              return new SilentModel() as unknown as BaseChatModel;
            const unavailable = async (): Promise<never> => {
              throw Object.assign(new Error("service unavailable"), {
                status: 503,
              });
            };
            return {
              invoke: unavailable,
              bindTools: () => ({ invoke: unavailable }),
            } as unknown as BaseChatModel;
          }) as never,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      const lines = (await stageLines("observe", true)) as {
        status: string;
        model?: string | null;
        detail: unknown;
      }[];
      const tick = lines.slice(before);
      const took = tick.find(
        (l) => (l.detail as Record<string, unknown> | null)?.fallbackFrom,
      );
      expect(took?.model).toBe("gpt-5.4");
      // The rows are written fire-and-forget, so the closing line is found by what it says, not by id.
      const closing = tick.find(
        (l) =>
          (l.detail as Record<string, unknown> | null)?.acted !== undefined,
      );
      expect(closing).toMatchObject({ status: "ok", model: "gpt-5.4" });
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
      await clearFlowLog(suDb, {
        tenantId,
        conversationId: convRowId,
        stage: "observe",
      });
    }
  });

  // NOTE: the turn. A watcher runs the ordinary graph: the agent's own tools act on the
  // conversation, with no separate classifier or taxonomy.

  test("the tick runs the agent's turn, and its tool call is what writes", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const labels = ["agente-off", "compra-de-ingresso"];
    const model = new LabellingModel(["agente-off", "cancelamento"]);
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient(
            [
              message(1, "oi, comprei ingresso para sábado"),
              message(2, "Olá! Como posso ajudar?", "outgoing"),
              message(3, "quero cancelar, não vou conseguir ir"),
            ],
            labels,
            log,
          ),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    // `compra-de-ingresso` was on the conversation and the model did not name it, so it stays:
    // under the replace contract this same call deleted it by omission.
    expect(log.labelsWritten).toEqual([
      ["agente-off", "compra-de-ingresso", "cancelamento"],
    ]);
    // NOTHING REACHES THE CUSTOMER, which is the one promise the mode makes. The final prose is the
    // model talking to a wall: the turn delivers no reply, and the client it holds would refuse one.
    expect(log.publicSends).toBe(0);
    const lines = await observeLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe("ok");
    expect(lines[0]?.agentId).toBe(agentId);
    const detail = detailOf(lines, 0);
    expect(detail.acted).toBe(true);
    expect(detail.toolCalls).toBe(1);
    expect(detail.reason).toBe("burst");
  });

  test("a turn that calls nothing writes nothing, and says so on the trail", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const model = new SilentModel();
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "obrigado!")], ["cancelamento"], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
    expect(log.notes).toEqual([]);
    const detail = detailOf(await observeLines(), 0);
    expect(detail.acted).toBe(false);
    expect(detail.toolCalls).toBe(0);
  });

  test("the tick builds its client MUTED, with the persona's bot token", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let built: { botToken?: string; mute?: boolean } | null = null;
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async (config) => {
          built = config as { botToken?: string; mute?: boolean };
          return stubClient([message(1, "oi")], [], log);
        },
        makeModel: () => new SilentModel() as unknown as BaseChatModel,
      },
    );
    // The bot token is the persona's, so the private notes and labels it writes are signed by the
    // watcher and not by a person; the mute is what makes the rest of the graph safe to run.
    expect(built).not.toBeNull();
    expect((built as unknown as { botToken: string }).botToken).toBe("BOT");
    expect((built as unknown as { mute: boolean }).mute).toBe(true);
  });

  // NOTE: the fences. A turn has as many writes as the model has tool calls, so they are asked at
  // every tool HOP, where a tool that would write is stopped rather than after it already has.

  test("an agent flipped to answering while the tick was reading acts on nothing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const model = new LabellingModel(["cancelamento"], () =>
      suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      }),
    );
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    await suDb.agent.update({
      where: { id: agentId },
      data: { mode: "monitoring" },
    });
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
  });

  // NOTE: what "committed" may not include. The count is taken at dispatch and is deliberately
  // blind (a call that threw may have thrown after its write), but two exits are provably before
  // the write, and counting them costs the retry: the tick completes, and for an `on_resolve`
  // watcher the observation is never made.
  test("a dispatch its own schema rejected does not count as a write", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class BadArgsThenDown {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                // `labels` is an array in the schema. The parse fails inside `invoke`, before any
                // handler code, so no handler is there to say nothing was written.
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { labels: "cancelamento" },
                    id: "call_bad",
                  },
                ],
              });
            throw new Error("the model went down");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new BadArgsThenDown() as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten).toEqual([]);
    // Nothing committed, so the model failure is a RETRY and not a finished job.
    expect(res.outcome).toBe("fail");
    const detail = (await observeLines()).at(-1)?.detail as {
      toolCalls?: number;
      retried?: boolean;
    };
    expect(detail.toolCalls).toBe(0);
    expect(detail.retried).toBeUndefined();
  });

  test("a scope the conversation does not have does not count as a write", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class ContactScopeThenDown {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n === 1)
              return new AIMessage({
                content: "",
                // The watcher's toolset carries no contact, so this exits with a sentence and
                // writes nothing — a refusal the counter cannot tell from a write by reading it.
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { add: ["cancelamento"], scope: "contact" },
                    id: "call_contact",
                  },
                ],
              });
            throw new Error("the model went down");
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new ContactScopeThenDown() as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten).toEqual([]);
    expect(res.outcome).toBe("fail");
    const last = (await observeLines()).at(-1)?.detail as {
      toolCalls?: number;
    };
    expect(last.toolCalls).toBe(0);
  });

  // NOTE: the pair that could disagree. `agentObservesNow` reads the switch and the mode; the read
  // beside it reads the settings, a query later, and an operator who turns the agent off in between
  // leaves it looking at the new row, so it selects the switch too rather than `settings` alone.
  // The switch here is flipped for real, immediately before the query that observes it.
  test("an agent switched off between the fence's two reads acts on nothing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let generating = false;
    let flipped = false;
    // ON THE LAST FENCE CALL, and that is the whole difficulty of writing this test. The fence is
    // asked TWICE before a native tool writes — once by the graph's tool node, once by the tool's
    // own precondition — so a switch flipped during the first call's settings read is caught by the
    // second call's `agentObservesNow`, and the hole never shows. It is the LAST call, the one with
    // no re-ask after it, whose torn pair reaches the write.
    let settingsReads = 0;
    const racing = appDb.$extends({
      query: {
        agent: {
          async findUnique({ args, query }) {
            const sel = args.select as Record<string, unknown> | undefined;
            if (generating && sel?.settings === true) {
              settingsReads++;
              if (settingsReads === 2 && !flipped) {
                flipped = true;
                await suDb.agent.update({
                  where: { id: agentId },
                  data: { enabled: false },
                });
              }
            }
            return query(args);
          },
        },
      },
    }) as unknown as typeof appDb;
    const model = new LabellingModel(["cancelamento"], async () => {
      generating = true;
    });
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      racing,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    await suDb.agent.update({
      where: { id: agentId },
      data: { enabled: true },
    });
    expect(flipped).toBe(true);
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
    const rows = await observeLines();
    expect(rows.at(-1)?.status).toBe("skipped");
    expect((rows.at(-1)?.detail as { skipped?: string })?.skipped).toBe(
      "agent_no_longer_observes",
    );
    expect(rows.at(-1)?.level).toBe("info");
  });

  // NOTE: a withdrawal completes the tick; a fence that could not be read retries it. The two
  // answers are kept apart everywhere else in this module for the same reason they have to end
  // differently here: nothing re-arms this row on its own, an `on_resolve` agent has no later burst
  // and a resolve happens once, so a transient database blip that completes the job is a
  // conversation that is never classified.
  test("a fence that could not be read fails the tick instead of completing it", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let generating = false;
    // The fence's own conversation read, and only once the model is answering: the same read at
    // LOAD time is a different question, and failing it there is not what this test is about.
    const unreadable = appDb.$extends({
      query: {
        conversation: {
          async findUnique({ args, query }) {
            const sel = args.select as Record<string, unknown> | undefined;
            if (generating && sel?.resetAtMessageId === true) {
              throw new Error("conversation row unreadable");
            }
            return query(args);
          },
        },
      },
    }) as unknown as typeof appDb;
    const model = new LabellingModel(["cancelamento"], async () => {
      generating = true;
    });
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      unreadable,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res.outcome).toBe("fail");
    expect(log.labelsWritten).toEqual([]);
    const rows = await observeLines();
    expect(rows.at(-1)?.status).toBe("error");
    expect((rows.at(-1)?.detail as { failed?: string })?.failed).toBe(
      "conversation_unreadable",
    );
  });

  test("an unreadable fence AFTER a write stops instead of retrying", async () => {
    // The retryable refusals exist because nothing re-arms the row on its own, but the fence
    // is asked at EVERY hop, so an unreadable one can arrive after a write has already left. A
    // retry then repeats it, and for an HTTP POST or a booking that is the second charge.
    // At-most-once for the effects wins here exactly as it does for a model failure.
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    // Unreadable only ONCE THE FIRST WRITE LANDED, which is the whole point: the same read at load
    // time, or before any tool ran, is the case the two tests above already cover.
    const unreadable = appDb.$extends({
      query: {
        conversation: {
          async findUnique({ args, query }) {
            const sel = args.select as Record<string, unknown> | undefined;
            if (
              log.labelsWritten.length > 0 &&
              sel?.resetAtMessageId === true
            ) {
              throw new Error("conversation row unreadable");
            }
            return query(args);
          },
        },
      },
    }) as unknown as typeof appDb;
    class LabelsTwice {
      async invoke(): Promise<AIMessage> {
        return new AIMessage("pronto");
      }
      bindTools(_tools: unknown) {
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            n++;
            if (n > 2) return new AIMessage("classifiquei a conversa.");
            return new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "set_labels",
                  args: {
                    add: n === 1 ? ["cancelamento"] : ["compra-de-ingresso"],
                  },
                  id: `call_${n}`,
                },
                ...(n === 1 ? [MISSING_TOOL_CALL] : []),
              ],
            });
          },
        };
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      unreadable,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new LabelsTwice() as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten.length).toBe(1);
    expect(res.outcome).toBe("done");
    const rows = await observeLines();
    const last = rows.at(-1)?.detail as
      | { failed?: string; retried?: boolean }
      | undefined;
    expect(last?.failed).toBe("conversation_unreadable");
    expect(last?.retried).toBe(false);
    expect(rows.at(-1)?.level).toBe("warn");
  });

  // NOTE: a binding that has not landed is not a detach, at the tool fence as at load. Folded into
  // a permanent detach it would COMPLETE the job, and for an `on_resolve` watcher lose the
  // classification for good, because the resolve mark suppresses every later delivery.
  test("a binding still attaching at the fence retries instead of completing", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const rows = await suDb.inboxObserver.findMany({
      where: { tenantId, agentId },
      select: { id: true },
    });
    // Unstamped only after the model call starts, so the LOAD-time check passes and the FENCE is
    // the one that sees the pending row — which is exactly the detach/reattach straddle. Driven as
    // a burst rather than a resolve so the fence's own reopened check (which legitimately completes
    // a resolve tick on an open conversation) cannot answer first; the binding question, and
    // whether its answer is retryable, is the same either way.
    const model = new LabellingModel(["cancelamento"], async () => {
      await suDb.inboxObserver.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { attachedAt: null },
      });
    });
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => model as unknown as BaseChatModel,
        },
      );
      expect(res.outcome).toBe("fail");
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.inboxObserver.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { attachedAt: new Date() },
      });
    }
  });

  // NOTE: the prompt is a SNAPSHOT and the write is not computed from it. The block the model reads
  // is built at turn prep; the write is applied to the read taken INSIDE the label queue, the only
  // list still true at the moment of writing. Computed from the snapshot, a label somebody removed
  // mid-turn would come back, which is also why the tool description tells the model to name only
  // what changes (docs/chatwoot.md, "Labelling is a tool, and the model names a DELTA").
  test("the write is applied to the live read, not to the prompt's snapshot", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let reads = 0;
    const base = stubClient([message(1, "quero cancelar")], [], log);
    // First read (the prompt's) sees `vip`; a second read would see it gone. With one read there is
    // no second, and the model repeating `vip` cannot resurrect it.
    const drifting = {
      ...base,
      getConversationLabels: async () => {
        reads++;
        return reads === 1 ? ["vip"] : [];
      },
    } as unknown as typeof base;
    // The model names only what changes, as the tool asks. `vip` is in the prompt it read, and is
    // gone by the time the queue lets the write through.
    const model = new LabellingModel(["cancelamento"]);
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => drifting,
        makeModel: () => model as unknown as BaseChatModel,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    // Had the baseline been the prompt's snapshot, this would be ["vip", "cancelamento"] and would
    // put back the label taken off while the model was generating.
    const written = log.labelsWritten.at(-1);
    expect(written).toEqual(["cancelamento"]);
  });

  // NOTE: protecting and hiding come apart under the delta (docs/chatwoot.md, "Labelling is a
  // tool"): being shown a guarded label puts it at no risk, only naming it in `remove` does, and
  // that is refused. It is shown where the model acts FROM (the tool's description and
  // `<etiquetas-atuais>`), since hiding a value there makes a fenced agent invent a synonym for it.
  // The label-change HISTORY deliberately still drops it, and this test pins that: that block
  // narrates who moved what, and its filter (`namesGuardedTitle`) has edge cases of its own (a
  // guarded title first in the run, a locale gluing a particle to it, a line too long to scan).
  test("a guarded label is shown where the model acts, and still survives the write", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    __resetChatwootVocabCache();
    // The third model-facing place is the label HISTORY, the one that would name the guarded
    // label in Chatwoot's own sentence. The vocabulary knows `agente-off`, so a line about it is
    // recognisable, and it has to drop out all the same.
    const client = stubClientWithVocab(
      [
        message(1, "quero cancelar"),
        message(2, "Fulano adicionou agente-off", "incoming", {
          message_type: 2,
        }),
        message(3, "Fulano adicionou cancelamento", "incoming", {
          message_type: 2,
        }),
      ],
      [],
      log,
      ["cancelamento", "compra-de-ingresso", "agente-off"],
    );
    (client as { getConversationLabels: unknown }).getConversationLabels =
      async () => ["agente-off", "compra-de-ingresso"];
    let prompt = "";
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          setLabels: { protected: ["agente-off"] },
        },
      },
    });
    try {
      // A local stub, because LabellingModel's `bindTools` returns an invoke that takes no
      // arguments: what this test needs is exactly the two things it drops, the messages the model
      // was handed and the tool descriptions it was bound to.
      const seenTools: string[] = [];
      const model = {
        async invoke(): Promise<AIMessage> {
          return new AIMessage("pronto");
        },
        bindTools(tools: { name?: string; description?: string }[]) {
          for (const t of tools) seenTools.push(String(t.description ?? ""));
          let n = 0;
          return {
            async invoke(msgs: unknown): Promise<AIMessage> {
              prompt += JSON.stringify(msgs);
              n++;
              return n === 1
                ? new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        name: "set_labels",
                        args: { add: ["cancelamento"] },
                        id: "call_labels",
                      },
                    ],
                  })
                : new AIMessage("pronto");
            },
          };
        },
      };
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () => model as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      // The labels block names it, beside the ones that are not guarded.
      expect(prompt).toContain("compra-de-ingresso");
      expect(prompt).toContain("Fulano adicionou cancelamento");
      expect(prompt).toContain("agente-off");
      // And so does the tool's description, as one it refuses to move: the model learns the fence
      // from the declaration instead of spending a call to be told no.
      const labelsTool = seenTools.find((d) => d.includes("current_labels"));
      expect(labelsTool).toBeDefined();
      expect(labelsTool).toContain("agente-off");
      expect(labelsTool).toContain("refuses to add or remove");
      // The HISTORY line about it still does not: message 2 is "Fulano adicionou agente-off", and
      // the changes block drops it while keeping the line beside it. Value yes, narration no.
      expect(prompt).not.toContain("Fulano adicionou agente-off");
      // And the model asking for `cancelamento` alone did not take it off the conversation.
      const written = log.labelsWritten.at(-1);
      expect(written).toContain("agente-off");
      expect(written).toContain("cancelamento");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  // NOTE: the observer runs the ordinary toolset, so a tool whose URL carries `{{message_id}}` is as
  // legal on a tick as on a reactive turn; the tick supplies the burst's `atMessageId`, or such a
  // tool fails with a missing-placeholder error on EVERY observation.
  test("a burst hands its triggering message id to the tools", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const client = stubClient([message(1, "e o pedido?")], [], log);
    let calledUrl = "";
    const def = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: `eco_${process.pid}`,
        label: "Eco",
        method: "GET",
        // A public IP literal: the SSRF guard treats it as an IP and makes no DNS lookup, and the
        // injected fetch means nothing leaves this process.
        urlTemplate: "https://8.8.8.8/eco/{{message_id}}",
        allowedHosts: ["8.8.8.8"],
      },
    });
    const sel = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "HTTP",
        toolDefinitionId: def.id,
        knowledgeBaseIds: [],
        enabledTools: [def.name],
      },
    });
    try {
      const model = {
        async invoke(): Promise<AIMessage> {
          return new AIMessage("pronto");
        },
        bindTools() {
          let n = 0;
          return {
            async invoke(): Promise<AIMessage> {
              n++;
              return n === 1
                ? new AIMessage({
                    content: "",
                    tool_calls: [{ name: def.name, args: {}, id: "call_eco" }],
                  })
                : new AIMessage("pronto");
            },
          };
        },
      };
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: 4242,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () => model as unknown as BaseChatModel,
          outboundFetch: (async (url: string) => {
            calledUrl = String(url);
            return new Response('{"ok":true}', {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as unknown as typeof fetch,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(calledUrl).toContain("/eco/4242");
    } finally {
      await suDb.agentToolSelection.deleteMany({ where: { id: sel.id } });
      await suDb.toolDefinition.deleteMany({ where: { id: def.id } });
    }
  });

  // A watcher that reads a sensitive HTTP tool and then has its next model request rejected by a
  // provider that quotes the prompt. The process log writes provider errors whole, except in work that
  // has read a sensitive call or result: the quoted result must not reach it, and the status does.
  test("an observation that read a sensitive tool logs a model rejection without its text", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const client = stubClient([message(1, "e o laudo?")], [], log);
    const QUOTED = "LAUDO-PRIVADO-3f1a";
    const MARK = "OBS-RECUSA-77d2";
    let fetched = 0;
    const def = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: `laudo_${process.pid}`,
        label: "Laudo",
        method: "GET",
        urlTemplate: "https://8.8.8.8/laudo",
        allowedHosts: ["8.8.8.8"],
        sensitive: true,
      },
    });
    const sel = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "HTTP",
        toolDefinitionId: def.id,
        knowledgeBaseIds: [],
        enabledTools: [def.name],
      },
    });
    let rejected = 0;
    const capture = captureProcessLog();
    try {
      const model = {
        async invoke(): Promise<AIMessage> {
          return new AIMessage("pronto");
        },
        bindTools() {
          let n = 0;
          return {
            async invoke(messages: BaseMessage[]): Promise<AIMessage> {
              n++;
              if (n === 1)
                return new AIMessage({
                  content: "",
                  tool_calls: [{ name: def.name, args: {}, id: "call_laudo" }],
                });
              rejected++;
              throw Object.assign(
                new Error(`${MARK}: ${JSON.stringify(messages)}`),
                { status: 400 },
              );
            },
          };
        },
      };
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () => model as unknown as BaseChatModel,
          outboundFetch: (async () => {
            fetched++;
            return new Response(JSON.stringify({ laudo: QUOTED }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as unknown as typeof fetch,
        },
      ).catch(() => undefined);
    } finally {
      capture.stop();
      await suDb.agentToolSelection.deleteMany({ where: { id: sel.id } });
      await suDb.toolDefinition.deleteMany({ where: { id: def.id } });
    }
    expect(fetched).toBe(1);
    expect(rejected).toBeGreaterThan(0);
    const text = capture.lines.join("");
    expect(text).toContain('"status":400');
    expect(text).not.toContain(QUOTED);
    expect(text).not.toContain(MARK);
  });

  // NOTE: a watcher that transferred and then tried to close. An observation hands no `turnState`
  // down, so `resolve_conversation` takes its immediate branch and would take the conversation
  // straight back out of the human queue, with nothing said to the customer. The tool sees the
  // transfer only because this tick puts a `handoffState` in the toolset's context, and an
  // observation is the only turn shape that proves that line.
  test("an observation that transferred does not then close the conversation", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const statuses: string[] = [];
    // `muted: true`, unlike the rest of this file: production builds this client with `mute: true`,
    // and the transfer's own schema reads it (a muted turn is never asked for a customer-facing
    // line). The status toggles are recorded here because they are the whole assertion.
    const client = {
      ...stubClient([message(52, "quero falar com uma pessoa")], [], log),
      muted: true,
      toggleStatus: async (_id: number, status: string) => {
        statuses.push(status);
        return {};
      },
      getConversation: async (c: number) => ({
        id: c,
        status: "open",
        updated_at: 1_788_000_002.5,
      }),
    } as unknown as ChatwootClient;
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () =>
            new ResolveAndHandoffModel("acompanhando", {
              reason: "cliente pediu atendimento humano",
              resolveFirst: false,
            }) as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      // The transfer did happen (its private note is filed), and nothing closed after it.
      expect(log.notes).toContain("cliente pediu atendimento humano");
      expect(statuses).toEqual(["open"]);
      // ...and the tool's line says so, which is what the dashboard counts the handoff by.
      const handoffLine = (await stageLines("tool"))
        .filter(
          (l) =>
            (l.detail as { tool?: string } | null)?.tool === "handoff_to_human",
        )
        .at(-1);
      expect(
        (handoffLine?.detail as { handedOff?: boolean } | undefined)?.handedOff,
      ).toBe(true);
      expect(log.publicSends).toBe(0);
      const conv = await suDb.conversation.findUnique({
        where: { id: convRowId },
        select: { resolvedBy: true },
      });
      expect(conv?.resolvedBy).toBeNull();
    } finally {
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { resolvedBy: null, resolvedByAt: null },
      });
    }
  });

  // DISCOVERY IS THE ONE CALL THAT CAN HANG FOREVER, and before this it was the one call the
  // deadline did not cover: it was created after `buildToolset`. An MCP server that opens its stream
  // and never emits an endpoint waits with no timeout of its own, and `startScheduler` skips every
  // later tick while one is running — so one tenant's broken server stops everyone's reminders.
  test("an MCP server that never answers gives the tick back instead of hanging discovery", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const conn = await suDb.mcpServerConnection.create({
      data: {
        tenantId,
        name: `mudo-${process.pid}`,
        transport: "streamableHttp",
        url: "https://mudo.example.com/mcp",
      },
    });
    const sel = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "MCP",
        mcpServerConnectionId: conn.id,
        knowledgeBaseIds: [],
        enabledTools: ["qualquer_uma"],
      },
    });
    const started = Date.now();
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => new SilentModel() as unknown as BaseChatModel,
          // Opens and never says anything else, which is the SSE pathology in miniature.
          mcp: { connect: (() => new Promise(() => {})) as never },
          timeoutMs: 300,
        },
      );
      expect(res.outcome).toBe("fail");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(log.labelsWritten).toEqual([]);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: sel.id } });
      await suDb.mcpServerConnection.delete({ where: { id: conn.id } });
    }
  });

  // THE TICK RUNS ON THE SHARED SCHEDULER, so a provider that never answers is not just this
  // observation lost: `runSchedulerTick` awaits every handler and `startScheduler` skips the next
  // tick while one is still running, so reminders and every other job queue up behind it. The
  // verdict call this replaced carried a deadline; the graph invoke came up without one.
  test("a model that never answers gives the tick back instead of hanging the scheduler", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    // An ARRAY and not a `let`: control-flow analysis narrows a variable assigned only inside a
    // callback to `never`, and the release below stops type-checking.
    const release: (() => void)[] = [];
    const stalled = {
      calls: 0,
      async invoke(): Promise<AIMessage> {
        return new AIMessage("");
      },
      bindTools(_tools: unknown) {
        return {
          invoke(): Promise<AIMessage> {
            // Never resolves on its own: only the deadline can end this.
            return new Promise<AIMessage>((resolve) => {
              release.push(() => resolve(new AIMessage("tarde demais")));
            });
          },
        };
      },
    };
    const started = Date.now();
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => stalled as unknown as BaseChatModel,
        timeoutMs: 200,
      },
    );
    for (const r of release) r();
    expect(res.outcome).toBe("fail");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(log.labelsWritten).toEqual([]);
  });

  test("a run superseded after the model was asked still keeps the prompt it sent", async () => {
    await clearFlowLog(suDb, { tenantId });
    await suDb.$executeRaw`DELETE FROM full_detail_refs WHERE tenant_id = ${tenantId}`;
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          monitoring: MONITORING,
          observability: { logToolValues: true, fullDetailRetentionDays: 7 },
        },
      },
    });
    try {
      const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
      const job = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "OBSERVE",
          dedupeKey: `sup-keep-${process.pid}`,
          status: "CLAIMED",
          claimSeq: 6,
          runAt: new Date(),
          payload: {},
        },
      });
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"], () =>
              suDb.schedulerJob.update({
                where: { id: job.id },
                data: { claimSeq: 7 },
              }),
            ) as unknown as BaseChatModel,
          claim: { jobId: job.id, claimSeq: 6 },
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(detailOf(await observeLines(), 0).skipped).toBe("superseded");
      await settleFlowEvents();
      const kept = await suDb.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM full_detail_refs
         WHERE tenant_id = ${tenantId} AND kind = 'system_prompt'`;
      expect(kept[0]?.n).toBe(1);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  test("a superseded run acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const job = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: `sup-${process.pid}`,
        status: "CLAIMED",
        claimSeq: 6,
        runAt: new Date(),
        payload: {},
      },
    });
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        // A message that landed while the model answered re-armed the row, and a later tick claimed
        // it again, so the claim this run holds is no longer the current one.
        makeModel: () =>
          new LabellingModel(["cancelamento"], () =>
            suDb.schedulerJob.update({
              where: { id: job.id },
              data: { claimSeq: 7 },
            }),
          ) as unknown as BaseChatModel,
        claim: { jobId: job.id, claimSeq: 6 },
      },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
    const lines = await observeLines();
    expect(detailOf(lines, 0).skipped).toBe("superseded");
    // NOTE: the next tick reads the message that re-armed the row, so there is nothing to page
    // anyone about; at `warn` it would be most of the observe alerts.
    expect(lines[0]?.level).toBe("info");
  });

  // NOTE: the shared tick claims several rounds of observations and runs them
  // one provider bound at a time, so a claimed row can be re-armed while it WAITS for its permit.
  // That run is superseded before it starts, and the model must not be paid to find out at the tool
  // boundary.
  test("a run superseded while it waited for its permit does not reach the model", async () => {
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const job = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: `sup-wait-${process.pid}`,
        // Re-armed in place: back to PENDING, with the token the claim handed out unchanged.
        status: "PENDING",
        claimSeq: 3,
        runAt: new Date(),
        payload: {},
      },
    });
    const model = new LabellingModel(["cancelamento"]);
    let readConversation = false;
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => {
          readConversation = true;
          return stubClient([message(1, "quero cancelar")], [], log);
        },
        makeModel: () => model as unknown as BaseChatModel,
        claim: { jobId: job.id, claimSeq: 3 },
      },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(model.calls).toBe(0);
    expect(readConversation).toBe(false);
    expect(log.labelsWritten).toEqual([]);
    await suDb.schedulerJob.delete({ where: { id: job.id } });
  });

  test("a turn about a message the reset erased acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { resetAtMessageId: 500 },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: 400,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(600, "quero cancelar")], [], log),
        makeModel: () =>
          new LabellingModel(["cancelamento"]) as unknown as BaseChatModel,
      },
    );
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { resetAtMessageId: null },
    });
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
    const lines = await observeLines();
    expect(detailOf(lines, 0).skipped).toBe("reset");
    expect(lines[0]?.level).toBe("info");
  });

  // NOTE: the two withdrawals the fence answers that no other test reaches, here for the level as
  // much as for the refusal: each is the tick being right to stop, so each is `info`.
  test("a resolve verdict whose conversation reopened while the model answered acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { status: "resolved" },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "resolved",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"], () =>
              suDb.conversation.update({
                where: { id: convRowId },
                data: { status: "open" },
              }),
            ) as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(log.labelsWritten).toEqual([]);
      const lines = await observeLines();
      expect(detailOf(lines, -1).skipped).toBe("reopened");
      expect(lines.at(-1)?.level).toBe("info");
    } finally {
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { status: "open" },
      });
    }
  });

  test("a conversation the contact gate's rule stops covering while the model answered acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"], () =>
              suDb.agent.update({
                where: { id: agentId },
                data: {
                  settings: {
                    monitoring: MONITORING,
                    contactAuth: {
                      enabled: true,
                      rule: { kind: "label", label: "fora-do-escopo" },
                    },
                  },
                },
              }),
            ) as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(log.labelsWritten).toEqual([]);
      const lines = await observeLines();
      expect(detailOf(lines, -1).skipped).toBe("contact_auth_refused");
      expect(lines.at(-1)?.level).toBe("info");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  test("a burst whose agent moved to on_resolve while the model answered acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () =>
            new LabellingModel(["cancelamento"], () =>
              suDb.agent.update({
                where: { id: agentId },
                data: {
                  settings: {
                    monitoring: { ...MONITORING, analysis: "on_resolve" },
                  },
                },
              }),
            ) as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      expect(log.labelsWritten).toEqual([]);
      const lines = await observeLines();
      expect(detailOf(lines, -1).skipped).toBe("analysis_changed");
      expect(lines.at(-1)?.level).toBe("info");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  test("an observer taken off the inbox while the model answered acts on nothing", async () => {
    await clearFlowLog(suDb, { tenantId });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () =>
          new LabellingModel(["cancelamento"], () =>
            suDb.inboxObserver.deleteMany({
              where: { tenantId, inboxId: inboxRowId, agentId },
            }),
          ) as unknown as BaseChatModel,
      },
    );
    const stillThere = await suDb.inboxObserver.count({
      where: { tenantId, inboxId: inboxRowId, agentId },
    });
    await suDb.inboxObserver.createMany({
      data: [{ tenantId, inboxId: inboxRowId, agentId }],
      skipDuplicates: true,
    });
    // The detach has to have actually landed, or this asserts nothing about the fence.
    expect(stillThere).toBe(0);
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([]);
    const lines = await observeLines();
    expect(detailOf(lines, -1).skipped).toBe("agent_no_longer_on_inbox");
    expect(lines.at(-1)?.level).toBe("info");
  });

  // NOTE: the line says which label the observation applied and which one it replaced, since
  // Chatwoot keeps no history of a label write.
  test("the line records what the observation wrote, naming the operator's own labels", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClientWithVocab(
            [message(1, "quero cancelar")],
            ["compra-de-ingresso"],
            log,
            ["compra-de-ingresso", "cancelamento"],
          ),
        makeModel: () =>
          new LabellingModel(["cancelamento"]) as unknown as BaseChatModel,
      },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([["compra-de-ingresso", "cancelamento"]]);
    const detail = detailOf(await observeLines(), -1);
    expect(detail.acted).toBe(true);
    expect(detail.labels).toEqual([
      { scope: "conversation", added: 1, removed: 0, after: 2 },
    ]);
  });

  test("a tick that wrote no label leaves the key off the line", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([message(1, "quero cancelar")], [], log),
        makeModel: () => new SilentModel() as unknown as BaseChatModel,
      },
    );
    expect(log.labelsWritten).toEqual([]);
    const detail = detailOf(await observeLines(), -1);
    expect(detail.labels).toBeUndefined();
  });

  // NOTE: a label commits, and then the turn can still fail or be refused, neither of which is
  // retried, so a line without the write is the write lost for good.
  test("a write kept by a refusal after it is still on the line", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const job = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: `trail-sup-${process.pid}`,
        status: "CLAIMED",
        claimSeq: 6,
        runAt: new Date(),
        payload: {
          instanceId: instanceId.toString(),
          conversationId: CONV,
          agentId: agentId.toString(),
          reason: "burst",
          atMessageId: null,
        },
      },
    });
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClientWithVocab(
            [message(1, "quero cancelar")],
            ["compra-de-ingresso"],
            log,
            ["compra-de-ingresso", "cancelamento", "duvidas-evento"],
          ),
        // NOTE: the first model round writes, the second is refused: the fence is asked at every
        // tool hop, so a supersession that lands after the first write still stops the turn, and
        // the write stays.
        makeModel: () => {
          let n = 0;
          const rearm = async () => {
            await suDb.schedulerJob.update({
              where: { id: job.id },
              data: { claimSeq: 7 },
            });
          };
          return {
            bindTools: (_tools: unknown) => ({
              invoke: async (): Promise<AIMessage> => {
                n++;
                if (n === 2) await rearm();
                return new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      name: "set_labels",
                      args: {
                        add: n === 1 ? ["cancelamento"] : ["duvidas-evento"],
                      },
                      id: `call_labels_${n}`,
                    },
                    ...(n === 1 ? [MISSING_TOOL_CALL] : []),
                  ],
                });
              },
            }),
            invoke: async (): Promise<AIMessage> => new AIMessage(""),
          } as unknown as BaseChatModel;
        },
        claim: { jobId: job.id, claimSeq: 6 },
      },
    );
    expect(res).toEqual({ outcome: "done" });
    const lines = await observeLines();
    const last = detailOf(lines, -1);
    expect(last.skipped).toBe("superseded");
    expect(last.labels).toEqual([
      { scope: "conversation", added: 1, removed: 0, after: 2 },
    ]);
  });

  // A failed tick with nothing committed is run again by the scheduler while the job has attempts
  // left, so its line is `info` with `willRetry` then, and `warn` on the last attempt: the observer
  // answers nobody, so its failure is degraded labelling and never a lost message. Without a
  // scheduler behind it, the line keeps `error`.
  for (const [afterFailure, level, willRetry] of [
    ["retry", "info", true],
    ["dead_letter", "warn", false],
    [undefined, "error", undefined],
  ] as const) {
    test(`a failed model call with nothing committed, ${afterFailure ?? "no scheduler"}: ${level}`, async () => {
      await clearFlowLog(suDb, { tenantId });
      __resetChatwootVocabCache();
      const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClientWithVocab(
              [message(1, "quero cancelar")],
              ["compra-de-ingresso"],
              log,
              ["compra-de-ingresso", "cancelamento"],
            ),
          makeModel: () =>
            ({
              bindTools: () => ({
                invoke: async () => {
                  throw new Error("provider exploded");
                },
              }),
              invoke: async () => new AIMessage(""),
            }) as unknown as BaseChatModel,
          ...(afterFailure ? { afterFailure } : {}),
        },
      );
      expect(res.outcome).toBe("fail");
      const lines = await observeLines();
      const last = lines.at(-1);
      expect(last?.level).toBe(level);
      expect(last?.status).toBe("error");
      expect(detailOf(lines, -1).failed).toBe("model_call");
      expect(detailOf(lines, -1).willRetry).toBe(willRetry);
    });
  }

  // The scheduler's own entry point decides from the job's attempts, so a tick on its first attempt
  // is run again and one on its last is not.
  for (const [attempts, level, willRetry] of [
    [0, "info", true],
    [4, "warn", false],
  ] as const) {
    test(`the handler on attempt ${attempts + 1} writes its failure at ${level}`, async () => {
      await clearFlowLog(suDb, { tenantId });
      __resetChatwootVocabCache();
      const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
      const payload = {
        instanceId: String(instanceId),
        conversationId: CONV,
        agentId: String(agentId),
        reason: "burst",
        atMessageId: null,
      };
      const job = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "OBSERVE",
          dedupeKey: `observe-handler-test:${attempts}`,
          status: "CLAIMED",
          runAt: new Date(),
          attempts,
          payload,
        },
        select: { id: true, claimSeq: true },
      });
      const res = await runObserveJob(
        {
          id: job.id,
          tenantId,
          kind: "OBSERVE",
          payload,
          attempts,
          claimSeq: job.claimSeq,
        },
        appDb,
        {
          makeClient: async () =>
            stubClientWithVocab(
              [message(1, "quero cancelar")],
              ["compra-de-ingresso"],
              log,
              ["compra-de-ingresso", "cancelamento"],
            ),
          makeModel: () =>
            ({
              bindTools: () => ({
                invoke: async () => {
                  throw new Error("provider exploded");
                },
              }),
              invoke: async () => new AIMessage(""),
            }) as unknown as BaseChatModel,
        },
      );
      expect(res.outcome).toBe("fail");
      const lines = await observeLines();
      expect(lines.at(-1)?.level).toBe(level);
      expect(detailOf(lines, -1).willRetry).toBe(willRetry);
      await suDb.schedulerJob.delete({ where: { id: job.id } });
    });
  }

  // The empty-completion retry is written before the retry runs, so it is not the tick's outcome.
  test("an empty completion retried by the observer is an info line", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    class EmptyThenDone extends EmptyThenReplyModel {
      override bindTools() {
        return this;
      }
    }
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClientWithVocab(
            [message(1, "quero cancelar")],
            ["compra-de-ingresso"],
            log,
            ["compra-de-ingresso", "cancelamento"],
          ),
        makeModel: () => new EmptyThenDone("") as unknown as BaseChatModel,
      },
    );
    const retries = await until("the observer's retry line", async () => {
      const lines = (
        await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: { conversationId: convRowId, stage: "generate" },
          select: { level: true, detail: true },
        })
      ).filter(
        (r) =>
          (r.detail as Record<string, unknown> | null)?.node === "observer",
      );
      return lines.length > 0 ? lines : null;
    });
    expect(retries).toEqual([
      expect.objectContaining({
        level: "info",
        detail: expect.objectContaining({ retry: 1, willRetry: true }),
      }),
    ]);
  });

  // An observer whose key is dead fails every tick the same way; the line names the failure class,
  // so it reaches an error-only channel as one cause instead of a page per tick.
  test("an observer refused by its provider is one cause alert", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const channel = await suDb.alertChannel.create({
      data: {
        tenantId,
        type: "webhook",
        name: "erros",
        url: encryptJson("https://example.com/hook"),
        minLevel: "error",
        enabled: true,
      },
      select: { id: true },
    });
    try {
      for (let i = 0; i < 2; i++) {
        const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
        const res = await runObserve(
          tenantId,
          {
            instanceId,
            conversationId: CONV,
            agentId,
            reason: "burst",
            atMessageId: null,
          },
          appDb,
          {
            makeClient: async () =>
              stubClientWithVocab(
                [message(1, "quero cancelar")],
                ["compra-de-ingresso"],
                log,
                ["compra-de-ingresso", "cancelamento"],
              ),
            makeModel: () =>
              ({
                bindTools: () => ({
                  invoke: async () => {
                    throw Object.assign(new Error("invalid api key"), {
                      status: 401,
                    });
                  },
                }),
                invoke: async () => new AIMessage(""),
              }) as unknown as BaseChatModel,
          },
        );
        expect(res.outcome).toBe("fail");
      }
      const lines = await observeLines();
      expect(detailOf(lines, -1).failure).toBe("HTTP 401");
      const rows = await until("the alert counted twice", async () => {
        const found = await suDb.alertDelivery.findMany({
          where: { channelId: channel.id },
          select: { causeKey: true, count: true },
        });
        return (found[0]?.count ?? 0) >= 2 ? found : null;
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.causeKey).toMatch(/^observe:.+:HTTP 401$/);
      expect(rows[0]?.count).toBe(2);
    } finally {
      await suDb.alertDelivery.deleteMany({ where: { channelId: channel.id } });
      await suDb.alertChannel.delete({ where: { id: channel.id } });
    }
  });

  test("a write kept by a model failure after it is still on the line", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    // Writes the label on the first round, then blows up on the second.
    class WritesThenFails {
      calls = 0;
      bindTools(_tools: unknown) {
        const self = this;
        let n = 0;
        return {
          async invoke(): Promise<AIMessage> {
            self.calls++;
            n++;
            if (n === 1) {
              return new AIMessage({
                content: "",
                tool_calls: [
                  {
                    name: "set_labels",
                    args: { add: ["cancelamento"] },
                    id: "call_labels",
                  },
                  MISSING_TOOL_CALL,
                ],
              });
            }
            throw new Error("provider exploded");
          },
        };
      }
      async invoke(): Promise<AIMessage> {
        this.calls++;
        return new AIMessage("");
      }
    }
    const res = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClientWithVocab(
            [message(1, "quero cancelar")],
            ["compra-de-ingresso"],
            log,
            ["compra-de-ingresso", "cancelamento"],
          ),
        makeModel: () => new WritesThenFails() as unknown as BaseChatModel,
      },
    );
    // Done, not retried: a tool already committed.
    expect(res).toEqual({ outcome: "done" });
    expect(log.labelsWritten).toEqual([["compra-de-ingresso", "cancelamento"]]);
    const last = detailOf(await observeLines(), -1);
    expect(last.failed).toBe("model_call");
    expect(last.retried).toBe(false);
    expect(last.labels).toEqual([
      { scope: "conversation", added: 1, removed: 0, after: 2 },
    ]);
  });

  // NOTE: at `maxToolCalls: 3` the wrap-up lands on the round right after the first tool step, which
  // an observation reaches only when that step did not end it: here a call the toolset lacks.
  test("the budget's wrap-up tells the tick to finish with its tools, never to answer a customer", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: { monitoring: MONITORING, limits: { maxToolCalls: 3 } },
      },
    });
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const model = new RecordingLabellingModel();
    try {
      const res = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            stubClient([message(1, "quero cancelar")], [], log),
          makeModel: () => model as unknown as BaseChatModel,
        },
      );
      expect(res).toEqual({ outcome: "done" });
      const carrying = model.rounds.filter((r) =>
        r.includes("ferramentas permitidas neste turno"),
      );
      expect(carrying.length).toBeGreaterThan(0);
      for (const round of carrying) {
        expect(round).not.toContain("responda ao cliente");
        expect(round).toContain("encerre sem escrever nada");
      }
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: { monitoring: MONITORING } },
      });
    }
  });

  // NOTE: the label changes are activity rows, which the transcript drops on purpose; without
  // them the model cannot tell a label that never moved from one it has already flipped twice.
  test("the tick shows the model the label changes already recorded on the conversation", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () =>
          stubClientWithVocab(
            [
              message(1, "quero cancelar"),
              message(
                2,
                "Classificador SAC adicionou compra-de-ingresso",
                "incoming",
                {
                  message_type: 2,
                },
              ),
              message(
                3,
                "Assigned to Gi - Agente IA by Automation System",
                "incoming",
                {
                  message_type: 2,
                },
              ),
              message(
                4,
                "Classificador SAC removeu compra-de-ingresso",
                "incoming",
                {
                  message_type: 2,
                },
              ),
            ],
            ["cancelamento"],
            log,
            ["cancelamento", "compra-de-ingresso"],
          ),
        makeModel: () => {
          const m = new SilentModel() as unknown as BaseChatModel;
          const bind = (m as unknown as { bindTools: (t: unknown) => unknown })
            .bindTools;
          (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools = (
            tools: unknown,
          ) => {
            const bound = bind.call(m, tools) as {
              invoke: (msgs: unknown) => Promise<unknown>;
            };
            const inner = bound.invoke.bind(bound);
            bound.invoke = async (msgs: unknown) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs);
            };
            return bound;
          };
          return m;
        },
      },
    );
    expect(prompt).toContain("mudancas-de-etiqueta");
    expect(prompt).toContain("Classificador SAC adicionou compra-de-ingresso");
    expect(prompt).toContain("Classificador SAC removeu compra-de-ingresso");
    // The narration that is not about a label stays out.
    expect(prompt).not.toContain("Automation System");
    // And the transcript still counts messages, not activity.
    expect(prompt).toContain("quero cancelar");
  });

  // NOTE: the account catalog and the conversation's tags are two different tables:
  // `/labels` answers from `Label`, which an operator fills in Settings, and a tag `set_labels`
  // attaches goes through acts_as_taggable_on without creating a row there. So a title the model
  // invented is in no catalog at any TTL, and the conversation carrying it is the only place its own
  // history can be recognised from.
  test("a label the catalog never had is recognised from the conversation", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    const client = stubClientWithVocab(
      [
        message(1, "quero cancelar"),
        message(
          2,
          "Classificador SAC adicionou inventada-pelo-modelo",
          "incoming",
          {
            message_type: 2,
          },
        ),
      ],
      ["inventada-pelo-modelo"],
      log,
      // The catalog does not have it, and never will.
      ["cancelamento"],
    );
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => client,
        makeModel: () => {
          const m = new SilentModel() as unknown as BaseChatModel;
          const bind = (m as unknown as { bindTools: (t: unknown) => unknown })
            .bindTools;
          (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools = (
            tools: unknown,
          ) => {
            const bound = bind.call(m, tools) as {
              invoke: (msgs: unknown) => Promise<unknown>;
            };
            const inner = bound.invoke.bind(bound);
            bound.invoke = async (msgs: unknown) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs);
            };
            return bound;
          };
          return m;
        },
      },
    );
    expect(prompt).toContain(
      "Classificador SAC adicionou inventada-pelo-modelo",
    );
  });

  // NOTE: the cached vocabulary is two requests under one `Promise.all`: the labels and the custom
  // attribute DEFINITIONS. An attribute endpoint that fails must not take a good label catalog down
  // with it, since this block needs only the labels.
  test("an attribute endpoint that fails does not cost the label catalog", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    const client = {
      ...stubClient(
        [
          message(1, "quero cancelar"),
          message(2, "Classificador SAC adicionou cancelamento", "incoming", {
            message_type: 2,
          }),
        ],
        [],
        log,
      ),
      listLabels: async () => ["cancelamento"],
      listCustomAttributeDefinitions: async () => {
        throw new Error("attribute definitions are down");
      },
    } as unknown as ChatwootClient;
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => client,
        makeModel: () => {
          const m = new SilentModel() as unknown as BaseChatModel;
          const bind = (m as unknown as { bindTools: (t: unknown) => unknown })
            .bindTools;
          (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools = (
            tools: unknown,
          ) => {
            const bound = bind.call(m, tools) as {
              invoke: (msgs: unknown) => Promise<unknown>;
            };
            const inner = bound.invoke.bind(bound);
            bound.invoke = async (msgs: unknown) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs);
            };
            return bound;
          };
          return m;
        },
      },
    );
    expect(prompt).toContain("Classificador SAC adicionou cancelamento");
  });

  // NOTE: each list recognises changes the other cannot, so with one of them missing
  // "nothing changed here" is the one sentence a stateless observer would take as licence to decide
  // again. It says it could not read instead.
  test("an empty window is only claimed when both label reads succeeded", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    const client = {
      ...stubClient([message(1, "quero cancelar")], [], log),
      listLabels: async () => {
        throw new Error("labels are down");
      },
      listCustomAttributeDefinitions: async () => [],
    } as unknown as ChatwootClient;
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => client,
        makeModel: () => {
          const m = new SilentModel() as unknown as BaseChatModel;
          const bind = (m as unknown as { bindTools: (t: unknown) => unknown })
            .bindTools;
          (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools = (
            tools: unknown,
          ) => {
            const bound = bind.call(m, tools) as {
              invoke: (msgs: unknown) => Promise<unknown>;
            };
            const inner = bound.invoke.bind(bound);
            bound.invoke = async (msgs: unknown) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs);
            };
            return bound;
          };
          return m;
        },
      },
    );
    expect(prompt).toContain("não foi possível ler");
    // The notes block is the only one entitled to claim an empty window here.
    expect(prompt.match(/\(nenhuma nesta janela\)/g)?.length).toBe(1);
  });

  // NOTE: the reset's boundary is the /reset MESSAGE's id, and the command clears
  // the labels a dozen Chatwoot calls later, so the removal activity lands ABOVE it and survives the
  // filter the transcript is protected by. The next tick would read the erased episode's labels,
  // named, as a reason not to put them back.
  test("the reset's own label cleanup never reaches the prompt", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    await suDb.conversation.update({
      where: { id: convRowId },
      data: { resetAtMessageId: 700 },
    });
    try {
      const client = stubClientWithVocab(
        [
          // The reset's own cleanup: above the boundary, before anything was said since.
          message(701, "Fulano removeu compra-de-ingresso", "incoming", {
            message_type: 2,
            sender: null,
          }),
          // NOTE: the acknowledgement carries the name the command wrote into it, which is what
          // says where the cleanup ended.
          message(702, "🧪 Conversa limpa.", "outgoing", {
            content_attributes: { fazer_ai_send_id: "reset-ack:700" },
          }),
          message(703, "quero cancelar"),
          // And a change this episode actually made.
          message(704, "Classificador SAC adicionou cancelamento", "incoming", {
            message_type: 2,
            sender: null,
          }),
        ],
        [],
        log,
        ["compra-de-ingresso", "cancelamento"],
      );
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: 704,
        },
        appDb,
        {
          makeClient: async () => client,
          makeModel: () => {
            const m = new SilentModel() as unknown as BaseChatModel;
            const bind = (
              m as unknown as { bindTools: (t: unknown) => unknown }
            ).bindTools;
            (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools =
              (tools: unknown) => {
                const bound = bind.call(m, tools) as {
                  invoke: (msgs: unknown) => Promise<unknown>;
                };
                const inner = bound.invoke.bind(bound);
                bound.invoke = async (msgs: unknown) => {
                  prompt = JSON.stringify(msgs);
                  return inner(msgs);
                };
                return bound;
              };
            return m;
          },
        },
      );
      expect(prompt).toContain("Classificador SAC adicionou cancelamento");
      expect(prompt).not.toContain("Fulano removeu compra-de-ingresso");
    } finally {
      await suDb.conversation.update({
        where: { id: convRowId },
        data: { resetAtMessageId: null },
      });
    }
  });

  // NOTE: the mixed window: the catalog is down, so the reading is incomplete, but
  // the conversation's own labels still recognise a change. Dropping the line costs the model the
  // change it CAN see; handing it over silently makes an incomplete list look complete, which is
  // the same licence to decide again. The block does both.
  test("a partial read still shows the lines it recognised, marked incomplete", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    let prompt = "";
    const client = {
      ...stubClient(
        [
          message(1, "quero cancelar"),
          message(2, "Ana adicionou vip", "incoming", {
            message_type: 2,
            sender: null,
          }),
        ],
        ["vip"],
        log,
      ),
      listLabels: async () => {
        throw new Error("labels are down");
      },
      listCustomAttributeDefinitions: async () => [],
    } as unknown as ChatwootClient;
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: CONV,
        agentId,
        reason: "burst",
        atMessageId: null,
      },
      appDb,
      {
        makeClient: async () => client,
        makeModel: () => {
          const m = new SilentModel() as unknown as BaseChatModel;
          const bind = (m as unknown as { bindTools: (t: unknown) => unknown })
            .bindTools;
          (m as unknown as { bindTools: (t: unknown) => unknown }).bindTools = (
            tools: unknown,
          ) => {
            const bound = bind.call(m, tools) as {
              invoke: (msgs: unknown) => Promise<unknown>;
            };
            const inner = bound.invoke.bind(bound);
            bound.invoke = async (msgs: unknown) => {
              prompt = JSON.stringify(msgs);
              return inner(msgs);
            };
            return bound;
          };
          return m;
        },
      },
    );
    expect(prompt).toContain("Ana adicionou vip");
    expect(prompt).toContain('leitura=\\"incompleta\\"');
    expect(prompt).toContain("não está completa");
  });

  // NOTE: the vocabulary is a REQUEST, and every exit above the turn is an exit that costs nothing.
  // Reading it beside the notes would put a Chatwoot round trip on a cold cache in front of a tick
  // that is about to throw the answer away.
  test("a tick that ends before the turn never reads the vocabulary", async () => {
    await clearFlowLog(suDb, { tenantId });
    __resetChatwootVocabCache();
    const log: ClientLog = { labelsWritten: [], notes: [], publicSends: 0 };
    const vocab = { n: 0 };
    expect(
      await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: CONV,
          agentId,
          reason: "burst",
          atMessageId: null,
        },
        appDb,
        {
          makeClient: async () =>
            ({
              ...stubClient([message(1, "Olá!", "outgoing")], [], log),
              listLabels: async () => {
                vocab.n++;
                return ["cancelamento"];
              },
              listCustomAttributeDefinitions: async () => [],
            }) as unknown as ChatwootClient,
          makeModel: () => new SilentModel() as unknown as BaseChatModel,
        },
      ),
    ).toEqual({ outcome: "done" });
    expect(detailOf(await observeLines(), -1).skipped).toBe(
      "no_customer_message",
    );
    expect(vocab.n).toBe(0);
  });
});
