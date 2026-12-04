import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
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
import { contactInboxThreadId } from "@/graph/checkpointer";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import {
  conversationDividerMessage,
  conversationStamp,
  MEMORY_HEAD_OPEN,
} from "@/graph/markers";
import {
  setLangfuseDeliveryRetryForTest,
  shutdownLangfuseClients,
} from "@/graph/observability";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import {
  carriesSensitiveTool,
  markedSensitive,
  SENSITIVE_KWARG,
} from "@/graph/tools/sensitive";
import { runCompaction } from "@/modules/memory/compact";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { otlpBodyText } from "../utils/otlp-capture";
import { captureProcessLog } from "../utils/process-log";

// Memory compaction flattens the attendance it folds into a transcript the summarizer reads, and the
// summary may repeat what it read. When the folded stretch holds a sensitive tool's call or result,
// that transcript is plain text without the mark: the summarizer's trace must go without content, and
// the head that replaces the stretch must carry the mark on, so a later turn that reads it is still
// one that read the result. Captured at the OTLP endpoint, with `sendContent` on.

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

const RESULT_PRIVATE = "CADASTRO-PRIVADO-5e21";
const OPEN_TEXT = "HORARIO-ABERTO-77c0";

class SummarizerModel extends BaseChatModel {
  calls = 0;
  constructor(
    private readonly reply: string,
    // What happens elsewhere while the summarizer is reading, outside every lock.
    private readonly during?: () => Promise<void>,
  ) {
    super({});
  }
  _llmType() {
    return "fake-summarizer";
  }
  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    this.calls += 1;
    await this.during?.();
    return {
      generations: [{ text: this.reply, message: new AIMessage(this.reply) }],
    };
  }
}

const REJECTION_MARK = "REJEITADO-PELO-PROVEDOR-9c3d";

// A provider that refuses the prompt and quotes it in its error, as a 400 from a real vendor does.
class QuotingRejectionModel extends BaseChatModel {
  calls = 0;
  constructor() {
    super({});
  }
  _llmType() {
    return "fake-quoting-rejection";
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.calls += 1;
    const prompt = messages.map((m) => String(m.content)).join("\n");
    throw Object.assign(new Error(`${REJECTION_MARK}: ${prompt}`), {
      status: 400,
    });
  }
}

let posted: string[] = [];
const realFetch = globalThis.fetch;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;

