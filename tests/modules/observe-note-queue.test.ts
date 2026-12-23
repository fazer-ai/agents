import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import {
  armObserve,
  finalAssistantText,
  observeNoteDedupeKey,
  registerObserveHandler,
  retireRefusedObserve,
  runObserveJob,
} from "@/modules/observe/job";
import { readMonitoringConfig } from "@/modules/observe/settings";
import {
  type ClaimedJob,
  cancelPendingJobsByPrefixUpToMessage,
  failJob,
  reapStaleJobs,
} from "@/modules/scheduler/service";
import {
  announceReaped,
  getJobHandler,
  registerJobHandler,
  runClaimed,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { until } from "../utils/poll";
import { ScriptedCaptureModel } from "../utils/scripted-models";

// THE NOTES THAT ARRIVE WHILE A NOTE TURN RUNS (docs/chatwoot.md, "Notes as a trigger"): each one is
// answered by a later turn, whatever way the running one ends.

test("the prose answer is read from every text block a provider sends, and from nothing else", () => {
  const blocks = (type: string) =>
    finalAssistantText([
      new AIMessage({
        content: [
          { type: "thinking", thinking: "RACIOCINIO", text: "RACIOCINIO" },
          { type, text: "Parte um. " },
          { type, text: "Parte dois." },
        ] as never,
      }),
    ]);
  expect(blocks("text")).toBe("Parte um. Parte dois.");
  expect(blocks("output_text")).toBe("Parte um. Parte dois.");
});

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

const INBOX_ID = 2018;
const OUR_BOT = 2218;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let inboxRowId = 0n;
let nextConv = 21_020;
const realFetch = globalThis.fetch;

interface ClientLog {
  notes: string[];
  publicSends: number;
  labelsWritten: string[][];
  statusChanges: number;
}

function stubClient(messages: unknown[], log: ClientLog): ChatwootClient {
  return {
    getMessages: async () => ({ payload: messages }),
    getConversationLabels: async () => [],
    setConversationLabels: async (_id: number, next: string[]) => {
      log.labelsWritten.push(next);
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
    toggleStatus: async () => {
      log.statusChanges++;
      return {};
    },
    assignConversation: async () => {
      log.statusChanges++;
      return {};
    },
  } as unknown as ChatwootClient;
}

const newLog = (): ClientLog => ({
  notes: [],
  publicSends: 0,
  labelsWritten: [],
  statusChanges: 0,
});

const note = (id: number, content: string) => ({
  id,
  content,
  message_type: 1,
  private: true,
  attachments: [],
  sender: { type: "user", id: 3, name: "Ana" },
});
describe.skipIf(!dbUp)("the notes waiting behind a note turn", () => {
  beforeAll(async () => {
    globalThis.fetch = (async () => {
      posts += 1;
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    const t = await suDb.tenant.create({
      data: { name: "QUEUE", slug: `queue-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 2018,
      baseUrl: "https://chat.queue.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Analista",
        systemPrompt: "Você analisa reclamações e responde à equipe.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { monitoring: { notes: { trigger: "all" } } },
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
        webhookRouteTokenHash: `queue-route-${process.pid}`,
        name: "Analista",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ID,
        name: "Reclamações",
        agentId,
      },
    });
    inboxRowId = inbox.id;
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

  const settings = (monitoring: Record<string, unknown> = {}) => ({
    notes: { trigger: "all" },
    debounce: { windowSeconds: 0, maxWindowSeconds: 60 },
    ...monitoring,
  });
  let monitoring: Record<string, unknown> = settings();

  async function configure(
    next: Record<string, unknown> = {},
    rest: Record<string, unknown> = {},
  ) {
    monitoring = settings(next);
    await suDb.agent.update({
      where: { id: agentId },
      data: { settings: { monitoring, ...rest } as never },
    });
  }

  async function seedConversation(attributes: Record<string, unknown> = {}) {
    const convId = nextConv++;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        inboxId: inboxRowId,
        threadId: chatwootThreadId(tenantId, instanceId, convId),
        customAttributes: attributes as never,
      },
    });
    return convId;
  }

  const keyOf = (convId: number) =>
    observeNoteDedupeKey(
      chatwootThreadId(tenantId, instanceId, convId),
      agentId,
    );
  const rowOf = (convId: number) =>
    suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "OBSERVE", dedupeKey: keyOf(convId) },
    });
  const arm = (convId: number, id: number, now?: Date) =>
    armObserve({
      tenantId,
      instanceId,
      conversationId: convId,
      agentId,
      reason: "note",
      cfg: readMonitoringConfig({ monitoring }),
      atMessageId: id,
      noteMessageId: id,
      base: appDb,
      ...(now ? { now } : {}),
    });

  // The requests the turn's HTTP tool sent.
  let posts = 0;
  let claims = 100;
  // What the scheduler's claim does to the row, for one conversation.
  async function claim(convId: number, attempts = 0): Promise<ClaimedJob> {
    claims += 1;
    const row = await rowOf(convId);
    await suDb.schedulerJob.update({
      where: { id: row.id },
      data: { status: "CLAIMED", claimSeq: claims, claimedAt: new Date() },
    });
    return {
      id: row.id,
      tenantId,
      kind: "OBSERVE",
      payload: row.payload as Record<string, unknown>,
      dedupeKey: row.dedupeKey,
      attempts,
      claimSeq: claims,
    };
  }

  // The claimed job through the scheduler's own path: the handler, then its outcome written.
  async function run(
    job: ClaimedJob,
    model: unknown,
    messages: unknown[],
    log: ClientLog,
    // Between the end of the handler and the write of its outcome.
    beforeOutcome?: () => Promise<void>,
  ) {
    registerObserveHandler();
    const previous = getJobHandler("OBSERVE");
    registerJobHandler("OBSERVE", async (claimed, base) => {
      const result = await runObserveJob(claimed, base, {
        makeClient: async () => stubClient(messages, log),
        makeModel: () => model as never,
      });
      await beforeOutcome?.();
      return result;
    });
    try {
      await runClaimed(job, appDb);
    } finally {
      if (previous) registerJobHandler("OBSERVE", previous);
    }
  }

  // Claims and runs the conversation's row until it is terminal, and returns the notes sent.
  async function drain(convId: number, messages: unknown[]) {
    const log = newLog();
    const model = new ScriptedCaptureModel([
      { reply: "Resposta da fila." },
      { reply: "Resposta repetida." },
      { reply: "Resposta repetida." },
    ]);
    for (let i = 0; i < 4; i++) {
      if ((await rowOf(convId)).status !== "PENDING") break;
      await run(await claim(convId), model, messages, log);
    }
    const asked = model.seen.map((turn) =>
      turn.map((m) => String(m.content)).join("\n"),
    );
    return { notes: log.notes, asked };
  }
  const lastQuestion = (prompt: string | undefined) =>
    prompt?.slice(prompt.lastIndexOf("<nota-da-equipe>")) ?? "";

  const A = "primeira-pergunta";
  const B = "segunda-pergunta";

  test("a note that arrives between the end of a turn and its outcome is answered, and the turn is not run again", async () => {
    await configure();
    const conv = await seedConversation();
    const messages = [note(101, A), note(102, B)];
    await arm(conv, 101);
    const log = newLog();
    await run(
      await claim(conv),
      new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
      messages,
      log,
      async () => {
        expect(await arm(conv, 102)).toBe("armed");
      },
    );
    expect(log.notes).toEqual(["Primeira resposta."]);
    const { notes, asked } = await drain(conv, messages);
    expect(notes).toEqual(["Resposta da fila."]);
    expect(lastQuestion(asked[0])).toContain(B);
    expect(lastQuestion(asked[0])).not.toContain(A);
  });

  // Fails the first `times` writes that would take the queue off the row, as a database that went
  // away in that moment does.
  async function failingDrain(
    convId: number,
    times: number,
    fn: () => Promise<void>,
  ) {
    const name = `queue_drain_${process.pid}_${convId}`;
    await suDb.$executeRawUnsafe(`CREATE SEQUENCE ${name}`);
    await suDb.$executeRawUnsafe(`GRANT ALL ON SEQUENCE ${name} TO PUBLIC`);
    await suDb.$executeRawUnsafe(`
      CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.dedupe_key = '${keyOf(convId)}'
           AND jsonb_exists(OLD.payload, 'queuedNoteIds')
           AND NOT jsonb_exists(NEW.payload, 'queuedNoteIds')
           AND nextval('${name}') <= ${times} THEN
          RAISE EXCEPTION 'the queue write failed';
        END IF;
        RETURN NEW;
      END $$`);
    await suDb.$executeRawUnsafe(
      `CREATE TRIGGER ${name}_tg BEFORE UPDATE ON scheduler_jobs FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`,
    );
    try {
      await fn();
    } finally {
      await suDb.$executeRawUnsafe(`DROP TRIGGER ${name}_tg ON scheduler_jobs`);
      await suDb.$executeRawUnsafe(`DROP FUNCTION ${name}_fn()`);
      await suDb.$executeRawUnsafe(`DROP SEQUENCE ${name}`);
    }
  }

  test.each([1, 2])(
    "a queue that could not be taken off the row %i time(s) is answered later, without answering the turn again",
    async (times) => {
      await configure();
      const conv = await seedConversation();
      const messages = [note(111, A), note(112, B)];
      await arm(conv, 111);
      const job = await claim(conv);
      await arm(conv, 112);
      const log = newLog();
      await failingDrain(conv, times, async () => {
        await run(
          job,
          new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
          messages,
          log,
        );
        expect(log.notes).toEqual(["Primeira resposta."]);
        expect((await rowOf(conv)).status).toBe("PENDING");
        const { notes, asked } = await drain(conv, messages);
        expect(notes).toEqual(["Resposta da fila."]);
        expect(lastQuestion(asked[0])).toContain(B);
        expect(lastQuestion(asked[0])).not.toContain(A);
      });
    },
  );

  test("a note that joins a turn waiting only to give its queue back does not bring the answered one", async () => {
    await configure();
    const conv = await seedConversation();
    const messages = [
      note(115, A),
      note(116, B),
      note(117, "terceira-pergunta"),
    ];
    await arm(conv, 115);
    const job = await claim(conv);
    await arm(conv, 116);
    await failingDrain(conv, 2, async () => {
      await run(
        job,
        new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
        messages,
        newLog(),
      );
    });
    expect(await arm(conv, 117)).toBe("armed");
    const { notes, asked } = await drain(conv, messages);
    expect(notes).toEqual(["Resposta da fila."]);
    expect(lastQuestion(asked[0])).toContain(B);
    expect(lastQuestion(asked[0])).toContain("terceira-pergunta");
    expect(lastQuestion(asked[0])).not.toContain(A);
  });

  test("a note queued behind a turn that fails for good is answered", async () => {
    await configure();
    const conv = await seedConversation();
    const messages = [note(121, A), note(122, B)];
    await arm(conv, 121);
    const job = await claim(conv, 4);
    await arm(conv, 122);
    const log = newLog();
    await run(
      job,
      {
        invoke: async () => {
          throw new Error("provider down");
        },
        bindTools() {
          return this;
        },
      },
      messages,
      log,
    );
    expect(log.notes).toEqual([]);
    const { notes, asked } = await drain(conv, messages);
    expect(notes).toEqual(["Resposta da fila."]);
    expect(lastQuestion(asked[0])).toContain(B);
  });

  const deathsOf = async (jobId: bigint) => {
    await settleFlowEvents();
    const rows = await flowLogRows(suDb, {
      // flowlog-scope: tenant-wide. A dead job names no turn, and the tenant is this file's own.
      where: { tenantId, stage: "dead_letter" },
      orderBy: { id: "asc" },
    });
    return rows.filter(
      (r) => (r.detail as { jobId?: string } | null)?.jobId === String(jobId),
    ).length;
  };

  // Nothing between the write that ends the attempt and the next run: a process that stops there
  // leaves the row on its way, not DEAD with the queue in it.
  for (const road of ["reaped", "failed"] as const) {
    test(`a note queued behind a turn ${road} on its last attempt is answered with nothing run after that write`, async () => {
      await configure();
      const conv = await seedConversation();
      const messages = [note(123, A), note(124, B)];
      await arm(conv, 123);
      const job = await claim(conv, 4);
      await arm(conv, 124);
      await suDb.schedulerJob.update({
        where: { id: job.id },
        data: { attempts: 4, claimedAt: new Date(Date.now() - 3_600_000) },
      });
      if (road === "reaped") {
        const reaped = await reapStaleJobs(
          60_000,
          appDb,
          new Date(),
          tenantId,
          "OBSERVE",
        );
        expect(reaped.map((r) => r.status)).toEqual(["PENDING"]);
      } else {
        const out = await failJob(
          tenantId,
          job.id,
          job.claimSeq,
          4,
          "OBSERVE",
          "boom",
          appDb,
        );
        expect(out).toEqual({
          deadLettered: false,
          applied: true,
          exhausted: false,
          handedOn: true,
        });
      }
      expect(await rowOf(conv)).toMatchObject({
        status: "PENDING",
        attempts: 0,
      });
      const { notes, asked } = await drain(conv, messages);
      expect(notes).toEqual(["Resposta da fila."]);
      expect(lastQuestion(asked[0])).toContain(B);
    });
  }

  test("a turn that dies with a note queued is announced once, by either road", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 137);
    const job = await claim(conv, 4);
    await arm(conv, 138);
    registerObserveHandler();
    const previous = getJobHandler("OBSERVE");
    registerJobHandler("OBSERVE", async () => {
      throw new Error("boom");
    });
    try {
      await runClaimed(job, appDb);
    } finally {
      if (previous) registerJobHandler("OBSERVE", previous);
    }
    expect(await deathsOf(job.id)).toBe(1);

    const other = await seedConversation();
    await arm(other, 139);
    const lost = await claim(other, 4);
    await arm(other, 140);
    await suDb.schedulerJob.update({
      where: { id: lost.id },
      data: { attempts: 4, claimedAt: new Date(Date.now() - 3_600_000) },
    });
    await announceReaped(
      await reapStaleJobs(60_000, appDb, new Date(), tenantId, "OBSERVE"),
      appDb,
    );
    expect(await deathsOf(lost.id)).toBe(1);
  });

  // The /reset cancels what was asked before it, on whichever pending state the row is in.
  for (const [state, attempts] of [
    ["handed on by a turn that died", 4],
    ["waiting for its retry", 0],
  ] as const) {
    test(`a note asked after a /reset survives its cancel on a row ${state}`, async () => {
      await configure();
      const conv = await seedConversation();
      await arm(conv, 150);
      const job = await claim(conv, attempts);
      await arm(conv, 155);
      await failJob(
        tenantId,
        job.id,
        job.claimSeq,
        attempts,
        "OBSERVE",
        "boom",
        appDb,
      );
      const reset = (at: number) =>
        cancelPendingJobsByPrefixUpToMessage(
          tenantId,
          "OBSERVE",
          keyOf(conv),
          at,
          appDb,
        );
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: conv },
        data: { resetAtMessageId: 153 },
      });
      expect(await reset(153)).toBe(0);
      const { notes, asked } = await drain(conv, [note(150, A), note(155, B)]);
      expect(notes).toEqual(["Resposta da fila."]);
      expect(lastQuestion(asked[0])).toContain(B);
      expect(asked).toHaveLength(1);
    });
  }

  test("a /reset newer than every note queued cancels the row", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 156);
    const job = await claim(conv, 4);
    await arm(conv, 157);
    await failJob(tenantId, job.id, job.claimSeq, 4, "OBSERVE", "boom", appDb);
    expect(
      await cancelPendingJobsByPrefixUpToMessage(
        tenantId,
        "OBSERVE",
        keyOf(conv),
        157,
        appDb,
      ),
    ).toBe(1);
  });

  test("a turn that dies with nothing queued stays DEAD", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 141);
    const job = await claim(conv, 4);
    const out = await failJob(
      tenantId,
      job.id,
      job.claimSeq,
      4,
      "OBSERVE",
      "boom",
      appDb,
    );
    expect(out).toMatchObject({ deadLettered: true, handedOn: false });
    expect(await rowOf(conv)).toMatchObject({ status: "DEAD", attempts: 5 });
  });

  test("a note arriving on a turn that just died brings the ones queued behind it", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 125);
    const job = await claim(conv);
    await arm(conv, 126);
    await suDb.schedulerJob.update({
      where: { id: job.id },
      data: { status: "DEAD" },
    });
    expect(await arm(conv, 127)).toBe("armed");
    const row = await rowOf(conv);
    expect(row.status).toBe("PENDING");
    expect(row.payload).toMatchObject({ noteIds: [126, 127] });
  });

  test("a refusal on a turn that ended forgets the notes still waiting, not the answered one", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 128);
    const job = await claim(conv);
    await arm(conv, 129);
    await failingDrain(conv, 2, async () => {
      await run(
        job,
        new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
        [note(128, A), note(129, B)],
        newLog(),
      );
    });
    await retireRefusedObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      askedAt: Date.now(),
      base: appDb,
    });
    expect((await rowOf(conv)).payload).toMatchObject({ notesSeen: [128] });
  });

  test("a queued note from before a /reset is neither answered nor read with a later one", async () => {
    await configure();
    const conv = await seedConversation();
    const messages = [
      note(133, A),
      note(134, B),
      note(136, "terceira-pergunta"),
    ];
    await arm(conv, 133);
    const job = await claim(conv);
    await arm(conv, 134);
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: conv },
      data: { resetAtMessageId: 135 },
    });
    await run(
      job,
      new ScriptedCaptureModel([{ reply: "Fora do episódio." }]),
      messages,
      newLog(),
    );
    await arm(conv, 136);
    const { notes, asked } = await drain(conv, messages);
    expect(notes).toEqual(["Resposta da fila."]);
    expect(asked.join("\n")).not.toContain(B);
  });

  test("a note arriving as the turn fails back to its retry joins it instead of being dropped", async () => {
    await configure();
    const conv = await seedConversation();
    await arm(conv, 131);
    const job = await claim(conv);
    const holder = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl as string }),
    });
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let pid = 0;
    const failing = holder.$transaction(async (tx) => {
      await tx.schedulerJob.update({
        where: { id: job.id },
        data: { status: "PENDING", attempts: 1 },
      });
      const [me] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      pid = me?.pid ?? 0;
      await released;
    });
    try {
      await until("the failing write to hold the row", () => pid !== 0);
      const arming = arm(conv, 132);
      await until("the arm to wait on the row", async () => {
        const [r] = await suDb.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
        return (r?.n ?? 0) > 0;
      });
      release();
      await failing;
      expect(await arming).toBe("armed");
    } finally {
      release();
      await failing.catch(() => {});
      await holder.$disconnect();
    }
    const row = await rowOf(conv);
    expect(row.status).toBe("PENDING");
    expect(row.payload).toMatchObject({ noteIds: [131, 132] });
  });

  test("notes queued during a turn wait for the debounce window, counted from when they arrived", async () => {
    await configure({ debounce: { windowSeconds: 20, maxWindowSeconds: 30 } });
    const conv = await seedConversation();
    const messages = [note(141, A), note(142, B), note(143, "terceira")];
    await arm(conv, 141);
    const job = await claim(conv);
    const first = Date.now();
    await arm(conv, 142, new Date(first));
    await run(
      job,
      new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
      messages,
      newLog(),
    );
    const waiting = await rowOf(conv);
    expect(waiting.status).toBe("PENDING");
    expect(waiting.runAt.getTime()).toBe(first + 20_000);
    // The ceiling counts from the first queued note, across the end of the turn.
    await arm(conv, 143, new Date(first + 15_000));
    const joined = await rowOf(conv);
    expect(joined.runAt.getTime()).toBe(first + 30_000);
    expect(joined.payload).toMatchObject({ noteIds: [142, 143] });
  });

  test("a second note queued during the same turn pushes the wait up to the ceiling", async () => {
    await configure({ debounce: { windowSeconds: 20, maxWindowSeconds: 30 } });
    const conv = await seedConversation();
    await arm(conv, 151);
    const job = await claim(conv);
    const first = Date.now();
    await arm(conv, 152, new Date(first));
    await arm(conv, 153, new Date(first + 15_000));
    await run(
      job,
      new ScriptedCaptureModel([{ reply: "Primeira resposta." }]),
      [note(151, A), note(152, B), note(153, "terceira")],
      newLog(),
    );
    const waiting = await rowOf(conv);
    expect(waiting.runAt.getTime()).toBe(first + 30_000);
    expect(waiting.payload).toMatchObject({ noteIds: [152, 153] });
  });

  // `appDb`, whose `k`-th scoped transaction after `start()` fails.
  function failingBase(k: number) {
    let started = false;
    let n = 0;
    const base = new Proxy(appDb, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "$extends")
          return typeof value === "function" ? value.bind(target) : value;
        return (extension: never) => {
          const extended = target.$extends(extension) as unknown as Record<
            PropertyKey,
            unknown
          >;
          return new Proxy(extended, {
            get(inner, key) {
              const v = inner[key];
              if (typeof v !== "function") return v;
              if (key !== "$transaction") return v.bind(inner);
              return (...args: unknown[]) => {
                if (started && ++n === k)
                  return Promise.reject(new Error("the database went away"));
                return v.apply(inner, args);
              };
            },
          });
        };
      },
    }) as PrismaClient;
    return {
      base,
      start: () => {
        started = true;
      },
      reached: () => n >= k,
    };
  }

  // The answer is prose, and the database goes away at each step of filing it.
  test.each([
    ["is not run again once another tool wrote", true, "done"],
    ["is run again when nothing was written", false, "fail"],
  ] as const)(
    "a turn whose answer could not be filed %s",
    async (_, wrote, expected) => {
      await configure(
        {},
        {
          toolPreconditions: {
            private_note: [
              { kind: "attribute", scope: "conversation", key: "liberado" },
            ],
          },
        },
      );
      const td = await suDb.toolDefinition.create({
        data: {
          tenantId,
          name: "registrar_pedido",
          label: "Registrar pedido",
          method: "POST",
          urlTemplate: "https://8.8.8.8/v1/pedido",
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
      const outcomes: string[] = [];
      try {
        for (let k = 1; k <= 8; k++) {
          const conv = await seedConversation({ liberado: "sim" });
          await arm(conv, 160 + k);
          const job = await claim(conv);
          posts = 0;
          const failing = failingBase(k);
          const log = newLog();
          const script = new ScriptedCaptureModel([
            { call: wrote ? "registrar_pedido" : "calculator", args: {} },
            { call: "private_note", args: {} },
            { reply: "Registrado." },
          ]);
          const model = {
            bindTools(tools: unknown) {
              const bound = script.bindTools(tools);
              return {
                invoke: async (messages: BaseMessage[]) => {
                  const out = await bound.invoke(messages);
                  if (script.seen.length === 3) failing.start();
                  return out;
                },
              };
            },
            invoke: (messages: BaseMessage[]) => script.invoke(messages),
          };
          const result = await runObserveJob(job, failing.base, {
            makeClient: async () => stubClient([note(160 + k, A)], log),
            makeModel: () => model as never,
          });
          expect(script.seen.length).toBe(3);
          expect(posts).toBe(wrote ? 1 : 0);
          outcomes.push(
            `${k}:${failing.reached() ? "failed" : "clean"}:${log.notes.length}:${result.outcome}`,
          );
        }
      } finally {
        await suDb.agentToolSelection.delete({ where: { id: grant.id } });
        await suDb.toolDefinition.delete({ where: { id: td.id } });
      }
      // At least one failure kept the answer from leaving, or this proves nothing.
      const unfiled = outcomes.filter((o) => o.includes("failed:0"));
      expect(unfiled.length).toBeGreaterThan(0);
      // A precondition that could not be read is a refusal like any other: that step ends the turn.
      expect(unfiled.some((o) => o.endsWith(`:${expected}`))).toBe(true);
      if (wrote) expect(unfiled.filter((o) => o.endsWith(":fail"))).toEqual([]);
    },
  );
});
