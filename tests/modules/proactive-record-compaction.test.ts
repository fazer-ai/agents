import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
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
  isMemoryHead,
  isProactiveRecord,
  memoryHeadMessage,
  proactiveRecordMessage,
  refusedProactiveRecord,
} from "@/graph/markers";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import { runCompaction } from "@/modules/memory/compact";
import { RETAINED_SLOT_KEY } from "@/modules/memory/cut";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// Memory compaction and a proactive message's send record: the customer may answer the template days
// later, so the record stays in the thread while its answer window is open, and is summarized once,
// after it closed.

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

class SummarizerModel extends BaseChatModel {
  seen: string[] = [];
  // Runs while the summary is being written.
  meanwhile: (() => Promise<unknown>) | null = null;
  constructor(private readonly reply: string) {
    super({});
  }
  _llmType() {
    return "fake-summarizer";
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages.map((m) => String(m.content)).join("\n"));
    await this.meanwhile?.();
    return {
      generations: [{ text: this.reply, message: new AIMessage(this.reply) }],
    };
  }
}

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
const NOW = new Date("2026-12-16T12:00:00.000Z");
const RECORD_TEXT = "Registro: lembrete da consulta das 14:30, toranja-8812";

describe.skipIf(!dbUp)("compaction and the send record", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "PRC", slug: `prc-${process.pid}` },
    });
    tenantId = t.id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 12,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      })
    ).id;
    agentId = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "x",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: { memory: { compaction: { enabled: true } } },
        },
      })
    ).id;
  });

  afterAll(async () => {
    await settleFlowEvents();
    if (tenantId)
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  async function seed(contactInboxId: number, messages: BaseMessage[]) {
    const saver = new MemorySaver();
    const threadId = contactInboxThreadId(tenantId, instanceId, contactInboxId);
    const graph = buildThreadStateGraph(saver);
    for (const m of messages)
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: [m] },
        THREAD_STATE_NODE,
      );
    await suDb.agentThread.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        contactInboxId,
        threadId,
      },
    });
    return { saver, threadId };
  }

  async function read(saver: MemorySaver, threadId: string) {
    const cp = await saver.get({ configurable: { thread_id: threadId } });
    return ((cp?.channel_values as { messages?: BaseMessage[] })?.messages ??
      []) as BaseMessage[];
  }

  // The record opens the attendance the template went out on (the template opened it), then the
  // customer and the agent talk, then a new attendance begins.
  const thread = (answerUntil: Date) => [
    proactiveRecordMessage(
      708,
      RECORD_TEXT,
      { dispatchId: "1", answerUntil },
      "ingest:9001",
    ),
    new HumanMessage({
      content: "obrigado, vou sim",
      additional_kwargs: conversationStamp(708),
    }),
    new AIMessage("Combinado!"),
    conversationDividerMessage(709, "oi, voltei"),
    new AIMessage("Oi!"),
  ];

  const compact = (
    contactInboxId: number,
    saver: MemorySaver,
    model: SummarizerModel,
  ) =>
    runCompaction(
      tenantId,
      {
        instanceId,
        contactInboxId,
        conversationId: 708,
        agentId,
        reason: "new_attendance",
      },
      appDb,
      { checkpointer: saver, makeModel: () => model, now: () => NOW },
    );

  test("a record whose window is open stays, right after the head, and is not summarized", async () => {
    const { saver, threadId } = await seed(
      7101,
      thread(new Date(NOW.getTime() + 3 * 86_400_000)),
    );
    const model = new SummarizerModel("Paciente confirmou presença.");
    expect((await compact(7101, saver, model)).outcome).toBe("done");
    const after = await read(saver, threadId);
    expect(isMemoryHead(after[0] as BaseMessage)).toBe(true);
    expect(isProactiveRecord(after[1] as BaseMessage)).toBe(true);
    expect(String(after[1]?.content)).toBe(RECORD_TEXT);
    // The attendance's own turns were summarized away, the new attendance is untouched.
    const texts = after.map((m) => String(m.content));
    expect(texts).not.toContain("obrigado, vou sim");
    expect(texts.at(-1)).toBe("Oi!");
    expect(model.seen.join("\n")).not.toContain("toranja-8812");
    expect(model.seen.join("\n")).toContain("obrigado, vou sim");
  });

  test("a record rewritten while the summary was being written keeps its new text", async () => {
    const { saver, threadId } = await seed(
      7104,
      thread(new Date(NOW.getTime() + 3 * 86_400_000)),
    );
    const model = new SummarizerModel("Paciente confirmou presença.");
    model.meanwhile = async () => {
      const [record] = await read(saver, threadId);
      await buildThreadStateGraph(saver).updateState(
        { configurable: { thread_id: threadId } },
        {
          messages: [
            refusedProactiveRecord(record as BaseMessage, "1", "não chegou"),
          ],
        },
        THREAD_STATE_NODE,
      );
    };
    expect((await compact(7104, saver, model)).outcome).toBe("done");
    const after = await read(saver, threadId);
    expect(isMemoryHead(after[0] as BaseMessage)).toBe(true);
    expect(after[1]?.content).toBe("não chegou");
    expect(after.map((m) => String(m.content))).not.toContain(RECORD_TEXT);
  });

  test("a record kept under the id the summary ends at does not stop a later compaction", async () => {
    // The first attendance is only the record and the customer's answer, so the record is kept under
    // the answer's id, the very id the first summary ends at.
    const { saver, threadId } = await seed(7103, [
      proactiveRecordMessage(
        708,
        RECORD_TEXT,
        {
          dispatchId: "1",
          answerUntil: new Date(NOW.getTime() + 3 * 86_400_000),
        },
        "ingest:9101",
      ),
      new HumanMessage({
        id: "ingest:9102",
        content: "obrigado, vou sim",
        additional_kwargs: conversationStamp(708),
      }),
      conversationDividerMessage(709, "oi, voltei"),
      new AIMessage({ id: "ai:9103", content: "Oi!" }),
    ]);
    const first = new SummarizerModel("Paciente confirmou presença.");
    expect((await compact(7103, saver, first)).outcome).toBe("done");
    const graph = buildThreadStateGraph(saver);
    for (const m of [
      new HumanMessage({
        id: "ingest:9104",
        content: "remarcar exame",
        additional_kwargs: conversationStamp(709),
      }),
      new AIMessage({ id: "ai:9105", content: "Remarcado." }),
      conversationDividerMessage(710, "bom dia"),
    ])
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: [m] },
        THREAD_STATE_NODE,
      );
    const second = new SummarizerModel("Paciente remarcou o exame.");
    const r = await runCompaction(
      tenantId,
      {
        instanceId,
        contactInboxId: 7103,
        conversationId: 709,
        agentId,
        reason: "new_attendance",
      },
      appDb,
      { checkpointer: saver, makeModel: () => second, now: () => NOW },
    );
    expect(r.outcome).toBe("done");
    expect(second.seen.join("\n")).toContain("remarcar exame");
    const texts = (await read(saver, threadId)).map((m) => String(m.content));
    expect(texts).not.toContain("remarcar exame");
    expect(texts).toContain(RECORD_TEXT);
  });

  // The record and the customer's answer are the whole first attendance, so the record is kept under the
  // answer's id, the one the first summary ends at. Later attendances hold only records and answers too.
  test("a record kept under the id a summary ended at gets a summary of its own, and so does the next one kept there", async () => {
    const DAY = 86_400_000;
    const contactInboxId = 7105;
    const record = (dispatchId: string, conversation: number, text: string) =>
      proactiveRecordMessage(
        conversation,
        text,
        {
          dispatchId,
          answerUntil: new Date(NOW.getTime() + Number(dispatchId) * 3 * DAY),
        },
        `ingest:910${dispatchId}`,
      );
    const { saver, threadId } = await seed(contactInboxId, [
      record("1", 708, RECORD_TEXT),
      new HumanMessage({
        id: "ingest:9200",
        content: "obrigado, vou sim",
        additional_kwargs: conversationStamp(708),
      }),
      record("2", 708, "Registro: segunda via, caqui-3301"),
      conversationDividerMessage(709, "oi, voltei"),
    ]);
    const pass = async (reply: string, days: number) => {
      const model = new SummarizerModel(reply);
      const r = await runCompaction(
        tenantId,
        {
          instanceId,
          contactInboxId,
          conversationId: 708,
          agentId,
          reason: "new_attendance",
        },
        appDb,
        {
          checkpointer: saver,
          makeModel: () => model,
          now: () => new Date(NOW.getTime() + days * DAY),
        },
      );
      expect(r.outcome).toBe("done");
      return model.seen.join("\n");
    };
    expect(await pass("Confirmou presença.", 0)).toContain("vou sim");
    expect(await pass("Recebeu o lembrete.", 4)).toContain("toranja-8812");
    expect(await pass("Recebeu a segunda via.", 7)).toContain("caqui-3301");
    const after = await read(saver, threadId);
    expect(after.some(isProactiveRecord)).toBe(false);
    for (const s of ["Confirmou", "o lembrete", "a segunda via"])
      expect(String(after[0]?.content)).toContain(s);
  });

  // The summary is written before the thread is rewritten, and a turn in between puts the rewrite off,
  // here twice. The record's window closes between the two.
  const DAY = 86_400_000;
  const inDays = (n: number) => new Date(NOW.getTime() + n * DAY);
  const ENDED = "Registro: mensagem encerrada, pitanga-5520";
  test.each([
    ["open", 7106, thread(inDays(1)), true],
    ["closed", 7107, thread(inDays(-1)), false],
    // It keeps its own place after the head, and the summary ends at another record.
    [
      "open, between a head and another record",
      7108,
      [
        memoryHeadMessage("Resumo anterior.", "ingest:9300"),
        proactiveRecordMessage(
          708,
          RECORD_TEXT,
          { dispatchId: "1", answerUntil: inDays(1) },
          "ingest:9301",
        ),
        proactiveRecordMessage(
          708,
          ENDED,
          { dispatchId: "2", answerUntil: inDays(-1) },
          "ingest:9302",
        ),
        conversationDividerMessage(709, "oi, voltei"),
      ],
      true,
    ],
  ] as const)(
    "a rewrite put off, with the record's window %s when the summary was written, loses no record",
    async (_, contactInboxId, messages, omitted) => {
      const { saver, threadId } = await seed(contactInboxId, [...messages]);
      const pass = async (reply: string, days: number, busy: boolean) => {
        const model = new SummarizerModel(reply);
        try {
          const r = await runCompaction(
            tenantId,
            {
              instanceId,
              contactInboxId,
              conversationId: 708,
              agentId,
              reason: "new_attendance",
            },
            appDb,
            {
              checkpointer: saver,
              makeModel: () => model,
              // Read after the check that no turn is running, and before the rewrite.
              now: () => {
                if (busy) markTurnInFlight(threadId);
                return inDays(days);
              },
            },
          );
          expect(r.outcome).toBe(busy ? "reschedule" : "done");
        } finally {
          if (busy) clearTurnInFlight(threadId);
        }
        return model.seen.join("\n");
      };
      const first = await pass("Primeira parte.", 0, true);
      expect(first.includes("toranja-8812")).toBe(!omitted);
      expect(await pass("não devia ser chamado", 2, true)).toBe("");
      expect(await pass("não devia ser chamado", 2, false)).toBe("");
      const left = await read(saver, threadId);
      const records = left.filter(isProactiveRecord);
      expect(records.map((m) => m.content)).toEqual(
        omitted ? [RECORD_TEXT] : [],
      );
      // Named as a kept one wherever it sits, so it neither dates the open attendance nor ends a summary.
      for (const m of records)
        expect(m.additional_kwargs[RETAINED_SLOT_KEY]).toBe(true);
      const last = await pass("Recebeu o lembrete.", 3, false);
      expect(last.includes("toranja-8812")).toBe(omitted);
      expect((await read(saver, threadId)).some(isProactiveRecord)).toBe(false);
    },
  );

  test("a record whose window closed is summarized with the rest and leaves the thread", async () => {
    const { saver, threadId } = await seed(
      7102,
      thread(new Date(NOW.getTime() - 1000)),
    );
    const model = new SummarizerModel("Paciente confirmou presença.");
    expect((await compact(7102, saver, model)).outcome).toBe("done");
    const after = await read(saver, threadId);
    expect(after.some(isProactiveRecord)).toBe(false);
    expect(model.seen.join("\n")).toContain("toranja-8812");
  });
});
