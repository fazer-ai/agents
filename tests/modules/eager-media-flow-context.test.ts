import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRow } from "../utils/flowlog";

// The eager-media stages (`stt`, `vision`) must carry the conversation, agent and inbox:
// `flowlog/read.ts` filters on conversationId (it has no threadId filter), so the console's route
// into a turn's trail (/logs?conversationId=<id>) shows the failed voice note only when the row has it.
// Driven through the real receiver (processChatwootDelivery), so it is the call site that has to hand
// `runEagerMedia` the ids. Offline by construction: STT is enabled with NO credentialRef, so the
// service takes its `no_credential` skip (which emits the line) before any client or provider, and a
// `message_updated` with late audio runs eager media WITHOUT arming a turn.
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

const CHATWOOT_INBOX_ID = 4411;
const CONV_ID = 9711;
// The second call site's fixture: a test-mode agent on its own inbox, so the two paths never share
// a conversation and a row written by the wrong one cannot be mistaken for the right one.
const TEST_INBOX_ID = 4412;
const TEST_CONV_ID = 9712;
// The sparse-payload fixture: a conversation on the production inbox whose late-media event names
// no inbox at all, so the runtime, and the inbox the STT config resolves against, can only come from
// the stored row.
const SPARSE_CONV_ID = 9713;
const AGENT_BOT_ID = 77;

let tenantId: bigint;
let instanceId: bigint;
let agentId: bigint;
let inboxDbId: bigint;
let conversationDbId: bigint;
let testAgentId: bigint;
let testInboxDbId: bigint;
let testConversationDbId: bigint;
let sparseConversationDbId: bigint;

