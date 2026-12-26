import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import {
  mediaFallbackDedupeKey,
  replacedMessageId,
} from "@/modules/chatwoot/channel-failure";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CHATWOOT_SEND_ID_KEY } from "@/modules/chatwoot/constants";
import {
  CHANNEL_FAILURE_CAP,
  channelFailuresFromRows,
} from "@/modules/conversations/channel-failures";
import {
  getConversationDetail,
  getConversationMessages,
} from "@/modules/conversations/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog } from "../utils/flowlog";

// A reply the channel refuses after Chatwoot took it is `failed` on Chatwoot with the channel's
// reason in `external_error`, and the agents writes a `channel_error` line saying what it did. The
// console's thread carries the first two from the live page, the detail carries the line, and a
// resend names the message it replaces through its send id.

describe("the refused message a resend replaces", () => {
  test("is read off both shapes of our resend's send id", () => {
    expect(replacedMessageId("channel-resend:42")).toBe(42);
    expect(replacedMessageId("media-fallback:7")).toBe(7);
    expect(replacedMessageId("reply:k1:channel-resend:42")).toBe(42);
    expect(replacedMessageId("reply:k1:media-fallback:7")).toBe(7);
  });

  test("is null for every other send", () => {
    expect(replacedMessageId(null)).toBeNull();
    expect(replacedMessageId("")).toBeNull();
    expect(replacedMessageId("reply:k1")).toBeNull();
    expect(replacedMessageId("channel-resend:")).toBeNull();
    expect(replacedMessageId("xchannel-resend:5")).toBeNull();
    expect(replacedMessageId("channel-resend:5:extra")).toBeNull();
  });
});

describe("the channel_error lines a conversation shows", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 1, 12, 0, s));
  const line = (detail: Record<string, unknown>, s: number) => ({
    detail,
    createdAt: at(s),
  });

  test("keep the newest line of each message, and skip what this build does not write", () => {
    const failures = channelFailuresFromRows([
      line(
        {
          messageId: 901,
          code: "131000",
          class: "unknown",
          action: "not_resent",
        },
        3,
      ),
      line(
        { messageId: 900, code: "131000", class: "unknown", action: "resend" },
        2,
      ),
      line(
        { messageId: 901, code: "131000", class: "unknown", action: "resend" },
        1,
      ),
      line(
        {
          messageId: 902,
          code: null,
          class: "unknown",
          action: "retry_forever",
        },
        1,
      ),
      line({ messageId: 903, code: "1", class: "weather", action: "none" }, 1),
      line({ messageId: "904", class: "unknown", action: "resend" }, 1),
      line({ messageId: 0, class: "unknown", action: "resend" }, 1),
      line({}, 1),
    ]);
    expect(failures).toEqual([
      {
        messageId: 901,
        code: "131000",
        class: "unknown",
        action: "not_resent",
        resend: null,
        at: at(3).toISOString(),
      },
      {
        messageId: 900,
        code: "131000",
        class: "unknown",
        action: "resend",
        resend: null,
        at: at(2).toISOString(),
      },
    ]);
  });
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

let tenantId = 0n;
let convId = 0n;
let otherConvId = 0n;
let instanceId = 0n;
const ctx = (): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

async function channelErrorLine(
  conversationId: bigint,
  detail: Prisma.InputJsonObject,
) {
  await suDb.executionLog.create({
    data: {
      tenantId,
      conversationId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      stage: "channel_error",
      level: "warn",
      status: "error",
      detail,
    },
  });
}

