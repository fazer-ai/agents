import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { isNudgeTurn } from "@/graph/markers";
import {
  setLangfuseDeliveryRetryForTest,
  shutdownLangfuseClients,
} from "@/graph/observability";
import { SENSITIVE_KWARG } from "@/graph/tools/sensitive";
import { appointmentReminderHandler } from "@/modules/appointments/reminders";
import { appointmentSideEffects } from "@/modules/appointments/side-effect";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { otlpBodyText } from "../utils/otlp-capture";

// A booking a sensitive HTTP tool declared arms its reminders like any other, and the reminder turn
// later hands the model the event id, the summary and the start. That turn's trace must go to
// Langfuse without them, from its first span, and the directive it leaves in the thread must keep
// the mark so the turns that replay it do the same. Driven from the tool's side effect to the OTLP
// endpoint, with `sendContent` on.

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

const SUMMARY_PRIVATE = "CONSULTA-PSIQUIATRIA-9f3a";
const EVENT_PRIVATE = "evt-prontuario-41c7";
const CONV_ID = 5151;

let posted: string[] = [];
const realFetch = globalThis.fetch;
let tenantId = 0n;
let instanceId = 0n;
let threadId = "";

const stubClient = async () =>
  ({
    getConversation: async (c: number) => ({
      id: c,
      status: "pending",
      meta: {},
    }),
    sendMessage: async () => ({ id: 1 }),
    sendPrivateNote: async () => ({}),
    getConversationLabels: async () => [],
    setConversationLabels: async () => ({}),
    toggleStatus: async () => ({}),
  }) as unknown as ChatwootClient;

describe.skipIf(!dbUp)("the reminder of a sensitive tool's booking", () => {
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
      data: { name: "ARS", slug: `ars-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 14,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    threadId = `${tenantId}:${instanceId}:${CONV_ID}`;
    const lf = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "lf",
        kind: "langfuse",
        baseUrl: "http://lf-reminder.test",
        secret: encryptJson({ publicKey: "pk-4", secretKey: "sk-4" }),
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
    const llmKey = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é prestativa.",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${llmKey.id}`,
        },
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: 14,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `ars-route-${process.pid}`,
        name: "Atendente",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 141,
        name: "Suporte",
        agentId: agent.id,
      },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inbox.id,
        chatwootConversationId: CONV_ID,
        status: "pending",
        threadId,
        lastEventAt: new Date(),
        lastInboundAt: new Date(),
      },
    });
  });

  afterEach(async () => {
    await shutdownLangfuseClients();
    posted = [];
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
    await suDb.appointment.deleteMany({ where: { tenantId } });
    await suDb.agentTurnDelivery.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    setLangfuseDeliveryRetryForTest(undefined);
    if (tenantId) {
      await suDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  // The booking as an HTTP tool's response declares it, through the same side effect the tool calls,
  // then the reminder it armed, run by its handler.
  async function bookAndRemind(sensitive: boolean) {
    const fx = appointmentSideEffects({ tenantId, threadId, base: appDb });
    await fx.booked({
      eventId: EVENT_PRIVATE,
      provider: "agenda_clinica",
      tool: "agenda_clinica",
      ...(sensitive ? { sensitive: true } : {}),
      calendarId: null,
      startISO: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      credentialRef: null,
      reminders: { offsetsHours: [1], askConfirmationOnLast: true },
      summary: SUMMARY_PRIVATE,
      calendarLabel: null,
    });
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "APPOINTMENT_REMINDER" },
    });
    const claimed = await suDb.schedulerJob.update({
      where: { id: row.id },
      data: { status: "CLAIMED" },
    });
    const job: ClaimedJob = {
      id: claimed.id,
      tenantId,
      kind: "APPOINTMENT_REMINDER",
      payload: claimed.payload as Record<string, unknown>,
      attempts: 0,
      claimSeq: claimed.claimSeq,
    };
    const saver = new MemorySaver();
    await appointmentReminderHandler(job, appDb, {
      makeModel: () => new FakeListChatModel({ responses: ["Lembrete!"] }),
      makeClient: stubClient,
      checkpointer: saver,
      persistUsage: async () => {},
    });
    await shutdownLangfuseClients();
    const directives: BaseMessage[] = [];
    for await (const t of saver.list({})) {
      for (const m of (t.checkpoint.channel_values.messages ??
        []) as BaseMessage[])
        if (isNudgeTurn(m)) directives.push(m);
    }
    return { exported: posted.join("\n"), directives };
  }

  test("is traced without the booking it reminds of, and leaves a marked directive", async () => {
    const { exported, directives } = await bookAndRemind(true);
    // The turn was traced (so the capture works) and holds neither the summary nor the event id.
    expect(posted.length).toBeGreaterThan(0);
    expect(exported).not.toContain(SUMMARY_PRIVATE);
    expect(exported).not.toContain(EVENT_PRIVATE);
    expect(directives.length).toBeGreaterThan(0);
    for (const d of directives) {
      expect(String(d.content)).toContain(SUMMARY_PRIVATE);
      expect(d.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
    }
  });

  test("of a plain tool is traced with its content and leaves an unmarked directive", async () => {
    const { exported, directives } = await bookAndRemind(false);
    expect(exported).toContain(SUMMARY_PRIVATE);
    expect(directives.length).toBeGreaterThan(0);
    for (const d of directives)
      expect(d.additional_kwargs?.[SENSITIVE_KWARG]).toBeUndefined();
  });
});