describe.skipIf(!dbUp)("the eager-media flow context", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Eager", slug: `eager-media-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 4,
      baseUrl: "https://chat.eager.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "x",
        enabled: true,
        mode: "production",
        // No credentialRef: the STT service skips on it, and the skip is what emits the line.
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    agentId = agent.id;
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: CHATWOOT_INBOX_ID,
        name: "WhatsApp",
        agentId,
      },
      select: { id: true },
    });
    inboxDbId = inbox.id;
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inboxDbId,
        chatwootConversationId: CONV_ID,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    conversationDbId = conv.id;
    const sparse = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inboxDbId,
        chatwootConversationId: SPARSE_CONV_ID,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${SPARSE_CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    sparseConversationDbId = sparse.id;

    // `runEagerMedia` has a SECOND call site, on the answer path: a test-mode agent whose episode is
    // already activated passes the gate and only then gets its media analysed. It hands over the same
    // three ids from a different expression (`rt?.agentId ?? null`), so it needs its own fixture: with
    // the first one's ids it would pass on the wrong row. Debounce is on so the delivery arms a job
    // instead of running a turn.
    const testAgent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente (teste)",
        systemPrompt: "x",
        enabled: true,
        mode: "test",
        settings: {
          stt: { enabled: true, provider: "openai" },
          debounce: { enabled: true },
        },
      },
      select: { id: true },
    });
    testAgentId = testAgent.id;
    const testInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: TEST_INBOX_ID,
        name: "WhatsApp (teste)",
        agentId: testAgentId,
      },
      select: { id: true },
    });
    testInboxDbId = testInbox.id;
    // Each bound agent has its bot on the account, the route that makes it the inbox's reader.
    for (const [botAgentId, botId] of [
      [agentId, AGENT_BOT_ID],
      [testAgentId, 7_078],
    ] as const) {
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: botAgentId,
          chatwootAgentBotId: botId,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `eager-bound-${botId}-${process.pid}`,
          name: `bound-${botId}`,
        },
      });
    }
    const testConv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: testInboxDbId,
        chatwootConversationId: TEST_CONV_ID,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${TEST_CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
        // Already activated with /teste: what puts the delivery on the answer path.
        testActivatedAt: new Date(Date.now() - 30_000),
      },
      select: { id: true },
    });
    testConversationDbId = testConv.id;
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "execution_logs",
        "scheduler_jobs",
        "chatwoot_webhook_deliveries",
        "conversations",
        "inboxes",
        "agents",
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

  test("names the conversation, agent and inbox the stt line belongs to", async () => {
    const n = normalizeChatwootEvent({
      event: "message_updated",
      id: 5001,
      content: "",
      message_type: "incoming",
      private: false,
      attachments: [
        {
          id: 88,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/88.ogg",
        },
      ],
      conversation: {
        id: CONV_ID,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 60_000 + CONV_ID },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 21, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-${process.pid}`,
        event: "message_updated",
        status: "PENDING",
      },
      select: { id: true },
    });

    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        // A client that refuses the one call this path must never reach: with no credential the
        // service skips before it would download the audio.
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error(
                "the audio must not be downloaded: no credential",
              );
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("a late-media update must not run a turn");
        },
      },
    });

    // The emit is fire-and-forget, so the row lands after the call returns (same reason the other
    // flow-log suites poll).
    const threadId = `${tenantId}:${instanceId}:${CONV_ID}`;
    let row:
      | {
          conversationId: bigint | null;
          agentId: bigint | null;
          inboxId: bigint | null;
        }
      | undefined;
    for (let i = 0; i < 200 && !row; i++) {
      row =
        (await flowLogRow(suDb, {
          orderBy: { id: "asc" },
          where: { tenantId, threadId, stage: "stt" },
          select: { conversationId: true, agentId: true, inboxId: true },
        })) ?? undefined;
      if (!row) await new Promise((r) => setTimeout(r, 20));
    }
    if (!row) throw new Error("no stt line was written");
    expect(row.conversationId).toBe(conversationDbId);
    expect(row.agentId).toBe(agentId);
    expect(row.inboxId).toBe(inboxDbId);
  });

  test("a late voice note whose payload names no inbox is still analysed, against the stored inbox", async () => {
    const n = normalizeChatwootEvent({
      event: "message_updated",
      id: 5003,
      content: "",
      message_type: "incoming",
      private: false,
      attachments: [
        {
          id: 90,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/90.ogg",
        },
      ],
      conversation: {
        id: SPARSE_CONV_ID,
        status: "pending",
        contact_inbox: { id: 60_000 + SPARSE_CONV_ID },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 23, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    if (n.inboxId !== null) throw new Error("the fixture must name no inbox");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-sparse-${process.pid}`,
        event: "message_updated",
        status: "PENDING",
      },
      select: { id: true },
    });

    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error(
                "the audio must not be downloaded: no credential",
              );
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("a late-media update must not run a turn");
        },
      },
    });

    const threadId = `${tenantId}:${instanceId}:${SPARSE_CONV_ID}`;
    let row:
      | {
          conversationId: bigint | null;
          agentId: bigint | null;
          inboxId: bigint | null;
        }
      | undefined;
    for (let i = 0; i < 200 && !row; i++) {
      row =
        (await flowLogRow(suDb, {
          orderBy: { id: "asc" },
          where: { tenantId, threadId, stage: "stt" },
          select: { conversationId: true, agentId: true, inboxId: true },
        })) ?? undefined;
      if (!row) await new Promise((r) => setTimeout(r, 20));
    }
    if (!row) throw new Error("no stt line was written for the sparse payload");
    expect(row.conversationId).toBe(sparseConversationDbId);
    expect(row.agentId).toBe(agentId);
    expect(row.inboxId).toBe(inboxDbId);
  });

  // NOTE: On an OBSERVER's route the runtime is the observer's, and so is the media: resolving STT and
  // vision from `Inbox.agentId` is nobody on an inbox a human team answers, and the observer's voice
  // note would never be transcribed.
  test("on an observer's route the media resolves against the observer, not the inbox's responder", async () => {
    const OBSERVER_BOT_ID = 78;
    const OBS_INBOX_ID = 4413;
    const OBS_CONV_ID = 9714;
    const watcher = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: watcher.id,
        chatwootAgentBotId: OBSERVER_BOT_ID,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `eager-obs-${process.pid}`,
        name: "Observadora",
      },
    });
    const humans = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: OBS_INBOX_ID,
        name: "Humanos",
      },
      select: { id: true },
    });
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: humans.id, agentId: watcher.id },
    });
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 5004,
      content: "",
      message_type: "incoming",
      private: false,
      attachments: [
        {
          id: 91,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/91.ogg",
        },
      ],
      conversation: {
        id: OBS_CONV_ID,
        inbox_id: OBS_INBOX_ID,
        status: "open",
        contact_inbox: { id: 60_000 + OBS_CONV_ID },
        meta: {
          assignee_type: "User",
          assignee: { id: 9, name: "Humana" },
          sender: { id: 24, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-observer-${process.pid}`,
        event: "message_created",
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: OBSERVER_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error(
                "the audio must not be downloaded: no credential",
              );
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("an observer's delivery must not run a turn");
        },
      },
    });
    const threadId = `${tenantId}:${instanceId}:${OBS_CONV_ID}`;
    let row: { agentId: bigint | null; inboxId: bigint | null } | undefined;
    for (let i = 0; i < 200 && !row; i++) {
      row =
        (await flowLogRow(suDb, {
          orderBy: { id: "asc" },
          where: { tenantId, threadId, stage: "stt" },
          select: { agentId: true, inboxId: true },
        })) ?? undefined;
      if (!row) await new Promise((r) => setTimeout(r, 20));
    }
    if (!row)
      throw new Error("no stt line was written on the observer's route");
    expect(row.agentId).toBe(watcher.id);
    expect(row.inboxId).toBe(humans.id);
  });

  // BESIDE A RESPONDER the same audio arrives on both routes, and both would transcribe it: twice
  // the provider bill, and two writes racing into the same attachment's stash. The pass follows the
  // memory, and beside a responder that remembers, the observer's route remembers nothing.
  test("beside a responder of ours, the observer's route runs no second media pass", async () => {
    const OBSERVER_BOT_ID = 79;
    const RESPONDER_BOT_ID = 80;
    const OBS_INBOX_ID = 4414;
    const OBS_CONV_ID = 9715;
    const watcher = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora 2",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    const responder = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "production",
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    for (const [agentId, botId, name] of [
      [watcher.id, OBSERVER_BOT_ID, "Observadora 2"],
      [responder.id, RESPONDER_BOT_ID, "Atendente"],
    ] as const) {
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
          chatwootAgentBotId: botId,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `eager-both-${botId}-${process.pid}`,
          name,
        },
      });
    }
    const shared = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: OBS_INBOX_ID,
        name: "Compartilhada",
        agentId: responder.id,
      },
      select: { id: true },
    });
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: shared.id, agentId: watcher.id },
    });
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 5005,
      content: "",
      message_type: "incoming",
      private: false,
      attachments: [
        {
          id: 92,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/92.ogg",
        },
      ],
      conversation: {
        id: OBS_CONV_ID,
        inbox_id: OBS_INBOX_ID,
        status: "open",
        contact_inbox: { id: 60_000 + OBS_CONV_ID },
        meta: {
          assignee_type: "User",
          assignee: { id: 9, name: "Humana" },
          sender: { id: 24, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-both-${process.pid}`,
        event: "message_created",
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: OBSERVER_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error(
                "the audio must not be downloaded: no credential",
              );
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("an observer's delivery must not run a turn");
        },
      },
    });
    const threadId = `${tenantId}:${instanceId}:${OBS_CONV_ID}`;
    // The delivery awaited its eager media, and `flowLogRow` settles every tracked write first.
    expect(
      await flowLogRow(suDb, {
        orderBy: { id: "asc" },
        where: { tenantId, threadId, stage: "stt" },
        select: { agentId: true },
      }),
    ).toBeNull();
  });

  // NOTE: The same stand-down, on the update that brings the audio. Where the binding is newer than the event,
  // the check cannot answer from the clocks and looks for the responder's own delivery of this message
  // in the ledger, which it can do only if the event NAMES the message. A `message_updated` has to name
  // it too, or the check answers "not covered" without looking and the observer transcribes an audio the
  // responder's route is already transcribing (two provider bills, two writes racing into one attachment).
  test("beside a responder, the observer stands down on the update that brings the audio too", async () => {
    const OBSERVER_BOT_ID = 81;
    const RESPONDER_BOT_ID = 82;
    const OBS_INBOX_ID = 4415;
    const OBS_CONV_ID = 9716;
    const MESSAGE_ID = 5006;
    const watcher = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora 3",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    const responder = await suDb.agent.create({
      data: {
        tenantId,
        name: "Respondedora 3",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "production",
        settings: { stt: { enabled: true, provider: "openai" } },
      },
      select: { id: true },
    });
    for (const [agentId, botId, name] of [
      [watcher.id, OBSERVER_BOT_ID, "Observadora 3"],
      [responder.id, RESPONDER_BOT_ID, "Respondedora 3"],
    ] as const) {
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
          chatwootAgentBotId: botId,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `eager-upd-${botId}-${process.pid}`,
          name,
        },
      });
    }
    const shared = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: OBS_INBOX_ID,
        name: "Compartilhada 2",
        agentId: responder.id,
        // Newer than the event, which is what forces the sibling lookup instead of a clock answer.
        responderBoundAt: new Date(),
      },
      select: { id: true },
    });
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: shared.id, agentId: watcher.id },
    });
    // The responder's own delivery of this message, as the receiver records it: unclaimed, which is
    // a row whose work is still ahead of it.
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-upd-sibling-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: OBS_CONV_ID,
        inboundMessageId: MESSAGE_ID,
        routeAgentBotId: RESPONDER_BOT_ID,
      },
    });
    const n = normalizeChatwootEvent({
      event: "message_updated",
      id: MESSAGE_ID,
      content: "",
      message_type: "incoming",
      private: false,
      // RAW: no `transcribed_text`, which is the audio arriving late rather than our write-back
      // coming around.
      attachments: [
        {
          id: 93,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/93.ogg",
        },
      ],
      conversation: {
        id: OBS_CONV_ID,
        inbox_id: OBS_INBOX_ID,
        status: "open",
        contact_inbox: { id: 60_000 + OBS_CONV_ID },
        meta: {
          assignee_type: "User",
          assignee: { id: 9, name: "Humana" },
          sender: { id: 24, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000) - 120,
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-upd-${process.pid}`,
        event: "message_updated",
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: OBSERVER_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error("the audio must not be downloaded");
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("an observer's delivery must not run a turn");
        },
      },
    });
    const threadId = `${tenantId}:${instanceId}:${OBS_CONV_ID}`;
    // The delivery awaited its eager media, and `flowLogRow` settles every tracked write first.
    expect(
      await flowLogRow(suDb, {
        orderBy: { id: "asc" },
        where: { tenantId, threadId, stage: "stt" },
        select: { agentId: true },
      }),
    ).toBeNull();
  });

  test("names them on the answer path too, where a test-mode episode gets its media", async () => {
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 5002,
      content: "",
      message_type: "incoming",
      private: false,
      attachments: [
        {
          id: 89,
          file_type: "audio",
          data_url: "https://chat.eager.example/audio/89.ogg",
        },
      ],
      conversation: {
        id: TEST_CONV_ID,
        inbox_id: TEST_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 60_000 + TEST_CONV_ID },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 22, name: "Cliente (teste)" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `eager-media-test-mode-${process.pid}`,
        event: "message_created",
        status: "PENDING",
      },
      select: { id: true },
    });

    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error(
                "the audio must not be downloaded: no credential",
              );
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("a debounced burst must not run a turn inline");
        },
      },
    });

    const threadId = `${tenantId}:${instanceId}:${TEST_CONV_ID}`;
    let row:
      | {
          conversationId: bigint | null;
          agentId: bigint | null;
          inboxId: bigint | null;
        }
      | undefined;
    for (let i = 0; i < 200 && !row; i++) {
      row =
        (await flowLogRow(suDb, {
          orderBy: { id: "asc" },
          where: { tenantId, threadId, stage: "stt" },
          select: { conversationId: true, agentId: true, inboxId: true },
        })) ?? undefined;
      if (!row) await new Promise((r) => setTimeout(r, 20));
    }
    if (!row) throw new Error("no stt line was written on the answer path");
    expect(row.conversationId).toBe(testConversationDbId);
    expect(row.agentId).toBe(testAgentId);
    expect(row.inboxId).toBe(testInboxDbId);
  });
});
