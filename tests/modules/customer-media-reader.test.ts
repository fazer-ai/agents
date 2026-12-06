import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import {
  clearMediaAnnotations,
  stashMediaAnnotation,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import * as mediaReaderModule from "@/modules/chatwoot/media-reader";
import { pickMediaReader } from "@/modules/chatwoot/media-reader";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import {
  mediaGateNow,
  processChatwootDelivery,
  runEagerMedia,
} from "@/modules/chatwoot/webhook";
import { rememberWatcherAdmission } from "@/modules/contact-auth/observer";
import {
  clearContactAuthState,
  mediaAdmissionKey,
  rememberMediaAdmission,
} from "@/modules/contact-auth/state";
import {
  fillMissingAudio,
  fillMissingVisuals,
  selectAnswerableBurst,
} from "@/modules/debounce/handler";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// A customer's media goes through the same door as an attendant's (docs/stt.md, "Who reads a
// message's media"): the inbox's one reader reads it, with its own settings and under
// its own contact gate, on whichever route the message arrives. Driven through the real receiver,
// counted at the injected provider fetches, attributed by the `stt`/`vision` lines' agent.

describe("a test-mode responder reads only where /teste activated the conversation", () => {
  const on = (agentId: bigint, mode = "production", testActive?: boolean) => ({
    agentId,
    enabled: true,
    mode,
    testActive,
    settings: { who: String(agentId) },
  });

  test("outside an activated conversation it does not answer, so the first observer reads", () => {
    expect(
      pickMediaReader({
        bound: on(1n, "test", false),
        observers: [on(2n, "monitoring")],
      })?.agentId,
    ).toBe(2n);
    // Nobody else on the inbox: nobody reads.
    expect(
      pickMediaReader({ bound: on(1n, "test", false), observers: [] }),
    ).toBeNull();
  });

  test("inside an activated conversation the test responder reads, ahead of the observers", () => {
    expect(
      pickMediaReader({
        bound: on(1n, "test", true),
        observers: [on(2n, "monitoring")],
      })?.agentId,
    ).toBe(1n);
  });

  test("an agent without a route does not read, so the next one that has one does", () => {
    expect(
      pickMediaReader({
        bound: { ...on(1n), hasRoute: false },
        observers: [
          { ...on(2n, "monitoring"), hasRoute: false },
          on(3n, "monitoring"),
        ],
      })?.agentId,
    ).toBe(3n);
  });

  test("production and monitoring read whatever the activation", () => {
    expect(
      pickMediaReader({ bound: on(1n), observers: [on(2n, "monitoring")] })
        ?.agentId,
    ).toBe(1n);
    expect(
      pickMediaReader({
        bound: on(1n, "monitoring"),
        observers: [on(2n, "monitoring")],
      })?.agentId,
    ).toBe(1n);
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

const CW_BASE = "https://203.0.113.42:9";
const TRANSCRIPT = "SENTINELA-AUDIO-CLIENTE";
const DESCRIPTION = "SENTINELA-DOC-CLIENTE";
// Watched only: the first watcher attached has speech-to-text and vision off, the second has both.
const INBOX_DEAF_FIRST = 1951;
// Watched only, by two watchers that read: the one attached first has the HIGHER agent id, so the
// reader is told apart from the memory owner (agent order).
const INBOX_TWO = 1952;
// Answered by a test-mode agent, watched by an observer.
const INBOX_TEST = 1953;
// Watched only: the reader (attached first) keeps no gate, the second watcher's gate takes groups only.
const INBOX_GATED = 1954;
// Answered by a test-mode agent whose gate takes groups only, watched by an observer with none.
const INBOX_TEST_GATED = 1955;
// Answered by a production agent whose bot is gone (no route), watched by an observer that reads.
const INBOX_NO_ROUTE = 1956;
const DEAF_BOT = 81;
const HEARING_BOT = 82;
const LATER_BOT = 83;
const FIRST_BOT = 84;
const TESTER_BOT = 85;
const TEST_WATCHER_BOT = 86;
const READER_BOT = 87;
const PICKY_BOT = 88;
const STRICT_TESTER_BOT = 89;
const STRICT_TEST_WATCHER_BOT = 90;
const GONE_BOT = 91;
const NO_ROUTE_WATCHER_BOT = 92;
// Inbox 1957: a test responder, then two watchers attached in the reverse of their agent order.
const INBOX_TEST_TWO = 1957;
const LATER_BESIDE_TEST_BOT = 93;
const FIRST_BESIDE_TEST_BOT = 94;
const QUIET_TESTER_BOT = 95;
// Inbox 1960: two watchers, the first attached has lost its bot, no responder.
const INBOX_GONE_FIRST = 1960;
const GONE_FIRST_WATCHER_BOT = 96;
const LIVE_SECOND_WATCHER_BOT = 97;
// Inboxes 1958 (entry) and 1959 (widget): a redirect episode answered by a test agent, with a
// watcher on the widget side.
const INBOX_REDIRECT_ENTRY = 1958;
const INBOX_REDIRECT_WIDGET = 1959;
const REDIRECT_TESTER_BOT = 98;
const REDIRECT_WATCHER_BOT = 99;
// Inbox 1961: watched only, until a production responder is bound to it inside a test.
const INBOX_LATE_RESPONDER = 1961;
const LATE_WATCHER_BOT = 100;
const LATE_RESPONDER_BOT = 101;
// Inbox 1962: a test responder, and a watcher whose gate takes groups only and whose bot holds the
// conversation.
const INBOX_HELD_PICKY = 1962;
const PICKY_TESTER_BOT = 102;
const HELD_PICKY_BOT = 103;
// Inbox 1963: a production responder, and a watcher whose bot holds the conversation.
const INBOX_HELD_BESIDE_PRODUCTION = 1963;
const PRODUCTION_BOT = 104;
const HOLDING_WATCHER_BOT = 105;
// One observer whose attach Chatwoot has not confirmed yet: its row has no stamp.
const INBOX_ATTACHING = 1964;
const ATTACHING_BOT = 106;
// A watcher whose gate asks an endpoint, bound to no inbox: its yes is its own permit.
const GUARDED_WATCHER_BOT = 107;
// A production agent whose gate asks an endpoint, bound to no inbox.
const GUARDED_RESPONDER_BOT = 108;

let tenantId = 0n;
let instanceId = 0n;
const agentOf = new Map<number, bigint>();
const providers = { stt: 0, vision: 0 };

const sttFetch = (async () => {
  providers.stt += 1;
  return new Response(JSON.stringify({ text: TRANSCRIPT }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;
const visionFetch = (async () => {
  providers.vision += 1;
  return new Response(
    JSON.stringify({ choices: [{ message: { content: DESCRIPTION } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as unknown as typeof fetch;

function stubClient() {
  const client = {
    downloadAttachment: async (url: string) => ({
      bytes: new ArrayBuffer(64),
      contentType: url.endsWith(".ogg") ? "audio/ogg" : "application/pdf",
    }),
    updateAttachmentMeta: async () => ({}),
    sendMessage: async () => ({}),
    sendPrivateNote: async () => ({}),
    toggleStatus: async () => ({}),
    assignTeam: async () => ({}),
    toggleTyping: async () => ({}),
    getMessages: async () => ({ payload: [] }),
  } as unknown as ChatwootClient;
  return async () => client;
}

let seq = 0;
let stamp = Math.floor(Date.now() / 1000);
// One message with a voice note and a PDF, delivered on `bot`'s route. A customer's by default,
// held by a person when `human` (the bot's answer path is not reached), or an attendant's reply.
async function deliver(p: {
  convId: number;
  chatwootInboxId: number;
  bot: number;
  messageId?: number;
  human?: boolean;
  attendant?: boolean;
  // Held by this agent bot (the payload's assignee), as when an observer's bot still holds it.
  heldByBot?: number;
  // The customer's Chatwoot contact id, when two conversations must be the same person's.
  senderId?: number;
  // Text only, without the voice note and the document.
  text?: string;
  // When the event was emitted and received, for a delivery that waited before it was processed.
  at?: Date;
  // When the event was emitted only, for a delivery received now.
  emittedAt?: Date;
  // The update Chatwoot sends when the file lands after the message.
  event?: "message_updated";
  // The scheduler refuses every ingestion job, and the delivery's own row is handed back.
  failIngestArm?: boolean;
  onRow?: (rowId: bigint) => void;
}): Promise<number> {
  seq += 1;
  stamp += 1;
  const emittedAt = p.emittedAt ?? p.at;
  const eventStamp =
    emittedAt === undefined ? stamp : Math.floor(emittedAt.getTime() / 1000);
  const messageId = p.messageId ?? 90_000 + seq;
  const n = normalizeChatwootEvent({
    event: p.event ?? "message_created",
    id: messageId,
    content: p.text ?? "",
    message_type: p.attendant ? "outgoing" : "incoming",
    private: false,
    sender: p.attendant
      ? { id: 5, name: "Ana", type: "user" }
      : { id: p.senderId ?? 700 + p.convId, name: "Cliente", type: "contact" },
    attachments:
      p.text !== undefined
        ? []
        : [
            {
              id: messageId * 10 + 1,
              file_type: "audio",
              data_url: `${CW_BASE}/rails/active_storage/blobs/a${messageId}.ogg`,
            },
            {
              id: messageId * 10 + 2,
              file_type: "file",
              data_url: `${CW_BASE}/rails/active_storage/blobs/q${messageId}.pdf`,
            },
          ],
    conversation: {
      id: p.convId,
      inbox_id: p.chatwootInboxId,
      status: p.human || p.attendant ? "open" : "pending",
      group_type: "individual",
      labels: [],
      contact_inbox: { id: 195_000 + p.convId },
      meta: {
        assignee:
          p.heldByBot !== undefined
            ? { id: p.heldByBot, name: "bot" }
            : p.human || p.attendant
              ? { id: 5, name: "Ana" }
              : null,
        assignee_type:
          p.heldByBot !== undefined
            ? "AgentBot"
            : p.human || p.attendant
              ? "User"
              : undefined,
        sender: {
          id: p.senderId ?? 700 + p.convId,
          name: "Cliente",
          identifier: `cmr-${p.convId}`,
        },
      },
      channel: "Channel::Api",
      last_activity_at: eventStamp,
      updated_at: eventStamp,
    },
  });
  if (!n) throw new Error("unreachable: the fixture is a valid event");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `cmr-${process.pid}-${p.convId}-${seq}`,
      event: p.event ?? "message_created",
      status: "PENDING",
      ...(p.at === undefined ? {} : { receivedAt: p.at }),
    },
    select: { id: true },
  });
  p.onRow?.(delivery.id);
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: p.bot,
    normalized: n,
    base: p.failIngestArm ? withoutIngestQueue() : appDb,
    deps: {
      ...(p.failIngestArm ? { sleep: async () => {} } : {}),
      makeClient: stubClient() as never,
      makeModel: () =>
        new FakeListChatModel({ responses: ["Recebido."] }) as never,
      checkpointer: new MemorySaver(),
      persistUsage: async () => {},
      sttFetch,
      visionFetch,
    },
  });
  return messageId;
}

async function readingLines(convId: number) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true },
  });
  return flowLogRows(suDb, {
    where: {
      tenantId,
      conversationId: conv.id,
      stage: { in: ["stt", "vision"] },
    },
    select: { stage: true, agentId: true, status: true },
    orderBy: { id: "asc" },
  });
}

async function mirrorOf(convId: number) {
  return suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true, mediaRefusedThroughMessageId: true },
  });
}

function observeRowsOf(convId: number, bot: number) {
  const agentId = String(agentOf.get(bot));
  return suDb.schedulerJob
    .findMany({
      where: {
        tenantId,
        kind: "OBSERVE",
        status: { in: ["PENDING", "CLAIMED"] },
        dedupeKey: {
          startsWith: `observe:${tenantId}:${instanceId}:${convId}:`,
        },
      },
      select: { payload: true, dedupeKey: true },
    })
    .then((rows) =>
      rows.filter(
        (r) =>
          String((r.payload as { agentId?: unknown }).agentId ?? "") ===
            agentId || r.dedupeKey.endsWith(`:${agentId}`),
      ),
    );
}

// The memory appends armed for one message, each with the agent it is filed under and its words.
function withoutIngestQueue(): PrismaClient {
  return appDb.$extends({
    query: {
      schedulerJob: {
        $allOperations({ args, query }) {
          const shape = JSON.stringify(args, (_k, v) =>
            typeof v === "bigint" ? String(v) : v,
          );
          if (shape.includes("INGEST_")) {
            throw new Error("injected: scheduler unavailable");
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}

async function appendsOf(messageId: number) {
  const rows = await suDb.schedulerJob.findMany({
    where: {
      tenantId,
      kind: "INGEST_MESSAGE",
      dedupeKey: { endsWith: `:${messageId}` },
    },
    select: { payload: true, payloadSecret: true },
  });
  return rows.map((r) => ({
    agentId: BigInt(String((r.payload as { agentId?: unknown }).agentId)),
    text: r.payloadSecret === null ? "" : decryptJson<string>(r.payloadSecret),
  }));
}

async function fallbacksOf(messageId: number) {
  const rows = await suDb.schedulerJob.findMany({
    where: {
      tenantId,
      kind: "INGEST_FALLBACK",
      dedupeKey: { endsWith: `:${messageId}` },
    },
    select: { payload: true },
  });
  return rows.map((r) => {
    const p = r.payload as { agentId?: unknown; ownerBotId?: unknown };
    return { agentId: BigInt(String(p.agentId)), ownerBotId: p.ownerBotId };
  });
}

describe.skipIf(!dbUp)("a customer's media, read by the inbox's reader", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "CMR", slug: `cmr-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 51,
      baseUrl: CW_BASE,
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const key = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const media = (on: boolean) => ({
      stt: {
        enabled: on,
        provider: "openai",
        credentialRef: `vault:${key.id}`,
      },
      vision: {
        enabled: on,
        provider: "openai",
        credentialRef: `vault:${key.id}`,
      },
    });
    const mk = async (
      bot: number,
      mode: string,
      settings: Record<string, unknown>,
    ) => {
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: `cmr-${bot}`,
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          mode,
          enabled: true,
          settings: {
            debounce: { enabled: false },
            split: { enabled: false },
            ...settings,
          },
        },
        select: { id: true },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: bot,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `cmr-route-${bot}-${process.pid}`,
          name: `cmr-${bot}`,
        },
      });
      agentOf.set(bot, agent.id);
      return agent.id;
    };
    const deaf = await mk(DEAF_BOT, "monitoring", media(false));
    const hearing = await mk(HEARING_BOT, "monitoring", media(true));
    // Created before `first`, so its agent id is lower: it would own the memory.
    const later = await mk(LATER_BOT, "monitoring", media(true));
    const first = await mk(FIRST_BOT, "monitoring", media(true));
    const tester = await mk(TESTER_BOT, "test", media(true));
    const testWatcher = await mk(TEST_WATCHER_BOT, "monitoring", media(true));
    const reader = await mk(READER_BOT, "monitoring", media(true));
    const picky = await mk(PICKY_BOT, "monitoring", {
      ...media(true),
      contactAuth: {
        enabled: true,
        rule: { kind: "conversation_type", type: "group" },
      },
    });
    const strictTester = await mk(STRICT_TESTER_BOT, "test", {
      ...media(true),
      contactAuth: {
        enabled: true,
        rule: { kind: "conversation_type", type: "group" },
      },
    });
    const strictWatcher = await mk(
      STRICT_TEST_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    const gone = await mk(GONE_BOT, "production", media(true));
    // Its persona bot is gone: the binding stays, the route does not.
    await suDb.chatwootAgentBot.deleteMany({ where: { agentId: gone } });
    const noRouteWatcher = await mk(
      NO_ROUTE_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    // Created before `firstBesideTest`, so its agent id is lower.
    const laterBesideTest = await mk(
      LATER_BESIDE_TEST_BOT,
      "monitoring",
      media(true),
    );
    const firstBesideTest = await mk(
      FIRST_BESIDE_TEST_BOT,
      "monitoring",
      media(true),
    );
    const quietTester = await mk(QUIET_TESTER_BOT, "test", media(true));
    const goneFirstWatcher = await mk(
      GONE_FIRST_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    await suDb.chatwootAgentBot.deleteMany({
      where: { agentId: goneFirstWatcher },
    });
    const liveSecondWatcher = await mk(
      LIVE_SECOND_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    const redirectTester = await mk(REDIRECT_TESTER_BOT, "test", {
      ...media(true),
      channelRedirect: {
        enabled: true,
        entryInboxId: INBOX_REDIRECT_ENTRY,
        widgetInboxId: INBOX_REDIRECT_WIDGET,
      },
    });
    const redirectWatcher = await mk(
      REDIRECT_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    const lateWatcher = await mk(LATE_WATCHER_BOT, "monitoring", media(true));
    await mk(LATE_RESPONDER_BOT, "production", media(true));
    const pickyTester = await mk(PICKY_TESTER_BOT, "test", media(true));
    const heldPicky = await mk(HELD_PICKY_BOT, "monitoring", {
      ...media(true),
      contactAuth: {
        enabled: true,
        rule: { kind: "conversation_type", type: "group" },
      },
    });
    const production = await mk(PRODUCTION_BOT, "production", media(true));
    await mk(GUARDED_WATCHER_BOT, "monitoring", {
      ...media(true),
      contactAuth: { enabled: true, url: "https://203.0.113.9:9443/check" },
    });
    await mk(GUARDED_RESPONDER_BOT, "production", {
      ...media(true),
      contactAuth: { enabled: true, url: "https://203.0.113.9:9443/check" },
    });
    const holdingWatcher = await mk(
      HOLDING_WATCHER_BOT,
      "monitoring",
      media(true),
    );
    const attaching = await mk(ATTACHING_BOT, "monitoring", media(true));
    const inbox = (chatwootInboxId: number, agentId?: bigint) =>
      suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId,
          name: `cmr-${chatwootInboxId}`,
          ...(agentId ? { agentId } : {}),
        },
      });
    const deafFirst = await inbox(INBOX_DEAF_FIRST);
    const two = await inbox(INBOX_TWO);
    const tested = await inbox(INBOX_TEST, tester);
    const gated = await inbox(INBOX_GATED);
    const strict = await inbox(INBOX_TEST_GATED, strictTester);
    const noRoute = await inbox(INBOX_NO_ROUTE, gone);
    const testTwo = await inbox(INBOX_TEST_TWO, quietTester);
    const goneFirst = await inbox(INBOX_GONE_FIRST);
    await inbox(INBOX_REDIRECT_ENTRY, redirectTester);
    const redirectWidget = await inbox(INBOX_REDIRECT_WIDGET, redirectTester);
    const lateResponder = await inbox(INBOX_LATE_RESPONDER);
    const heldPickyInbox = await inbox(INBOX_HELD_PICKY, pickyTester);
    const heldBesideProduction = await inbox(
      INBOX_HELD_BESIDE_PRODUCTION,
      production,
    );
    // In the order attached (`InboxObserver.id`), one row at a time.
    for (const [inboxId, agentId] of [
      [deafFirst.id, deaf],
      [deafFirst.id, hearing],
      [two.id, first],
      [two.id, later],
      [tested.id, testWatcher],
      [gated.id, reader],
      [gated.id, picky],
      [strict.id, strictWatcher],
      [noRoute.id, noRouteWatcher],
      [testTwo.id, firstBesideTest],
      [testTwo.id, laterBesideTest],
      [goneFirst.id, goneFirstWatcher],
      [goneFirst.id, liveSecondWatcher],
      [redirectWidget.id, redirectWatcher],
      [lateResponder.id, lateWatcher],
      [heldPickyInbox.id, heldPicky],
      [heldBesideProduction.id, holdingWatcher],
    ] as const) {
      await suDb.inboxObserver.create({
        data: { tenantId, inboxId, agentId, attachedAt: new Date(0) },
      });
    }
    await suDb.inboxObserver.create({
      data: {
        tenantId,
        inboxId: (await inbox(INBOX_ATTACHING, tester)).id,
        agentId: attaching,
        attachedAt: null,
      },
    });
    // Bots provisioned long before the messages, as on a real account: a keeper's coverage of a
    // message is dated by its bot row too, and one written seconds earlier sits inside the clock margin.
    await suDb.$executeRawUnsafe(
      `UPDATE chatwoot_agent_bots SET created_at = now() - interval '1 day', updated_at = now() - interval '1 day' WHERE tenant_id = ${tenantId}`,
    );
  });

  beforeEach(() => {
    providers.stt = 0;
    providers.vision = 0;
    clearMediaAnnotations();
    clearContactAuthState();
  });

  afterAll(async () => {
    if (!dbUp) return;
    await clearFlowLog(suDb, { tenantId });
    for (const table of [
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "conversations",
      "contacts",
      "inbox_observers",
      "inboxes",
      "vault_entries",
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

  test("a reader with speech-to-text and vision off reads nothing, even on a route whose agent could", async () => {
    await deliver({
      convId: 1,
      chatwootInboxId: INBOX_DEAF_FIRST,
      bot: HEARING_BOT,
    });
    expect(providers).toEqual({ stt: 0, vision: 0 });
    expect(await readingLines(1)).toHaveLength(0);
  });

  test("the first watcher attached reads and pays, whichever route arrives first", async () => {
    const messageId = await deliver({
      convId: 2,
      chatwootInboxId: INBOX_TWO,
      bot: LATER_BOT,
    });
    await deliver({
      convId: 2,
      chatwootInboxId: INBOX_TWO,
      bot: FIRST_BOT,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    const lines = await readingLines(2);
    expect(lines.map((l) => l.stage).sort()).toEqual(["stt", "vision"]);
    for (const l of lines)
      expect(l.agentId).toBe(agentOf.get(FIRST_BOT) as bigint);
  });

  test("beside a test responder in a conversation /teste never activated, the observer reads", async () => {
    await deliver({
      convId: 3,
      chatwootInboxId: INBOX_TEST,
      bot: TEST_WATCHER_BOT,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(3))
      expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
  });

  test("an attendant's media beside a test responder outside an activated conversation is read by the observer", async () => {
    await deliver({
      convId: 4,
      chatwootInboxId: INBOX_TEST,
      bot: TEST_WATCHER_BOT,
      attendant: true,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(4))
      expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
  });

  test("in a conversation /teste activated, the test responder's settings read it once, on the route that arrives first", async () => {
    // A first message, without media, mirrors the conversation the activation lives on.
    const first = await deliver({
      convId: 5,
      chatwootInboxId: INBOX_TEST,
      bot: TEST_WATCHER_BOT,
      human: true,
    });
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: 5 },
      data: { testActivatedAt: new Date() },
    });
    await clearFlowLog(suDb, { tenantId });
    providers.stt = 0;
    providers.vision = 0;
    clearMediaAnnotations();
    const messageId = await deliver({
      convId: 5,
      chatwootInboxId: INBOX_TEST,
      bot: TEST_WATCHER_BOT,
      human: true,
      messageId: first + 1000,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    await deliver({
      convId: 5,
      chatwootInboxId: INBOX_TEST,
      bot: TESTER_BOT,
      human: true,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(5))
      expect(l.agentId).toBe(agentOf.get(TESTER_BOT) as bigint);
  });

  test("another watcher's refusal keeps only that watcher out: the reader still reads, and nothing marks the conversation", async () => {
    const messageId = await deliver({
      convId: 6,
      chatwootInboxId: INBOX_GATED,
      bot: PICKY_BOT,
    });
    // Not the reader's route: it reads with the reader's settings, and the reader's route reuses it.
    expect(providers).toEqual({ stt: 1, vision: 1 });
    await deliver({
      convId: 6,
      chatwootInboxId: INBOX_GATED,
      bot: READER_BOT,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(6))
      expect(l.agentId).toBe(agentOf.get(READER_BOT) as bigint);
    expect((await mirrorOf(6)).mediaRefusedThroughMessageId).toBeNull();
    expect(await observeRowsOf(6, PICKY_BOT)).toHaveLength(0);
  });

  test("a test responder's refusal outside an activated conversation does not keep the observer from reading", async () => {
    const messageId = await deliver({
      convId: 7,
      chatwootInboxId: INBOX_TEST_GATED,
      bot: STRICT_TESTER_BOT,
    });
    await deliver({
      convId: 7,
      chatwootInboxId: INBOX_TEST_GATED,
      bot: STRICT_TEST_WATCHER_BOT,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(7))
      expect(l.agentId).toBe(agentOf.get(STRICT_TEST_WATCHER_BOT) as bigint);
    expect((await mirrorOf(7)).mediaRefusedThroughMessageId).toBeNull();
  });

  test("a responder whose bot is gone does not keep the observer from reading", async () => {
    await deliver({
      convId: 8,
      chatwootInboxId: INBOX_NO_ROUTE,
      bot: NO_ROUTE_WATCHER_BOT,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(8))
      expect(l.agentId).toBe(agentOf.get(NO_ROUTE_WATCHER_BOT) as bigint);
  });

  test("the observer reads on its own bot's route while that bot holds the conversation beside an inactive test responder", async () => {
    await deliver({
      convId: 9,
      chatwootInboxId: INBOX_TEST,
      bot: TEST_WATCHER_BOT,
      heldByBot: TEST_WATCHER_BOT,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(9))
      expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
  });
  test("the reader is the one that remembers: beside other watchers the append is the first attached one's, with what it read", async () => {
    const messageId = await deliver({
      convId: 10,
      chatwootInboxId: INBOX_TEST_TWO,
      bot: LATER_BESIDE_TEST_BOT,
    });
    await deliver({
      convId: 10,
      chatwootInboxId: INBOX_TEST_TWO,
      bot: FIRST_BESIDE_TEST_BOT,
      messageId,
    });
    const appends = await appendsOf(messageId);
    expect(appends).toHaveLength(1);
    expect(appends[0]?.agentId).toBe(
      agentOf.get(FIRST_BESIDE_TEST_BOT) as bigint,
    );
    expect(appends[0]?.text).toContain(TRANSCRIPT);
    expect(appends[0]?.text).toContain(DESCRIPTION);
  });

  test("an attendant's reply beside other watchers is filed under the first attached one", async () => {
    const messageId = await deliver({
      convId: 11,
      chatwootInboxId: INBOX_TEST_TWO,
      bot: LATER_BESIDE_TEST_BOT,
      attendant: true,
    });
    await deliver({
      convId: 11,
      chatwootInboxId: INBOX_TEST_TWO,
      bot: FIRST_BESIDE_TEST_BOT,
      attendant: true,
      messageId,
    });
    const appends = await appendsOf(messageId);
    expect(appends.length).toBeGreaterThan(0);
    for (const a of appends)
      expect(a.agentId).toBe(agentOf.get(FIRST_BESIDE_TEST_BOT) as bigint);
  });

  for (const order of ["observer first", "test responder first"] as const) {
    test(`in a conversation /teste activated, the test responder remembers what it read and the observer appends nothing (${order})`, async () => {
      const convId = order === "observer first" ? 12 : 13;
      // A first message, without the activation, mirrors the conversation the stamp lives on.
      const first = await deliver({
        convId,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        human: true,
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { testActivatedAt: new Date() },
      });
      // Held by a person, so no turn answers it: only an append can remember it.
      const messageId = first + 1000;
      const routes =
        order === "observer first"
          ? [TEST_WATCHER_BOT, TESTER_BOT]
          : [TESTER_BOT, TEST_WATCHER_BOT];
      for (const bot of routes) {
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot,
          human: true,
          messageId,
        });
        // Arriving first, the observer's route arms nothing at all: the later arm would hide an
        // append of its own by replacing the payload.
        if (bot === TEST_WATCHER_BOT && order === "observer first")
          expect(await appendsOf(messageId)).toEqual([]);
      }
      const appends = await appendsOf(messageId);
      expect(appends).toHaveLength(1);
      expect(appends[0]?.agentId).toBe(agentOf.get(TESTER_BOT) as bigint);
      expect(appends[0]?.text).toContain(TRANSCRIPT);
      expect(appends[0]?.text).toContain(DESCRIPTION);
    });
  }
  test("a first watcher without a bot is not elected: the next watcher with one reads", async () => {
    await deliver({
      convId: 14,
      chatwootInboxId: INBOX_GONE_FIRST,
      bot: LIVE_SECOND_WATCHER_BOT,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(14))
      expect(l.agentId).toBe(agentOf.get(LIVE_SECOND_WATCHER_BOT) as bigint);
  });

  for (const order of [
    "holding watcher first",
    "other watcher first",
  ] as const) {
    test(`a watcher whose bot holds the conversation is the reader and the writer (${order})`, async () => {
      const convId = order === "holding watcher first" ? 15 : 16;
      const routes =
        order === "holding watcher first"
          ? [FIRST_BESIDE_TEST_BOT, LATER_BESIDE_TEST_BOT]
          : [LATER_BESIDE_TEST_BOT, FIRST_BESIDE_TEST_BOT];
      let messageId: number | undefined;
      for (const bot of routes) {
        messageId = await deliver({
          convId,
          chatwootInboxId: INBOX_TEST_TWO,
          bot,
          heldByBot: FIRST_BESIDE_TEST_BOT,
          messageId,
        });
        if (bot === LATER_BESIDE_TEST_BOT && order === "other watcher first")
          expect(await appendsOf(messageId)).toEqual([]);
      }
      expect(providers).toEqual({ stt: 1, vision: 1 });
      const appends = await appendsOf(messageId as number);
      expect(appends).toHaveLength(1);
      expect(appends[0]?.agentId).toBe(
        agentOf.get(FIRST_BESIDE_TEST_BOT) as bigint,
      );
      expect(appends[0]?.text).toContain(TRANSCRIPT);
      expect(appends[0]?.text).toContain(DESCRIPTION);
    });
  }

  test("the first message of a conversation inside an activated redirect episode is the test agent's to remember", async () => {
    const senderId = 7_700;
    // The episode's other half, on the entry inbox, activated with /teste.
    await deliver({
      convId: 17,
      chatwootInboxId: INBOX_REDIRECT_ENTRY,
      bot: REDIRECT_TESTER_BOT,
      human: true,
      senderId,
      text: "oi",
    });
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: 17 },
      data: { testActivatedAt: new Date() },
    });
    // The widget half is new: its first delivery runs before the mirror knows it.
    const messageId = await deliver({
      convId: 18,
      chatwootInboxId: INBOX_REDIRECT_WIDGET,
      bot: REDIRECT_TESTER_BOT,
      human: true,
      senderId,
    });
    await deliver({
      convId: 18,
      chatwootInboxId: INBOX_REDIRECT_WIDGET,
      bot: REDIRECT_WATCHER_BOT,
      human: true,
      senderId,
      messageId,
    });
    const appends = await appendsOf(messageId);
    expect(appends).toHaveLength(1);
    expect(appends[0]?.agentId).toBe(
      agentOf.get(REDIRECT_TESTER_BOT) as bigint,
    );
    expect(appends[0]?.text).toContain(TRANSCRIPT);
  });

  test("who reads and writes cannot be read: the delivery fails for the sweep instead of deciding", async () => {
    const spy = spyOn(mediaReaderModule, "messageKeeper").mockRejectedValue(
      new Error("pool timeout"),
    );
    try {
      await expect(
        deliver({
          convId: 19,
          chatwootInboxId: INBOX_TEST_TWO,
          bot: FIRST_BESIDE_TEST_BOT,
          human: true,
        }),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  test("a /teste the test agent's own route consumes in an activated conversation is not remembered", async () => {
    const first = await deliver({
      convId: 20,
      chatwootInboxId: INBOX_TEST,
      bot: TESTER_BOT,
      human: true,
      text: "oi",
    });
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: 20 },
      data: { testActivatedAt: new Date() },
    });
    const messageId = await deliver({
      convId: 20,
      chatwootInboxId: INBOX_TEST,
      bot: TESTER_BOT,
      human: true,
      text: "/teste",
      messageId: first + 1000,
    });
    expect(await appendsOf(messageId)).toEqual([]);
  });

  // THE KEEPER IS A FACT OF THE MESSAGE: once elected it is what every later path reads, whatever the
  // bindings would elect now.
  test("a message's stored keeper reads it, even where the bindings now would elect another", async () => {
    await deliver({
      convId: 21,
      chatwootInboxId: INBOX_TWO,
      bot: FIRST_BOT,
      text: "oi",
    });
    const conv = await mirrorOf(21);
    const messageId = 95_021;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${agentOf.get(LATER_BOT)})`,
    );
    await deliver({
      convId: 21,
      chatwootInboxId: INBOX_TWO,
      bot: LATER_BOT,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(21))
      expect(l.agentId).toBe(agentOf.get(LATER_BOT) as bigint);
  });

  // NO ROUTE GIVES UP THE MEDIA ON A PREDICTION: a responder bound after the event is the keeper of a
  // message its own route never carried, and the watcher's route, which did carry it, reads it with
  // the keeper's settings. The miss costs nothing.
  test("a responder bound after the event keeps it, and the watcher's route reads it with the responder's settings", async () => {
    await suDb.inbox.updateMany({
      where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
      data: {
        agentId: agentOf.get(LATE_RESPONDER_BOT) as bigint,
        responderBoundAt: new Date(Date.now() - 60_000),
      },
    });
    try {
      await deliver({
        convId: 22,
        chatwootInboxId: INBOX_LATE_RESPONDER,
        bot: LATE_WATCHER_BOT,
        human: true,
        at: new Date(Date.now() - 2 * 60_000),
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(22))
        expect(l.agentId).toBe(agentOf.get(LATE_RESPONDER_BOT) as bigint);
    } finally {
      await suDb.inbox.updateMany({
        where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
        data: { agentId: null, responderBoundAt: null },
      });
    }
  });

  // A responder bound after the keeper was elected refuses its own reply only: the media is the
  // keeper's, so the conversation's mark does not move.
  test("a responder that is not the message's keeper refuses its reply, not the media", async () => {
    const responder = agentOf.get(LATE_RESPONDER_BOT) as bigint;
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responder },
      select: { settings: true },
    });
    await suDb.agent.update({
      where: { id: responder },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          contactAuth: {
            enabled: true,
            rule: { kind: "conversation_type", type: "group" },
          },
        },
      },
    });
    await suDb.inbox.updateMany({
      where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
      data: {
        agentId: responder,
        responderBoundAt: new Date(Date.now() - 60_000),
      },
    });
    try {
      await deliver({
        convId: 50,
        chatwootInboxId: INBOX_LATE_RESPONDER,
        bot: LATE_WATCHER_BOT,
        text: "oi",
      });
      const conv = await mirrorOf(50);
      const messageId = 95_050;
      await suDb.$executeRawUnsafe(
        `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${agentOf.get(LATE_WATCHER_BOT)})`,
      );
      await deliver({
        convId: 50,
        chatwootInboxId: INBOX_LATE_RESPONDER,
        bot: LATE_RESPONDER_BOT,
        messageId,
        text: "quero remarcar",
      });
      const verdicts = await flowLogRows(suDb, {
        where: {
          tenantId,
          conversationId: conv.id,
          agentId: responder,
          stage: "contact_auth",
        },
        select: { status: true },
        orderBy: { id: "asc" },
      });
      expect(verdicts.length).toBeGreaterThan(0);
      expect((await mirrorOf(50)).mediaRefusedThroughMessageId).toBeNull();
    } finally {
      await suDb.inbox.updateMany({
        where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
        data: { agentId: null, responderBoundAt: null },
      });
      await suDb.agent.update({
        where: { id: responder },
        data: { settings: before.settings as object },
      });
    }
  });

  // A keeper that cannot be read is no proof the refusing agent is someone else: the refusal stays on
  // the conversation, so the late audio is not read on a later yes.
  test("a refusal whose keeper cannot be read still marks the media", async () => {
    const responder = agentOf.get(LATE_RESPONDER_BOT) as bigint;
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responder },
      select: { settings: true },
    });
    await suDb.agent.update({
      where: { id: responder },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          contactAuth: {
            enabled: true,
            rule: { kind: "conversation_type", type: "group" },
          },
        },
      },
    });
    await suDb.inbox.updateMany({
      where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
      data: {
        agentId: responder,
        responderBoundAt: new Date(Date.now() - 60_000),
      },
    });
    const spy = spyOn(mediaReaderModule, "messageKeeper").mockRejectedValue(
      new Error("pool timeout"),
    );
    try {
      // NOTE: The delivery itself then fails for the sweep, as any unreadable keeper makes it.
      await expect(
        deliver({
          convId: 52,
          chatwootInboxId: INBOX_LATE_RESPONDER,
          bot: LATE_RESPONDER_BOT,
          messageId: 95_052,
          text: "quero remarcar",
        }),
      ).rejects.toThrow();
      expect((await mirrorOf(52)).mediaRefusedThroughMessageId).toBe(95_052n);
    } finally {
      spy.mockRestore();
      await suDb.inbox.updateMany({
        where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
        data: { agentId: null, responderBoundAt: null },
      });
      await suDb.agent.update({
        where: { id: responder },
        data: { settings: before.settings as object },
      });
    }
  });

  // ...and inside the second Chatwoot states the emission in, where no clock can tell the binding
  // from the event.
  test("a responder bound inside the emission's second does not cost the media: the watcher's route reads it", async () => {
    const emitted = new Date(Math.floor(Date.now() / 1000) * 1000);
    await suDb.inbox.updateMany({
      where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
      data: {
        agentId: agentOf.get(LATE_RESPONDER_BOT) as bigint,
        responderBoundAt: new Date(emitted.getTime() + 400),
      },
    });
    try {
      await deliver({
        convId: 25,
        chatwootInboxId: INBOX_LATE_RESPONDER,
        bot: LATE_WATCHER_BOT,
        human: true,
        emittedAt: emitted,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
    } finally {
      await suDb.inbox.updateMany({
        where: { tenantId, chatwootInboxId: INBOX_LATE_RESPONDER },
        data: { agentId: null, responderBoundAt: null },
      });
    }
  });

  // A keeper whose bot was deleted on Chatwoot keeps its local row, so it is still elected. Its route
  // never delivers, and the watcher's route reads with its settings.
  test("a keeper whose route never delivers does not cost the media: the watcher's route reads it", async () => {
    await deliver({
      convId: 26,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      human: true,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(26))
      expect(l.agentId).toBe(agentOf.get(PRODUCTION_BOT) as bigint);
  });

  // An observer delivering inside its attach window, before its row is stamped: its delivery is the
  // fact that it is attached, so the voice note is read rather than left with nobody to read it.
  test("an observer delivering inside its attach window reads the media", async () => {
    await deliver({
      convId: 27,
      chatwootInboxId: INBOX_ATTACHING,
      bot: ATTACHING_BOT,
      human: true,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    for (const l of await readingLines(27))
      expect(l.agentId).toBe(agentOf.get(ATTACHING_BOT) as bigint);
  });

  // A KEEPER SWITCHED OFF SINCE IS NOT SUBSTITUTED: nothing reads its message's media with another
  // agent's settings, and nothing is filed under it.
  test("a stored keeper switched off since reads nothing and is not replaced", async () => {
    await deliver({
      convId: 28,
      chatwootInboxId: INBOX_TWO,
      bot: FIRST_BOT,
      text: "oi",
    });
    const conv = await mirrorOf(28);
    const messageId = 95_028;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${agentOf.get(LATER_BOT)})`,
    );
    await suDb.agent.update({
      where: { id: agentOf.get(LATER_BOT) as bigint },
      data: { enabled: false },
    });
    try {
      for (const bot of [LATER_BOT, FIRST_BOT])
        await deliver({
          convId: 28,
          chatwootInboxId: INBOX_TWO,
          bot,
          messageId,
        });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect(
        (await appendsOf(messageId)).filter(
          (a) => a.agentId === agentOf.get(LATER_BOT),
        ),
      ).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: agentOf.get(LATER_BOT) as bigint },
        data: { enabled: true },
      });
    }
  });

  // The responder's own append of a message whose stored keeper is switched off since is filed under
  // the responder, as for any owner switched off.
  test("a responder's append is not filed under a stored keeper switched off since", async () => {
    await deliver({
      convId: 30,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: PRODUCTION_BOT,
      human: true,
      text: "oi",
    });
    const conv = await mirrorOf(30);
    const messageId = 95_030;
    const holding = agentOf.get(HOLDING_WATCHER_BOT) as bigint;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${holding})`,
    );
    await suDb.agent.update({
      where: { id: holding },
      data: { enabled: false },
    });
    try {
      await deliver({
        convId: 30,
        chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
        bot: PRODUCTION_BOT,
        human: true,
        text: "quero falar com alguém",
        messageId,
      });
      const appends = await appendsOf(messageId);
      expect(appends).toHaveLength(1);
      expect(appends[0]?.agentId).toBe(agentOf.get(PRODUCTION_BOT) as bigint);
    } finally {
      await suDb.agent.update({
        where: { id: holding },
        data: { enabled: true },
      });
    }
  });

  // A route that remembers only as the keeper does not remember for a keeper switched off since.
  test("a holding watcher's route does not remember for itself as a keeper switched off since", async () => {
    await deliver({
      convId: 31,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "oi",
    });
    const conv = await mirrorOf(31);
    const messageId = 95_031;
    const holding = agentOf.get(HOLDING_WATCHER_BOT) as bigint;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${holding})`,
    );
    await suDb.agent.update({
      where: { id: holding },
      data: { enabled: false },
    });
    try {
      await deliver({
        convId: 31,
        chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
        bot: HOLDING_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
        human: true,
        text: "quero falar com alguém",
        messageId,
      });
      expect(await appendsOf(messageId)).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: holding },
        data: { enabled: true },
      });
    }
  });

  // A watcher's bot holding the conversation leaves a customer's message to the production keeper on
  // another route on proof: it arms the durable fallback naming the keeper's bot, so a keeper whose
  // delivery never comes does not cost the message.
  test("a holding watcher's route that leaves the message to the keeper arms the fallback", async () => {
    await deliver({
      convId: 36,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "oi",
    });
    const conv = await mirrorOf(36);
    const messageId = 95_036;
    const production = agentOf.get(PRODUCTION_BOT) as bigint;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${production})`,
    );
    await deliver({
      convId: 36,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "quero falar com alguém",
      messageId,
    });
    expect(await appendsOf(messageId)).toEqual([]);
    expect(await fallbacksOf(messageId)).toEqual([
      { agentId: production, ownerBotId: PRODUCTION_BOT },
    ]);
  });

  // The holding route's delivery stays open until that fallback is queued: settled first, a
  // fallback that could not be queued leaves the customer's message in no memory and the row closed.
  test("a holding watcher's route keeps its row open until the keeper's fallback is queued", async () => {
    await deliver({
      convId: 38,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "oi",
    });
    const conv = await mirrorOf(38);
    const messageId = 95_038;
    const production = agentOf.get(PRODUCTION_BOT) as bigint;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${messageId}, ${production})`,
    );
    let rowId: bigint | null = null;
    const run = deliver({
      convId: 38,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "quero falar com alguém",
      messageId,
      failIngestArm: true,
      onRow: (id) => {
        rowId = id;
      },
    });
    await expect(run).rejects.toThrow("could not be armed");
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: rowId as unknown as bigint },
      select: { status: true, owesMemoryOnly: true },
    });
    expect(row.status).not.toBe("PROCESSED");
    expect(row.owesMemoryOnly).toBe(true);
  });

  // A colleague's reply on that route is left to the keeper the same way, on proof.
  test("a holding watcher's route arms the keeper's fallback for a colleague's reply too", async () => {
    await deliver({
      convId: 39,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "oi",
    });
    const conv = await mirrorOf(39);
    const replyId = 95_039;
    const production = agentOf.get(PRODUCTION_BOT) as bigint;
    await suDb.$executeRawUnsafe(
      `INSERT INTO message_keepers (tenant_id, conversation_id, message_id, agent_id) VALUES (${tenantId}, ${conv.id}, ${replyId}, ${production})`,
    );
    await deliver({
      convId: 39,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      attendant: true,
      text: "Oi, aqui é a Ana, já te ajudo.",
      messageId: replyId,
    });
    expect(await appendsOf(replyId)).toEqual([]);
    expect(await fallbacksOf(replyId)).toEqual([
      { agentId: production, ownerBotId: PRODUCTION_BOT },
    ]);
  });

  // A later turn opening media nobody read: a message keeps its keeper's settings there too. The deaf
  // keeper's message stays unread under the hearing turn agent, and a message nobody elected a keeper
  // for is read with the turn's own.
  test("a turn's media fill reads each message with its stored keeper's settings", async () => {
    const inboxRow = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_DEAF_FIRST },
      select: { id: true },
    });
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 34,
        inboxId: inboxRow.id,
        status: "open",
        threadId: `${tenantId}:${instanceId}:34`,
        lastEventAt: new Date(),
      },
      select: { id: true },
    });
    const deafId = agentOf.get(DEAF_BOT) as bigint;
    const hearingId = agentOf.get(HEARING_BOT) as bigint;
    const hearing = await suDb.agent.findUniqueOrThrow({
      where: { id: hearingId },
      select: { settings: true },
    });
    await suDb.messageKeeper.create({
      data: {
        tenantId,
        conversationId: conv.id,
        messageId: 96_034,
        agentId: deafId,
      },
    });
    const rows = parseChatwootMessages({
      payload: [96_034, 96_035].map((id) => ({
        id,
        content: "",
        message_type: 0,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
        sender: { id: 734, name: "Cliente", type: "contact" },
        attachments: [
          {
            id: id * 10 + 1,
            file_type: "audio",
            data_url: `${CW_BASE}/rails/active_storage/blobs/a${id}.ogg`,
          },
          {
            id: id * 10 + 2,
            file_type: "file",
            data_url: `${CW_BASE}/rails/active_storage/blobs/q${id}.pdf`,
          },
        ],
      })),
    });
    const fill = {
      mode: "all" as const,
      turnId: crypto.randomUUID(),
      convDbId: conv.id,
      agentId: hearingId,
      inboxDbId: inboxRow.id,
      threadId: `${tenantId}:${instanceId}:34`,
    };
    const deps = {
      makeClient: stubClient() as never,
      sttFetch,
      visionFetch,
    };
    await fillMissingVisuals({
      tenantId,
      instanceId,
      conversationId: 34,
      settings: hearing.settings,
      messages: rows,
      pending: rows,
      fill,
      base: appDb,
      deps,
    });
    await fillMissingAudio({
      tenantId,
      instanceId,
      conversationId: 34,
      settings: hearing.settings,
      pending: rows,
      fill,
      base: appDb,
      deps,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
    expect(rows.map((r) => r.transcribedText)).toEqual([null, TRANSCRIPT]);
  });

  // A keeper other than the turn's agent, with its own gate on, reads in a fill only on a yes its gate
  // gave: the turn asked the turn agent's gate, never the keeper's.
  test("a turn's media fill leaves a gated keeper's message unread without the keeper's own yes", async () => {
    const inboxRow = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_DEAF_FIRST },
      select: { id: true },
    });
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 37,
        inboxId: inboxRow.id,
        status: "open",
        threadId: `${tenantId}:${instanceId}:37`,
        lastEventAt: new Date(),
      },
      select: { id: true },
    });
    const hearingId = agentOf.get(HEARING_BOT) as bigint;
    const hearing = await suDb.agent.findUniqueOrThrow({
      where: { id: hearingId },
      select: { settings: true },
    });
    await suDb.messageKeeper.create({
      data: {
        tenantId,
        conversationId: conv.id,
        messageId: 96_037,
        agentId: agentOf.get(PICKY_BOT) as bigint,
      },
    });
    const rows = parseChatwootMessages({
      payload: [
        {
          id: 96_037,
          content: "",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
          sender: { id: 737, name: "Cliente", type: "contact" },
          attachments: [
            {
              id: 960_371,
              file_type: "audio",
              data_url: `${CW_BASE}/rails/active_storage/blobs/a96037.ogg`,
            },
            {
              id: 960_372,
              file_type: "file",
              data_url: `${CW_BASE}/rails/active_storage/blobs/q96037.pdf`,
            },
          ],
        },
      ],
    });
    const fill = {
      mode: "all" as const,
      turnId: crypto.randomUUID(),
      convDbId: conv.id,
      agentId: hearingId,
      inboxDbId: inboxRow.id,
      threadId: `${tenantId}:${instanceId}:37`,
    };
    const deps = { makeClient: stubClient() as never, sttFetch, visionFetch };
    await fillMissingVisuals({
      tenantId,
      instanceId,
      conversationId: 37,
      settings: hearing.settings,
      messages: rows,
      pending: rows,
      fill,
      base: appDb,
      deps,
    });
    await fillMissingAudio({
      tenantId,
      instanceId,
      conversationId: 37,
      settings: hearing.settings,
      pending: rows,
      fill,
      base: appDb,
      deps,
    });
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  // A later turn's fill asks the reader's gate now: a yes remembered from the delivery that asked it is
  // not taken, for another keeper or for the turn's own agent, and the gate's answer decides.
  test.each([
    [
      "a watching keeper other than the turn's agent",
      40,
      "watcher",
      false,
      false,
    ],
    [
      "a watching keeper other than the turn's agent",
      42,
      "watcher",
      false,
      true,
    ],
    ["the turn's own agent, watching", 43, "watcher", true, false],
    ["the turn's own agent, watching", 44, "watcher", true, true],
    ["the turn's own agent, answering", 45, "responder", true, false],
    ["the turn's own agent, answering", 46, "responder", true, true],
  ] as const)(
    "a turn's media fill asks the gate of %s now (conv %d)",
    async (_who, convId, kind, sameAgent, allow) => {
      const inboxRow = await suDb.inbox.findFirstOrThrow({
        where: { tenantId, chatwootInboxId: INBOX_DEAF_FIRST },
        select: { id: true },
      });
      const contact = await suDb.contact.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootContactId: 7_000 + convId,
          name: "Cliente",
          phone: `+55119990${convId}`,
        },
        select: { id: true },
      });
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          inboxId: inboxRow.id,
          contactId: contact.id,
          status: "open",
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastEventAt: new Date(),
        },
        select: { id: true },
      });
      const messageId = 96_000 + convId;
      const guarded = agentOf.get(
        kind === "watcher" ? GUARDED_WATCHER_BOT : GUARDED_RESPONDER_BOT,
      ) as bigint;
      const guardedRow = await suDb.agent.findUniqueOrThrow({
        where: { id: guarded },
        select: { settings: true },
      });
      const turnId = sameAgent ? guarded : (agentOf.get(HEARING_BOT) as bigint);
      const turn = await suDb.agent.findUniqueOrThrow({
        where: { id: turnId },
        select: { settings: true },
      });
      await suDb.messageKeeper.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId,
          agentId: guarded,
        },
      });
      // The yes the delivery that asked it left behind, under both of the gate's memories.
      const key = mediaAdmissionKey(tenantId, instanceId, messageId, guarded);
      rememberMediaAdmission(key);
      rememberWatcherAdmission(
        `${key}:watcher`,
        { askedAt: Date.now(), endpointAsked: true },
        guardedRow.settings,
        { tenantId, instanceId, conversationId: convId, agentId: guarded },
      );
      let asked = 0;
      const contactAuthFetch = (async () => {
        asked += 1;
        return new Response(JSON.stringify({ authorized: allow }), {
          status: 200,
        });
      }) as unknown as typeof fetch;
      const rows = parseChatwootMessages({
        payload: [
          {
            id: messageId,
            content: "",
            message_type: 0,
            private: false,
            created_at: Math.floor(Date.now() / 1000),
            sender: { id: 700 + convId, name: "Cliente", type: "contact" },
            attachments: [
              {
                id: messageId * 10 + 1,
                file_type: "audio",
                data_url: `${CW_BASE}/rails/active_storage/blobs/a${messageId}.ogg`,
              },
              {
                id: messageId * 10 + 2,
                file_type: "file",
                data_url: `${CW_BASE}/rails/active_storage/blobs/q${messageId}.pdf`,
              },
            ],
          },
        ],
      });
      const fill = {
        mode: "all" as const,
        turnId: crypto.randomUUID(),
        convDbId: conv.id,
        agentId: turnId,
        inboxDbId: inboxRow.id,
        threadId: `${tenantId}:${instanceId}:${convId}`,
      };
      const deps = {
        makeClient: stubClient() as never,
        sttFetch,
        visionFetch,
        contactAuthFetch,
      };
      const gateMemo = new Map<string, Promise<boolean>>();
      await fillMissingVisuals({
        tenantId,
        instanceId,
        conversationId: convId,
        settings: turn.settings,
        messages: rows,
        pending: rows,
        fill,
        base: appDb,
        deps,
        gateMemo,
      });
      await fillMissingAudio({
        tenantId,
        instanceId,
        conversationId: convId,
        settings: turn.settings,
        pending: rows,
        fill,
        base: appDb,
        deps,
        gateMemo,
      });
      // Asked once for both fills.
      expect(asked).toBe(1);
      expect(providers).toEqual(
        allow ? { stt: 1, vision: 1 } : { stt: 0, vision: 0 },
      );
    },
  );

  // With no inbox to name, the gate cannot be asked, and the gated reader opens nothing.
  test("a turn's media fill with no inbox leaves a gated reader's media unread", async () => {
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 47,
        status: "open",
        threadId: `${tenantId}:${instanceId}:47`,
        lastEventAt: new Date(),
      },
      select: { id: true },
    });
    const responder = agentOf.get(GUARDED_RESPONDER_BOT) as bigint;
    const row = await suDb.agent.findUniqueOrThrow({
      where: { id: responder },
      select: { settings: true },
    });
    rememberMediaAdmission(
      mediaAdmissionKey(tenantId, instanceId, 96_047, responder),
    );
    const rows = parseChatwootMessages({
      payload: [
        {
          id: 96_047,
          content: "",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
          sender: { id: 747, name: "Cliente", type: "contact" },
          attachments: [
            {
              id: 960_471,
              file_type: "audio",
              data_url: `${CW_BASE}/rails/active_storage/blobs/a96047.ogg`,
            },
          ],
        },
      ],
    });
    await fillMissingAudio({
      tenantId,
      instanceId,
      conversationId: 47,
      settings: row.settings,
      pending: rows,
      fill: {
        turnId: crypto.randomUUID(),
        convDbId: conv.id,
        agentId: responder,
        inboxDbId: null,
        threadId: `${tenantId}:${instanceId}:47`,
      },
      base: appDb,
      deps: { makeClient: stubClient() as never, sttFetch, visionFetch },
    });
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  // A fill asks a gate it already found on: an inbox or a reader gone by the time the gate is asked is
  // no verdict, so the file stays unread.
  test.each([
    ["inbox", 1999, false],
    ["reader", INBOX_GATED, true],
  ] as const)(
    "asking the gate now with the %s gone leaves the media unread",
    async (_gone, chatwootInboxId, readerGone) => {
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: readerGone ? 49 : 48,
          status: "open",
          threadId: `${tenantId}:${instanceId}:${readerGone ? 49 : 48}`,
          lastEventAt: new Date(),
        },
        select: { id: true },
      });
      const responder = agentOf.get(GUARDED_RESPONDER_BOT) as bigint;
      let asked = 0;
      const allowed = await mediaGateNow({
        tenantId,
        instanceId,
        conversationId: readerGone ? 49 : 48,
        chatwootInboxId,
        conversationRowId: conv.id,
        inboxRowId: null,
        messageId: readerGone ? 96_049 : 96_048,
        text: null,
        agentId: readerGone ? 987_654_321n : responder,
        base: appDb,
        deps: {
          makeClient: stubClient() as never,
          contactAuthFetch: (async () => {
            asked++;
            return new Response(JSON.stringify({ allowed: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as unknown as typeof fetch,
        },
      });
      expect(allowed).toBe(false);
      expect(asked).toBe(0);
    },
  );

  // The arrival pass loads the reader's settings before it asks the gate: an inbox gone in between is
  // no verdict either, so the gated reader's file stays unread.
  test("the arrival pass with the inbox gone leaves a gated reader's media unread", async () => {
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 51,
        status: "open",
        threadId: `${tenantId}:${instanceId}:51`,
        lastEventAt: new Date(),
      },
      select: { id: true },
    });
    const responder = agentOf.get(GUARDED_RESPONDER_BOT) as bigint;
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 96_051,
      content: "",
      message_type: "incoming",
      private: false,
      sender: { id: 751, name: "Cliente", type: "contact" },
      attachments: [
        {
          id: 960_511,
          file_type: "audio",
          data_url: `${CW_BASE}/rails/active_storage/blobs/a96051.ogg`,
        },
      ],
      conversation: {
        id: 51,
        inbox_id: 1999,
        status: "pending",
        group_type: "individual",
        labels: [],
        contact_inbox: { id: 195_051 },
        meta: { sender: { id: 751, name: "Cliente", identifier: "cmr-51" } },
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    let asked = 0;
    await runEagerMedia(tenantId, instanceId, n, appDb, {
      conversationId: conv.id,
      agentId: responder,
      inboxId: null,
      chatwootInboxId: 1999,
      deliveryRowId: null,
      admission: "unverified",
      deps: {
        makeClient: stubClient() as never,
        sttFetch,
        visionFetch,
        contactAuthFetch: (async () => {
          asked++;
          return new Response(JSON.stringify({ allowed: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      },
    });
    expect(asked).toBe(0);
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  // Whether the reply waits for a late voice note is asked of who would open it: the hearing keeper's
  // note is worth waiting for under a deaf turn agent.
  test("a burst waits for a late voice note its keeper would read, whatever the turn agent reads", async () => {
    const inboxRow = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_DEAF_FIRST },
      select: { id: true },
    });
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 41,
        inboxId: inboxRow.id,
        status: "open",
        threadId: `${tenantId}:${instanceId}:41`,
        lastEventAt: new Date(),
      },
      select: { id: true },
    });
    const deafId = agentOf.get(DEAF_BOT) as bigint;
    const deaf = await suDb.agent.findUniqueOrThrow({
      where: { id: deafId },
      select: { settings: true },
    });
    await suDb.messageKeeper.create({
      data: {
        tenantId,
        conversationId: conv.id,
        messageId: 96_041,
        agentId: agentOf.get(HEARING_BOT) as bigint,
      },
    });
    stashMediaAnnotation(
      { tenantId, instanceId, messageId: 96_041 },
      { transcriptionUnavailable: true },
    );
    const page = {
      payload: [
        {
          id: 96_041,
          content: "",
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
          sender: { id: 741, name: "Cliente", type: "contact" },
          attachments: [
            {
              id: 960_411,
              file_type: "audio",
              data_url: `${CW_BASE}/rails/active_storage/blobs/a96041.ogg`,
            },
          ],
        },
      ],
    };
    const client = {
      getMessages: async () => page,
    } as unknown as ChatwootClient;
    const burst = await selectAnswerableBurst(
      {
        tenantId,
        instanceId,
        conversationId: 41,
        convDbId: conv.id,
        selectPending: async (messages) =>
          messages.filter((m) => m.messageType === "incoming"),
        settings: deaf.settings,
        label: "test",
        // The media wait is over: nothing is opened here, only whether to wait is asked.
        mediaWaitUntil: Date.now() - 1,
        fillMedia: {
          mode: "untried",
          turnId: crypto.randomUUID(),
          convDbId: conv.id,
          agentId: deafId,
          inboxDbId: inboxRow.id,
          threadId: `${tenantId}:${instanceId}:41`,
        },
      },
      appDb,
      { makeClient: (async () => client) as never },
    );
    expect(burst?.mediaPending).toBe(true);
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  // An empty election is not stored: the inactive test responder's route elects nobody first, and
  // the observer delivering inside its attach window is then elected and reads.
  test("an empty election on the responder's route does not keep the attaching observer from reading", async () => {
    const messageId = await deliver({
      convId: 32,
      chatwootInboxId: INBOX_ATTACHING,
      bot: TESTER_BOT,
      human: true,
    });
    expect(providers).toEqual({ stt: 0, vision: 0 });
    await deliver({
      convId: 32,
      chatwootInboxId: INBOX_ATTACHING,
      bot: ATTACHING_BOT,
      human: true,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1 });
  });

  // A keeper read that fails once is asked again before the delivery gives up: on a late media update
  // the delivery is the only one carrying the file, and the sweep cannot replay it.
  test("a keeper read that fails once is asked again, and the media is read", async () => {
    const real = mediaReaderModule.messageKeeper;
    const spy = spyOn(mediaReaderModule, "messageKeeper")
      .mockImplementationOnce(() => Promise.reject(new Error("pool timeout")))
      .mockImplementation(real);
    try {
      await deliver({
        convId: 29,
        chatwootInboxId: INBOX_TWO,
        bot: FIRST_BOT,
        human: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(providers).toEqual({ stt: 1, vision: 1 });
  });

  // THE KEEPER'S GATE DECIDES ITS MEDIA WHEREVER IT IS ASKED: a watcher keeping the message on its
  // bot's path (beside a test responder never activated) refuses a creation that carries no media, and
  // the refusal goes on the conversation, so the voice note that follows on the update is not read.
  test("a holding watcher's refusal of a creation without media goes on the conversation", async () => {
    const messageId = await deliver({
      convId: 23,
      chatwootInboxId: INBOX_HELD_PICKY,
      bot: HELD_PICKY_BOT,
      heldByBot: HELD_PICKY_BOT,
      text: "segue o áudio",
    });
    expect((await mirrorOf(23)).mediaRefusedThroughMessageId).toBe(
      BigInt(messageId),
    );
    expect(providers).toEqual({ stt: 0, vision: 0 });
  });

  // A ROUTE THAT LEAVES THE MESSAGE TO THE KEEPER SETTLES ONLY ITS OWN DELIVERY: the keeper's row,
  // claimed and not yet closed, is what the sweep retries if its append fails.
  test("a watcher's bot holding the conversation beside a production keeper leaves the keeper's row open", async () => {
    const messageId = 95_024;
    await deliver({
      convId: 24,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "oi",
      messageId: messageId - 1,
    });
    const keeperRow = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `cmr-${process.pid}-24-keeper`,
        event: "message_created",
        status: "PROCESSING",
        conversationId: 24,
        inboundMessageId: messageId,
        routeAgentBotId: PRODUCTION_BOT,
        routeObserved: false,
        claimedAt: new Date(),
      },
      select: { id: true },
    });
    await deliver({
      convId: 24,
      chatwootInboxId: INBOX_HELD_BESIDE_PRODUCTION,
      bot: HOLDING_WATCHER_BOT,
      heldByBot: HOLDING_WATCHER_BOT,
      human: true,
      text: "quero falar com alguém",
      messageId,
    });
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: keeperRow.id },
          select: { status: true },
        })
      ).status,
    ).toBe("PROCESSING");
    expect(await appendsOf(messageId)).toEqual([]);
  });
});