describe.skipIf(!dbUp)("a refused reply on the conversation page", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "CHANNEL1757", slug: `channel1757-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 1,
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: inst.id,
        chatwootInboxId: 10,
        name: "WhatsApp",
      },
    });
    const contact = await suDb.contact.create({
      data: {
        chatwootInstanceId: inst.id,
        tenantId,
        chatwootContactId: 5,
        name: "Alice",
      },
    });
    const make = (chatwootConversationId: number) =>
      suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: inst.id,
          chatwootConversationId,
          inboxId: inbox.id,
          contactId: contact.id,
          status: "pending",
          assigneeType: "AgentBot",
          threadId: `${tenantId}:${inst.id}:${chatwootConversationId}`,
          lastEventAt: new Date("2026-11-01T10:00:00Z"),
        },
      });
    convId = (await make(100)).id;
    otherConvId = (await make(101)).id;
  });

  afterAll(async () => {
    if (tenantId) {
      await clearFlowLog(suDb, { tenantId });
      await suDb.$executeRaw`DELETE FROM scheduler_jobs WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM conversations WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM contacts WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM inboxes WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM chatwoot_instances WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM chatwoot_deployments WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${tenantId}`;
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("the thread carries the status, the channel's reason and the message a resend replaces", async () => {
    const makeClient = async () =>
      ({
        getMessages: async () => ({
          payload: [
            {
              id: 900,
              content: "Seu horário está confirmado.",
              message_type: 1,
              private: false,
              created_at: 100,
              status: "failed",
              content_attributes: {
                external_error: "(#131000) Something went wrong",
              },
            },
            {
              id: 905,
              content: "Seu horário está confirmado.",
              message_type: 1,
              private: false,
              created_at: 140,
              status: "delivered",
              content_attributes: {
                [CHATWOOT_SEND_ID_KEY]: "reply:k1:channel-resend:900",
              },
            },
            {
              id: 906,
              content: "Obrigada!",
              message_type: 0,
              private: false,
              created_at: 150,
              content_attributes: { external_error: "   " },
            },
          ],
        }),
      }) as unknown as ChatwootClient;
    const { messages } = await getConversationMessages(
      ctx(),
      convId,
      { makeClient },
      appDb,
    );
    expect(
      messages.map((m) => [m.id, m.status, m.externalError, m.resendOf]),
    ).toEqual([
      [900, "failed", "(#131000) Something went wrong", null],
      [905, "delivered", null, 900],
      [906, null, null, null],
    ]);
  });

  test("the thread says which message a system sent through a person's account", async () => {
    const sent = (id: number, content_attributes: Record<string, unknown>) => ({
      id,
      content: "x",
      message_type: 1,
      private: false,
      created_at: id,
      sender: { type: "user", id: 3, name: "Ana" },
      content_attributes,
    });
    const makeClient = async () =>
      ({
        getMessages: async () => ({
          payload: [
            sent(920, { fazer_ai_platform_sent: true }),
            sent(921, {}),
            // Only the boolean is the mark, as every other reader of it asks.
            sent(922, { fazer_ai_platform_sent: "true" }),
          ],
        }),
      }) as unknown as ChatwootClient;
    const { messages } = await getConversationMessages(
      ctx(),
      convId,
      { makeClient },
      appDb,
    );
    expect(messages.map((m) => [m.id, m.senderName, m.platformSent])).toEqual([
      [920, "Ana", true],
      [921, "Ana", false],
      [922, "Ana", false],
    ]);
  });

  test("the thread carries the ad a contact came from, and nothing on a message from no ad", async () => {
    const makeClient = async () =>
      ({
        getMessages: async () => ({
          payload: [
            {
              id: 910,
              content: "Olá! Posso ter mais informações sobre isso?",
              message_type: 0,
              private: false,
              created_at: 100,
              content_attributes: {
                referral: {
                  source_type: "ad",
                  source_id: "120210000000000",
                  source_url: "https://fb.me/abc123",
                  title: "Aulas de violão para iniciantes",
                  body: "Primeira aula grátis, vagas limitadas.",
                  thumbnail_url: "https://scontent.xx.fbcdn.net/v/thumb.jpg",
                  ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
                },
              },
            },
            {
              id: 911,
              content: "Bom dia",
              message_type: 0,
              private: false,
              created_at: 110,
            },
          ],
        }),
      }) as unknown as ChatwootClient;
    const { messages } = await getConversationMessages(
      ctx(),
      convId,
      { makeClient },
      appDb,
    );
    expect(messages.map((m) => [m.id, m.adReferral])).toEqual([
      [
        910,
        {
          sourceType: "ad",
          sourceId: "120210000000000",
          sourceUrl: "https://fb.me/abc123",
          title: "Aulas de violão para iniciantes",
          body: "Primeira aula grátis, vagas limitadas.",
          thumbnailUrl: "https://scontent.xx.fbcdn.net/v/thumb.jpg",
        },
      ],
      [911, null],
    ]);
  });

  test("the detail carries what the agents did about each refused reply of this conversation", async () => {
    await clearFlowLog(suDb, { tenantId });
    await channelErrorLine(convId, {
      messageId: 900,
      code: "131000",
      codeRead: true,
      class: "unknown",
      action: "resend",
    });
    await channelErrorLine(convId, {
      messageId: 905,
      code: "131026",
      codeRead: true,
      class: "delivery",
      action: "none",
    });
    await channelErrorLine(otherConvId, {
      messageId: 777,
      code: "131000",
      codeRead: true,
      class: "unknown",
      action: "resend",
    });
    const detail = await getConversationDetail(ctx(), convId, appDb);
    expect(
      detail.channelFailures.map((f) => [f.messageId, f.class, f.action]),
    ).toEqual([
      [905, "delivery", "none"],
      [900, "unknown", "resend"],
    ]);
    // The lines stay off the activity trail: they annotate a bubble, they are not a marker.
    expect(detail.trail).toEqual([]);
  });

  test("a resend reads as pending while its job is queued or claimed, as ended after, and as nothing when the job is gone", async () => {
    await clearFlowLog(suDb, { tenantId });
    await suDb.$executeRaw`DELETE FROM scheduler_jobs WHERE tenant_id = ${tenantId}`;
    for (const messageId of [910, 911, 912, 913, 914]) {
      await channelErrorLine(convId, {
        messageId,
        code: "131000",
        codeRead: true,
        class: "unknown",
        action: messageId === 913 ? "text_fallback" : "resend",
      });
    }
    const job = (
      messageId: number,
      status: "PENDING" | "CLAIMED" | "DONE" | "FAILED",
    ) =>
      suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "MEDIA_TEXT_FALLBACK",
          dedupeKey: mediaFallbackDedupeKey(instanceId, messageId),
          runAt: new Date(),
          status,
          payload: {},
        },
      });
    await job(910, "PENDING");
    await job(911, "DONE");
    await job(913, "FAILED");
    await job(912, "CLAIMED");
    const detail = await getConversationDetail(ctx(), convId, appDb);
    expect(
      detail.channelFailures.map((f) => [f.messageId, f.action, f.resend]),
    ).toEqual([
      [914, "resend", null],
      [913, "text_fallback", "ended"],
      [912, "resend", "pending"],
      [911, "resend", "ended"],
      [910, "resend", "pending"],
    ]);
  });

  test("the cap counts refused messages, not the lines a redelivered webhook repeats", async () => {
    await clearFlowLog(suDb, { tenantId });
    await channelErrorLine(convId, {
      messageId: 920,
      code: "131026",
      codeRead: true,
      class: "delivery",
      action: "none",
    });
    for (let i = 0; i <= CHANNEL_FAILURE_CAP; i++) {
      await channelErrorLine(convId, {
        messageId: 921,
        code: "131000",
        codeRead: true,
        class: "unknown",
        action: "resend",
      });
    }
    const detail = await getConversationDetail(ctx(), convId, appDb);
    expect(detail.channelFailures.map((f) => f.messageId)).toEqual([921, 920]);
  });

  test("a line this build cannot read neither hides an older readable one nor takes a slot", async () => {
    await clearFlowLog(suDb, { tenantId });
    await channelErrorLine(convId, {
      messageId: 940,
      code: "131000",
      codeRead: true,
      class: "unknown",
      action: "not_resent",
    });
    await channelErrorLine(convId, {
      messageId: 941,
      code: "131026",
      codeRead: true,
      class: "delivery",
      action: "none",
    });
    await channelErrorLine(convId, {
      messageId: 940,
      code: "131000",
      codeRead: true,
      class: "unknown",
      action: "retry_forever",
    });
    // Ids no reader accepts: not an integer, and past the safe range. Newer, they would take slots.
    for (const messageId of [
      0,
      9007199254740992,
      1e20,
      2000.5,
      ...Array.from(
        { length: CHANNEL_FAILURE_CAP },
        (_, i) => 9007199254740992 + i * 2,
      ),
    ]) {
      await channelErrorLine(convId, {
        messageId,
        code: "131000",
        codeRead: true,
        class: "unknown",
        action: "resend",
      });
    }
    // The same id as text groups with 940 under `->>`, so it would hide 940 if it were picked.
    await channelErrorLine(convId, {
      messageId: "940",
      code: "131000",
      codeRead: true,
      class: "unknown",
      action: "resend",
    });
    for (let i = 0; i < CHANNEL_FAILURE_CAP - 1; i++) {
      await channelErrorLine(convId, {
        messageId: 1000 + i,
        code: "1",
        codeRead: true,
        class: "weather",
        action: "none",
      });
    }
    const detail = await getConversationDetail(ctx(), convId, appDb);
    expect(detail.channelFailures.map((f) => [f.messageId, f.action])).toEqual([
      [941, "none"],
      [940, "not_resent"],
    ]);
  });

  test("a sixteen-digit id inside the safe range is read like any other", async () => {
    await clearFlowLog(suDb, { tenantId });
    await channelErrorLine(convId, {
      messageId: 1000000000000000,
      code: "131026",
      codeRead: true,
      class: "delivery",
      action: "none",
    });
    const detail = await getConversationDetail(ctx(), convId, appDb);
    expect(detail.channelFailures.map((f) => f.messageId)).toEqual([
      1000000000000000,
    ]);
  });
});
