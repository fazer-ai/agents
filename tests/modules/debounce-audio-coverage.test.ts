import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { clearMediaAnnotations } from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { flushDebounceJob } from "@/modules/debounce/handler";
import { debounceDedupeKey } from "@/modules/debounce/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The flush records, per message, whether its turn had the customer's words, and the late
// transcription reads that record to decide whether to fold the words in afterwards. A voice note is
// covered by its transcript after the cleaner the renderer applies: a caption with no transcript yet
// stays open for the speech still to come, and a transcript the cleaner drops is no words.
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

let tenantId = 0n;
let instanceId = 0n;
let inboxDbId = 0n;

const REPLY = "Entendi o seu áudio.";
const SPOKEN = "quero remarcar a consulta de amanhã";
const CAPTION = "ouve isso";
const AMARA = "Legendas pela comunidade Amara.org";

// What the model was handed, so a test can say whether it heard the words or the marker.
class CaptureModel {
  seen: string[] = [];
  async invoke(messages: Array<{ content: unknown }>) {
    this.seen.push(messages.map((m) => String(m.content)).join("\n"));
    return new AIMessage(REPLY);
  }
  bindTools(_tools: unknown) {
    return {
      invoke: (messages: Array<{ content: unknown }>) => this.invoke(messages),
    };
  }
}

// A voice note with a caption and no transcript yet (2), one whose only transcript is the credit line
// the cleaner drops (3), a plain text message (4) and a transcribed voice note (5).
const PAGE = {
  payload: [
    {
      id: 2,
      content: CAPTION,
      message_type: 0,
      private: false,
      attachments: [{ id: 102, file_type: "audio" }],
    },
    {
      id: 3,
      content: "",
      message_type: 0,
      private: false,
      attachments: [
        { id: 103, file_type: "audio", meta: { transcribed_text: AMARA } },
      ],
    },
    {
      id: 4,
      content: "e o horário?",
      message_type: 0,
      private: false,
      attachments: [],
    },
    {
      id: 5,
      content: "",
      message_type: 0,
      private: false,
      attachments: [
        { id: 105, file_type: "audio", meta: { transcribed_text: SPOKEN } },
      ],
    },
  ],
};

async function seedConversation(convId: number): Promise<void> {
  await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: "pending",
      inboxId: inboxDbId,
      threadId: `${tenantId}:${instanceId}:${convId}`,
      lastEventAt: new Date(),
    },
  });
}

async function seedDelivery(convId: number, messageId: number) {
  return (
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `audio-cov-${process.pid}-${convId}-${messageId}`,
        event: "message_created",
        // The creation armed the flush and closed its own row before the flush ran.
        status: "PROCESSED",
        processedAt: new Date(),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    })
  ).id;
}

async function flush(convId: number) {
  const thread = `${tenantId}:${instanceId}:${convId}`;
  const row = await suDb.schedulerJob.create({
    data: {
      tenantId,
      kind: "DEBOUNCE",
      dedupeKey: debounceDedupeKey(thread),
      status: "CLAIMED",
      runAt: new Date(),
      payload: { threadId: thread, agentBotId: 9, burstStartedAt: 1 },
    },
    select: { id: true, claimSeq: true, payload: true },
  });
  const client = {
    getMessages: async () => PAGE,
    sendMessage: async () => ({}),
    toggleTyping: async () => ({}),
  } as unknown as ChatwootClient;
  const model = new CaptureModel();
  const out = await flushDebounceJob({
    job: {
      id: row.id,
      tenantId,
      kind: "DEBOUNCE",
      payload: row.payload as Record<string, unknown>,
      attempts: 0,
      claimSeq: row.claimSeq,
    },
    base: appDb,
    deps: {
      makeModel: () => model as unknown as BaseChatModel,
      makeClient: async () => client,
      checkpointer: new MemorySaver(),
    },
  });
  return { out, seen: model.seen };
}

describe.skipIf(!dbUp)("debounce flush: the coverage of a voice note", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "AUDIOCOV", slug: `audiocov-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 9,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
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
        settings: {},
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `audiocov-route-${process.pid}`,
        name: "Atendente",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 7,
        name: "Suporte",
        agentId: agent.id,
      },
    });
    inboxDbId = inbox.id;
  });

  afterAll(async () => {
    clearMediaAnnotations();
    if (!dbUp) return;
    for (const table of [
      "execution_logs",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "conversations",
    ]) {
      await suDb
        .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tenantId}`)
        .catch(() => {});
    }
    await suDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("each voice note is covered exactly when its cleaned transcript has words", async () => {
    clearMediaAnnotations();
    await seedConversation(911);
    const captionOnly = await seedDelivery(911, 2);
    const creditOnly = await seedDelivery(911, 3);
    const text = await seedDelivery(911, 4);
    const transcribed = await seedDelivery(911, 5);
    const { out, seen } = await flush(911);
    expect(out).toEqual({ outcome: "done" });
    expect(seen[0]).toContain(
      `<mensagem-de-audio>${SPOKEN}</mensagem-de-audio>`,
    );
    expect(seen[0]).not.toContain("Amara");
    const covered = async (id: bigint) =>
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id },
          select: { turnCovered: true },
        })
      ).turnCovered;
    // The caption and the credit line are not the speech: both notes are recorded as NOT covered, for
    // a late transcription to fill.
    expect({
      captionOnly: await covered(captionOnly),
      creditOnly: await covered(creditOnly),
      text: await covered(text),
      transcribed: await covered(transcribed),
    }).toEqual({
      captionOnly: false,
      creditOnly: false,
      text: true,
      transcribed: true,
    });
  });
});