describe.skipIf(!dbUp)("memory compaction of a sensitive stretch", () => {
  beforeAll(async () => {
    setLangfuseDeliveryRetryForTest({ fetchRetryCount: 0, fetchRetryDelay: 1 });
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("http://lf-")) return realFetch(input, init);
      posted.push(otlpBodyText(init?.body));
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const t = await suDb.tenant.create({
      data: { name: "MCS", slug: `mcs-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 12,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const lf = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "lf",
        kind: "langfuse",
        baseUrl: "http://lf-compact.test",
        secret: encryptJson({ publicKey: "pk-3", secretKey: "sk-3" }),
      },
      select: { id: true },
    });
    await suDb.tenant.update({
      where: { id: tenantId },
      data: {
        settings: {
          langfuse: {
            enabled: true,
            credentialRef: `vault:${lf.id}`,
            sendContent: true,
            debug: false,
            sampleRate: 1,
          },
        },
      },
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        settings: { memory: { compaction: { enabled: true } } },
      },
    });
    agentId = agent.id;
  });

  afterEach(async () => {
    await shutdownLangfuseClients();
    posted = [];
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    setLangfuseDeliveryRetryForTest(undefined);
    if (tenantId) {
      for (const table of [
        "attendance_summaries",
        "execution_logs",
        "agent_tool_selections",
        "tool_definitions",
        "llm_usage",
        "agent_threads",
        "conversations",
        "inboxes",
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

  async function seedThread(
    saver: MemorySaver,
    threadId: string,
    contactInboxId: number,
    messages: BaseMessage[],
  ) {
    const graph = buildThreadStateGraph(saver);
    for (const m of messages) {
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: [m] },
        THREAD_STATE_NODE,
      );
    }
    await suDb.agentThread.upsert({
      where: {
        tenantId_chatwootInstanceId_contactInboxId: {
          tenantId,
          chatwootInstanceId: instanceId,
          contactInboxId,
        },
      },
      create: {
        tenantId,
        chatwootInstanceId: instanceId,
        contactInboxId,
        threadId,
      },
      update: {},
    });
  }

  async function readThread(
    saver: MemorySaver,
    threadId: string,
  ): Promise<BaseMessage[]> {
    const cp = await saver.get({ configurable: { thread_id: threadId } });
    return ((cp?.channel_values as { messages?: BaseMessage[] } | undefined)
      ?.messages ?? []) as BaseMessage[];
  }

  // One attendance closed by the next one's divider. `sensitive` marks the lookup step and its
  // answer as graph.ts does for a sensitive tool; the reply quotes the result either way.
  function attendance(
    closedId: number,
    openId: number,
    sensitive: boolean,
  ): BaseMessage[] {
    const mark = <M extends BaseMessage>(m: M): M =>
      sensitive ? markedSensitive(m) : m;
    return [
      new HumanMessage({
        content: "pode ver meu cadastro?",
        additional_kwargs: conversationStamp(closedId),
      }),
      mark(
        new AIMessage({
          content: "",
          tool_calls: [
            {
              name: "consultar_cadastro",
              args: { q: "eu" },
              id: `c${closedId}`,
            },
          ],
        }),
      ),
      mark(
        new ToolMessage({
          content: RESULT_PRIVATE,
          tool_call_id: `c${closedId}`,
          name: "consultar_cadastro",
        }),
      ),
      new AIMessage(`Seu cadastro: ${RESULT_PRIVATE}. ${OPEN_TEXT}`),
      conversationDividerMessage(openId, "oi, voltei"),
      new AIMessage("Oi! Como posso ajudar?"),
    ];
  }

  async function compact(
    saver: MemorySaver,
    contactInboxId: number,
    conversationId: number,
  ) {
    const model = new SummarizerModel(`Cliente consultou: ${RESULT_PRIVATE}.`);
    const res = await runCompaction(
      tenantId,
      {
        instanceId,
        contactInboxId,
        conversationId,
        agentId,
        reason: "new_attendance",
      },
      appDb,
      { checkpointer: saver, makeModel: () => model },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(model.calls).toBe(1);
    await shutdownLangfuseClients();
    return posted.join("\n");
  }

  test("a stretch that read a sensitive result is traced without content and leaves a marked head", async () => {
    const saver = new MemorySaver();
    const contactInboxId = 6101;
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    await seedThread(
      saver,
      threadId,
      contactInboxId,
      attendance(801, 802, true),
    );

    const exported = await compact(saver, contactInboxId, 801);
    // The summarizer's trace was sent (so the capture works) and holds neither the transcript nor
    // the summary that repeats the result.
    expect(posted.length).toBeGreaterThan(0);
    expect(exported).not.toContain(RESULT_PRIVATE);
    expect(exported).not.toContain(OPEN_TEXT);

    const after = await readThread(saver, threadId);
    expect(String(after[0]?.content)).toStartWith(MEMORY_HEAD_OPEN);
    expect(String(after[0]?.content)).toContain(RESULT_PRIVATE);
    expect(after[0]?.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
    // And a later turn reading the thread reads it as one that holds a sensitive result.
    expect(carriesSensitiveTool(after, new Set())).toBe(true);
  });

  test("a later stretch quoting a marked head is traced without content and keeps the mark", async () => {
    const saver = new MemorySaver();
    const contactInboxId = 6102;
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    await seedThread(
      saver,
      threadId,
      contactInboxId,
      attendance(811, 812, true),
    );
    await compact(saver, contactInboxId, 811);
    posted = [];
    // The second attendance closes on a third one, with no sensitive call of its own: its reply
    // quotes what only the marked head holds.
    const graph = buildThreadStateGraph(saver);
    for (const m of [
      new HumanMessage({
        content: "qual era meu cadastro?",
        additional_kwargs: conversationStamp(812),
      }),
      new AIMessage(`Era ${RESULT_PRIVATE}. ${OPEN_TEXT}`),
      conversationDividerMessage(813, "oi de novo"),
    ]) {
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: [m] },
        THREAD_STATE_NODE,
      );
    }
    const exported = await compact(saver, contactInboxId, 812);
    // The second summarizer read a reply quoting the head, with no mark in the stretch it folds.
    expect(posted.length).toBeGreaterThan(0);
    expect(exported).not.toContain(RESULT_PRIVATE);
    expect(exported).not.toContain(OPEN_TEXT);

    const after = await readThread(saver, threadId);
    expect(String(after[0]?.content)).toStartWith(MEMORY_HEAD_OPEN);
    // The new head still renders the first summary, which repeats the result.
    expect(String(after[0]?.content)).toContain(RESULT_PRIVATE);
    expect(after[0]?.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
  });

  // A sensitive stretch whose summary row committed while a turn held the thread, so the rewrite was
  // deferred. Before the retry the operator takes the tool's grant away: the stretch is still
  // unmarked in the thread, and no name in the toolset says what it holds any more. The row does.
  test("a deferred rewrite keeps the decision its summary was written under", async () => {
    const saver = new MemorySaver();
    const contactInboxId = 6104;
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "consultar_cadastro",
        label: "Consultar cadastro",
        urlTemplate: "https://cadastro.example.com/q",
        allowedHosts: ["cadastro.example.com"],
        sensitive: true,
      },
    });
    const grant = await suDb.agentToolSelection.create({
      data: {
        agentId,
        tenantId,
        knowledgeBaseIds: [],
        enabledTools: [],
        source: "HTTP",
        toolDefinitionId: tool.id,
      },
    });
    try {
      await seedThread(
        saver,
        threadId,
        contactInboxId,
        attendance(831, 832, false),
      );
      const model = new SummarizerModel(
        `Cliente consultou: ${RESULT_PRIVATE}.`,
        async () => markTurnInFlight(threadId),
      );
      try {
        const first = await runCompaction(
          tenantId,
          {
            instanceId,
            contactInboxId,
            conversationId: 831,
            agentId,
            reason: "new_attendance",
          },
          appDb,
          { checkpointer: saver, makeModel: () => model },
        );
        expect(first.outcome).toBe("reschedule");
      } finally {
        clearTurnInFlight(threadId);
      }
      expect(model.calls).toBe(1);
      expect(
        await suDb.attendanceSummary.count({
          where: { tenantId, contactInboxId },
        }),
      ).toBe(1);

      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
      const retry = await runCompaction(
        tenantId,
        {
          instanceId,
          contactInboxId,
          conversationId: 831,
          agentId,
          reason: "new_attendance",
        },
        appDb,
        { checkpointer: saver, makeModel: () => model },
      );
      expect(retry).toEqual({ outcome: "done" });
      // The row was reused, not paid for again.
      expect(model.calls).toBe(1);

      const after = await readThread(saver, threadId);
      expect(String(after[0]?.content)).toStartWith(MEMORY_HEAD_OPEN);
      expect(String(after[0]?.content)).toContain(RESULT_PRIVATE);
      expect(after[0]?.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
    } finally {
      await suDb.agentToolSelection.deleteMany({
        where: { toolDefinitionId: tool.id },
      });
      await suDb.toolDefinition.delete({ where: { id: tool.id } });
    }
  });

  // A turn of an agent that flags the tool now marks the stretch's call and result while the summarizer
  // is reading it, outside the lock. The ids do not change, so the rewrite's prefix check passes: the
  // decision has to come from the prefix it reads under the lock too.
  test("marks written while the summarizer ran reach the head", async () => {
    const saver = new MemorySaver();
    const contactInboxId = 6105;
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    await seedThread(
      saver,
      threadId,
      contactInboxId,
      attendance(841, 842, false),
    );
    const graph = buildThreadStateGraph(saver);
    const markStretch = async () => {
      const thread = await readThread(saver, threadId);
      const marked = thread
        .filter(
          (m) =>
            (m.getType() === "ai" &&
              (m as AIMessage).tool_calls?.some(
                (c) => c.name === "consultar_cadastro",
              )) ||
            (m.getType() === "tool" &&
              (m as ToolMessage).name === "consultar_cadastro"),
        )
        .map(markedSensitive);
      expect(marked).toHaveLength(2);
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: marked },
        THREAD_STATE_NODE,
      );
    };
    const model = new SummarizerModel(
      `Cliente consultou: ${RESULT_PRIVATE}.`,
      markStretch,
    );
    const res = await runCompaction(
      tenantId,
      {
        instanceId,
        contactInboxId,
        conversationId: 841,
        agentId,
        reason: "new_attendance",
      },
      appDb,
      { checkpointer: saver, makeModel: () => model },
    );
    expect(res).toEqual({ outcome: "done" });
    expect(model.calls).toBe(1);

    const after = await readThread(saver, threadId);
    expect(String(after[0]?.content)).toStartWith(MEMORY_HEAD_OPEN);
    expect(String(after[0]?.content)).toContain(RESULT_PRIVATE);
    expect(after[0]?.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
  });

  test("a plain stretch is traced with its content and leaves an unmarked head", async () => {
    const saver = new MemorySaver();
    const contactInboxId = 6103;
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    await seedThread(
      saver,
      threadId,
      contactInboxId,
      attendance(821, 822, false),
    );

    const exported = await compact(saver, contactInboxId, 821);
    expect(exported).toContain(OPEN_TEXT);

    const after = await readThread(saver, threadId);
    expect(String(after[0]?.content)).toStartWith(MEMORY_HEAD_OPEN);
    expect(after[0]?.additional_kwargs?.[SENSITIVE_KWARG]).toBeUndefined();
  });

  // The summarizer's provider rejects the transcript and quotes it back. The process log writes a
  // provider's error whole, except while the work has read a sensitive call or result.
  async function failedCompaction(sensitive: boolean, contactInboxId: number) {
    const saver = new MemorySaver();
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    const closedId = contactInboxId * 10;
    await seedThread(
      saver,
      threadId,
      contactInboxId,
      attendance(closedId, closedId + 1, sensitive),
    );
    const model = new QuotingRejectionModel();
    const capture = captureProcessLog();
    try {
      const res = await runCompaction(
        tenantId,
        {
          instanceId,
          contactInboxId,
          conversationId: closedId,
          agentId,
          reason: "new_attendance",
        },
        appDb,
        { checkpointer: saver, makeModel: () => model },
      );
      expect(res.outcome).toBe("fail");
    } finally {
      capture.stop();
    }
    expect(model.calls).toBeGreaterThan(0);
    return capture.lines.join("");
  }

  test("a summarizer rejection quoting a sensitive stretch leaves no text of it in the process log", async () => {
    const log = await failedCompaction(true, 6106);
    expect(log).toContain("summary failed");
    expect(log).not.toContain(RESULT_PRIVATE);
    expect(log).not.toContain(REJECTION_MARK);
  });

  test("a summarizer rejection on a plain stretch is logged with the provider's text", async () => {
    const log = await failedCompaction(false, 6107);
    expect(log).toContain(REJECTION_MARK);
    expect(log).toContain(OPEN_TEXT);
  });
});
