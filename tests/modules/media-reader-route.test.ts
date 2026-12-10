import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { fallbackHandler } from "@/graph/ingest-job";
import { clearMediaAnnotations } from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { LEDGER_READ_HORIZON_MS } from "@/modules/chatwoot/ledger-retention";
import { mediaReaderFor } from "@/modules/chatwoot/media-reader";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { inboxWatchers } from "@/modules/chatwoot/watchers";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { recordWatcherMediaRefusal } from "@/modules/contact-auth/media-refusal";
import * as contactAuthService from "@/modules/contact-auth/service";
import {
  clearContactAuthState,
  mediaAdmissionKey,
  mediaAlreadyAdmitted,
  rememberMediaAdmission,
} from "@/modules/contact-auth/state";
import { fillMissingAudio } from "@/modules/debounce/handler";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// A customer's media is read by the inbox's reader on its own route and on no other (docs/stt.md,
// "Who reads a message's media"). Driven through the real receiver on each route, counted at the
// injected provider fetches, attributed by the `stt`/`vision` lines' agent.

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
const TRANSCRIPT = "SENTINELA-AUDIO-ROTA";
const DESCRIPTION = "SENTINELA-DOC-ROTA";
// A production responder and one observer.
const INBOX_PROD = 2001;
const PROD_BOT = 201;
const PROD_WATCHER_BOT = 202;
// Observers only: the one attached first has the HIGHER agent id, so attach order and agent order
// name different agents.
const INBOX_WATCHED = 2002;
const FIRST_ATTACHED_BOT = 203;
const SECOND_ATTACHED_BOT = 204;
// A test responder and one observer.
const INBOX_TEST = 2003;
const TESTER_BOT = 205;
const TEST_WATCHER_BOT = 206;
// Observers only: the reader's gate takes groups only, the second watcher's takes everyone.
const INBOX_PICKY_READER = 2004;
const PICKY_READER_BOT = 207;
const OPEN_WATCHER_BOT = 208;
// A production responder without a gate, and an observer whose gate takes groups only.
const INBOX_PICKY_WATCHER = 2005;
const PLAIN_PROD_BOT = 209;
const PICKY_WATCHER_BOT = 210;
// A test responder that does not answer, and two observers: the one attached first has the HIGHER
// agent id.
const INBOX_TEST_TWO = 2006;
const TESTER_TWO_BOT = 211;
const MEMORY_SECOND_BOT = 212;
const MEMORY_FIRST_BOT = 213;
// One observer, still inside its attach window (no confirmed row).
const INBOX_ATTACHING = 2007;
const ATTACHING_BOT = 214;
// A test responder whose gate takes groups only, and an observer that takes everyone.
const INBOX_TEST_PICKY = 2008;
const PICKY_TESTER_BOT = 215;
const TEST_PICKY_WATCHER_BOT = 216;
// A production responder whose bot is gone, and an observer.
const INBOX_NO_ROUTE = 2009;
const ROUTELESS_BOT = 218;
const ROUTED_WATCHER_BOT = 217;
// The first observer attached has lost its bot; the second still receives traffic.
const INBOX_LOST_FIRST = 2010;
const LOST_FIRST_BOT = 219;
const LIVE_SECOND_BOT = 220;
// A test responder in a channel redirect episode: this inbox is its widget half.
const INBOX_REDIRECT = 2011;
const REDIRECT_TESTER_BOT = 221;
const REDIRECT_WATCHER_BOT = 222;
// A switched-off responder with two watchers, the first one's bot holding the conversation.
const INBOX_HELD_WATCHER = 2013;
const OFF_RESPONDER_BOT = 223;
const HOLDING_WATCHER_BOT = 224;
const FREE_WATCHER_BOT = 225;
// A production responder bound after the message was emitted, beside an observer that got it.
const INBOX_LATE_BIND = 2014;
const LATE_RESPONDER_BOT = 226;
const LATE_WATCHER_BOT = 227;
// A test responder with no observer.
const INBOX_TEST_ALONE = 2015;
const TESTER_ALONE_BOT = 228;
const INBOX_PICKY_PROD = 2016;
const PICKY_PROD_BOT = 229;
const INBOX_TEST_OPEN = 2017;
const OPEN_TESTER_BOT = 230;
const OPEN_TEST_WATCHER_BOT = 231;
// A switched-off responder with no watcher: the inbox has no reader at all.
const INBOX_OFF_ALONE = 2018;
const OFF_ALONE_BOT = 232;
const GROUPS_ONLY = {
  contactAuth: {
    enabled: true,
    rule: { kind: "conversation_type", type: "group" },
  },
};
const INDIVIDUALS_ONLY = {
  contactAuth: {
    enabled: true,
    rule: { kind: "conversation_type", type: "individual" },
  },
};

let tenantId = 0n;
let vaultKeyId = 0n;
const inboxRow = new Map<number, bigint>();
let instanceId = 0n;
const agentOf = new Map<number, bigint>();
const providers = { stt: 0, vision: 0 };

// Asked at every provider call, for a test that checks what was already durable by then.
let onProvider: (() => Promise<void>) | null = null;
const sttFetch = (async () => {
  providers.stt += 1;
  await onProvider?.();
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

// The STT write-backs the stub Chatwoot received, which the fork re-fires as a `message_updated`.
const writeBacks: { messageId: number; words: string | null }[] = [];

function stubClient() {
  const client = {
    downloadAttachment: async (url: string) => ({
      bytes: new ArrayBuffer(64),
      contentType: url.endsWith(".ogg") ? "audio/ogg" : "application/pdf",
    }),
    updateAttachmentMeta: async (
      _conv: number,
      messageId: number,
      _attachmentId: number,
      meta: { transcribed_text?: string },
    ) => {
      writeBacks.push({ messageId, words: meta.transcribed_text ?? null });
      return {};
    },
    sendMessage: async () => ({}),
    sendPrivateNote: async () => ({}),
    toggleStatus: async () => ({}),
    assignTeam: async () => ({}),
    toggleTyping: async () => ({}),
    getMessages: async () => ({ payload: [] }),
  } as unknown as ChatwootClient;
  return async () => client;
}

// A base whose reader election cannot be read: the inbox read that loads the watchers throws.
function electionDownBase(): PrismaClient {
  return appDb.$extends({
    query: {
      inbox: {
        async findUnique({ args, query }) {
          if (
            (args.select as { observers?: unknown } | undefined)?.observers !==
            undefined
          )
            throw new Error("injected: election unreadable");
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}

// A base whose conversation refusal mark cannot be read: the one-column read of it throws.
function markDownBase(): PrismaClient {
  return appDb.$extends({
    query: {
      conversation: {
        async findUnique({ args, query }) {
          const select = args.select as Record<string, unknown> | undefined;
          if (
            select?.mediaRefusedThroughMessageId !== undefined &&
            Object.keys(select).length === 1
          )
            throw new Error("injected: mark unreadable");
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}

// A base that counts the writes of the memory-only duty, failing the first `failFirst` of them.
function dutyWritesBase(failFirst = 0): {
  base: PrismaClient;
  writes: () => number;
} {
  let writes = 0;
  const base = appDb.$extends({
    query: {
      chatwootWebhookDelivery: {
        async updateMany({ args, query }) {
          if (
            (args.data as { owesMemoryOnly?: unknown }).owesMemoryOnly === true
          ) {
            writes += 1;
            if (writes <= failFirst)
              throw new Error("injected: duty write failed");
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
  return { base, writes: () => writes };
}

let seq = 0;
let stamp = Math.floor(Date.now() / 1000);
// One message with a voice note and a PDF, delivered on `bot`'s route. A customer's by default,
// held by a person when `human` (the bot's answer path is not reached), or an attendant's reply.
// Whether the update's row of this conversation went to the recovery: DEAD, with its job armed.
async function recoveryArmedFor(convId: number): Promise<boolean> {
  const rows = await suDb.chatwootWebhookDelivery.findMany({
    where: { tenantId, conversationId: convId, event: "message_updated" },
    select: { id: true, status: true },
  });
  const jobs = await suDb.schedulerJob.findMany({
    where: { tenantId, kind: "DELIVERY_RECOVERY" },
    select: { payload: true },
  });
  const armed = new Set(
    jobs.map((j) =>
      String((j.payload as { deliveryRowId?: string }).deliveryRowId),
    ),
  );
  return rows.some((r) => r.status === "DEAD" && armed.has(String(r.id)));
}

async function deliver(p: {
  convId: number;
  chatwootInboxId: number;
  bot: number;
  messageId?: number;
  human?: boolean;
  attendant?: boolean;
  // A template a person sent from the composer (an attendant's message of type `template`).
  template?: boolean;
  heldByBot?: number;
  senderId?: number;
  text?: string;
  at?: Date;
  emittedAt?: Date;
  event?: "message_updated";
  // A replay owed only to memory (no turn).
  owesMemoryOnly?: boolean;
  base?: PrismaClient;
  sleep?: (ms: number) => Promise<void>;
  // The ledger facts the receiver stamps on the row (conversation, message, route), which the
  // settlement matches by.
  ledger?: boolean;
  // A thread memory shared across deliveries (the turn's input and the appends land in it).
  checkpointer?: MemorySaver;
  // Words the voice note already carries (read on an earlier pass).
  transcribed?: string;
  // The payload's status, where it differs from the one its assignee implies.
  status?: "pending" | "open";
  // A degraded payload with no `meta`, which says nothing about the assignee.
  noMeta?: boolean;
  // A recovery's handling of a late voice note it could not read, and what its reading made of it.
  lateMediaUndecided?: "hold";
  // The row's first actual reading already decided it owes the note.
  lateMediaOwed?: boolean;
  onLateMediaReading?: (reading: string) => void;
  // What the route's ingestion decided, as the recovery reads it (silence: nothing looked).
  onIngest?: (outcome: string) => void;
  // A recovery's row recorded as an update that arrived with its voice note unread.
  arrivedUnread?: boolean;
  // The voice note arrives with no url to fetch it from yet.
  noUrl?: boolean;
  // When the customer sent the message, as Chatwoot stamps it.
  sentAt?: Date;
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
    ...(p.sentAt ? { created_at: Math.floor(p.sentAt.getTime() / 1000) } : {}),
    content: p.text ?? "",
    message_type: p.template
      ? "template"
      : p.attendant
        ? "outgoing"
        : "incoming",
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
              ...(p.noUrl
                ? {}
                : {
                    data_url: `${CW_BASE}/rails/active_storage/blobs/a${messageId}.ogg`,
                  }),
              ...(p.transcribed === undefined
                ? {}
                : { transcribed_text: p.transcribed }),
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
      status: p.status ?? (p.human || p.attendant ? "open" : "pending"),
      group_type: "individual",
      labels: [],
      contact_inbox: { id: 195_000 + p.convId },
      meta: p.noMeta
        ? undefined
        : {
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
              identifier: `mrr-${p.convId}`,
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
      deliveryId: `mrr-${process.pid}-${p.convId}-${seq}`,
      event: p.event ?? "message_created",
      status: "PENDING",
      ...(p.at === undefined ? {} : { receivedAt: p.at }),
      ...(p.ledger
        ? {
            conversationId: p.convId,
            inboundMessageId: messageId,
            routeAgentBotId: p.bot,
          }
        : {}),
    },
    select: { id: true },
  });
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: p.bot,
    normalized: n,
    base: p.base ?? appDb,
    ...(p.owesMemoryOnly ? { owesMemoryOnly: true } : {}),
    ...(p.onIngest ? { onIngest: p.onIngest } : {}),
    ...(p.arrivedUnread ? { arrivedUnread: true } : {}),
    ...(p.lateMediaOwed ? { lateMediaOwed: true } : {}),
    ...(p.lateMediaUndecided
      ? {
          lateMediaUndecided: p.lateMediaUndecided,
          onLateMediaReading: p.onLateMediaReading,
        }
      : {}),
    deps: {
      makeClient: stubClient() as never,
      makeModel: () =>
        new FakeListChatModel({ responses: ["Recebido."] }) as never,
      checkpointer: p.checkpointer ?? new MemorySaver(),
      persistUsage: async () => {},
      sttFetch,
      visionFetch,
      ...(p.sleep ? { sleep: p.sleep } : {}),
    },
  });
  return messageId;
}

// The delayed appends (fallbacks) armed for one message, with the agent and the words of each.
async function fallbacksOf(messageId: number) {
  const rows = await suDb.schedulerJob.findMany({
    where: {
      tenantId,
      kind: "INGEST_FALLBACK",
      dedupeKey: { endsWith: `:${messageId}` },
    },
    select: { payload: true, payloadSecret: true },
  });
  return rows.map((r) => ({
    agentId: BigInt(String((r.payload as { agentId?: unknown }).agentId)),
    text: r.payloadSecret === null ? "" : decryptJson<string>(r.payloadSecret),
  }));
}

// The watcher's delayed append armed for one message, run now against `saver`, as the scheduler
// runs it when it comes due. False when none was armed.
async function runFallback(messageId: number, saver: MemorySaver) {
  const row = await suDb.schedulerJob.findFirst({
    where: {
      tenantId,
      kind: "INGEST_FALLBACK",
      dedupeKey: { endsWith: `:${messageId}` },
    },
    select: {
      id: true,
      kind: true,
      payload: true,
      payloadSecret: true,
      dedupeKey: true,
    },
  });
  if (row === null) return false;
  // Claimed, as the scheduler claims a due row: the append runs only under a live claim.
  const claimed = await suDb.schedulerJob.update({
    where: { id: row.id },
    data: { status: "CLAIMED", claimSeq: { increment: 1 } },
    select: { claimSeq: true },
  });
  await fallbackHandler(
    {
      id: row.id,
      tenantId,
      kind: row.kind,
      payload: row.payload as Record<string, unknown>,
      payloadSecret: row.payloadSecret,
      dedupeKey: row.dedupeKey,
      attempts: 0,
      claimSeq: claimed.claimSeq,
    },
    appDb,
    saver,
  );
  return true;
}

// The thread's human messages that name one customer message, by its turn input or an append.
async function threadCopies(
  saver: MemorySaver,
  convId: number,
  messageId: number,
) {
  const saved = await saver.get({
    configurable: {
      thread_id: contactInboxThreadId(tenantId, instanceId, 195_000 + convId),
    },
  });
  const messages =
    (saved?.channel_values as { messages?: BaseMessage[] } | undefined)
      ?.messages ?? [];
  return messages
    .filter(
      (m) =>
        m.getType() === "human" &&
        (String(m.id) === `ingest:${messageId}` ||
          String(m.id) === `turn:${messageId}`),
    )
    .map((m) => String(m.content));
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

// The contact gate's lines on a conversation: one per ask.
async function gateLines(convId: number) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true },
  });
  return flowLogRows(suDb, {
    where: { tenantId, conversationId: conv.id, stage: "contact_auth" },
    select: { id: true },
    orderBy: { id: "asc" },
  });
}

async function mirrorOf(convId: number) {
  return suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true, mediaRefusedThroughMessageId: true },
  });
}

// The memory appends armed for one message, each with the agent it is filed under and its words.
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

describe.skipIf(!dbUp)(
  "a customer's media, read on the reader's route only",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "MRR", slug: `mrr-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 52,
        baseUrl: CW_BASE,
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const key = await suDb.vaultEntry.create({
        data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
        select: { id: true },
      });
      vaultKeyId = key.id;
      const media = {
        stt: {
          enabled: true,
          provider: "openai",
          credentialRef: `vault:${key.id}`,
        },
        vision: {
          enabled: true,
          provider: "openai",
          credentialRef: `vault:${key.id}`,
        },
      };
      const mk = async (
        bot: number,
        mode: string,
        settings: Record<string, unknown> = {},
      ) => {
        const agent = await suDb.agent.create({
          data: {
            tenantId,
            name: `mrr-${bot}`,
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
              ...media,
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
            webhookRouteTokenHash: `mrr-route-${bot}-${process.pid}`,
            name: `mrr-${bot}`,
          },
        });
        agentOf.set(bot, agent.id);
        return agent.id;
      };
      const prod = await mk(PROD_BOT, "production");
      const prodWatcher = await mk(PROD_WATCHER_BOT, "monitoring");
      // Created first, so its agent id is lower, and attached second.
      const second = await mk(SECOND_ATTACHED_BOT, "monitoring");
      const first = await mk(FIRST_ATTACHED_BOT, "monitoring");
      const tester = await mk(TESTER_BOT, "test");
      const testWatcher = await mk(TEST_WATCHER_BOT, "monitoring");
      const pickyReader = await mk(PICKY_READER_BOT, "monitoring", GROUPS_ONLY);
      const openWatcher = await mk(OPEN_WATCHER_BOT, "monitoring");
      const plainProd = await mk(PLAIN_PROD_BOT, "production");
      const pickyWatcher = await mk(
        PICKY_WATCHER_BOT,
        "monitoring",
        GROUPS_ONLY,
      );
      const testerTwo = await mk(TESTER_TWO_BOT, "test");
      const memorySecond = await mk(MEMORY_SECOND_BOT, "monitoring");
      const memoryFirst = await mk(MEMORY_FIRST_BOT, "monitoring");
      const inbox = (chatwootInboxId: number, agentId?: bigint) =>
        suDb.inbox.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootInboxId,
            name: `mrr-${chatwootInboxId}`,
            ...(agentId ? { agentId } : {}),
          },
        });
      const prodInbox = await inbox(INBOX_PROD, prod);
      const watched = await inbox(INBOX_WATCHED);
      const tested = await inbox(INBOX_TEST, tester);
      const pickyReaderInbox = await inbox(INBOX_PICKY_READER);
      const pickyWatcherInbox = await inbox(INBOX_PICKY_WATCHER, plainProd);
      inboxRow.set(INBOX_PICKY_WATCHER, pickyWatcherInbox.id);
      const testTwoInbox = await inbox(INBOX_TEST_TWO, testerTwo);
      const attaching = await mk(ATTACHING_BOT, "monitoring");
      const attachingInbox = await inbox(INBOX_ATTACHING);
      const pickyTester = await mk(PICKY_TESTER_BOT, "test", GROUPS_ONLY);
      const testPickyWatcher = await mk(TEST_PICKY_WATCHER_BOT, "monitoring");
      const testPickyInbox = await inbox(INBOX_TEST_PICKY, pickyTester);
      await suDb.inboxObserver.create({
        data: {
          tenantId,
          inboxId: testPickyInbox.id,
          agentId: testPickyWatcher,
          attachedAt: new Date(0),
        },
      });
      const routeless = await mk(ROUTELESS_BOT, "production");
      await suDb.chatwootAgentBot.deleteMany({
        where: { tenantId, agentId: routeless },
      });
      const routedWatcher = await mk(ROUTED_WATCHER_BOT, "monitoring");
      const noRouteInbox = await inbox(INBOX_NO_ROUTE, routeless);
      await suDb.inboxObserver.create({
        data: {
          tenantId,
          inboxId: noRouteInbox.id,
          agentId: routedWatcher,
          attachedAt: new Date(0),
        },
      });
      inboxRow.set(INBOX_TEST, tested.id);
      const lostFirst = await mk(LOST_FIRST_BOT, "monitoring");
      await suDb.chatwootAgentBot.deleteMany({
        where: { tenantId, agentId: lostFirst },
      });
      const liveSecond = await mk(LIVE_SECOND_BOT, "monitoring");
      const lostFirstInbox = await inbox(INBOX_LOST_FIRST);
      inboxRow.set(INBOX_LOST_FIRST, lostFirstInbox.id);
      const redirectTester = await mk(REDIRECT_TESTER_BOT, "test", {
        channelRedirect: {
          enabled: true,
          entryInboxId: INBOX_REDIRECT + 1,
          widgetInboxId: INBOX_REDIRECT,
        },
      });
      const redirectWatcher = await mk(REDIRECT_WATCHER_BOT, "monitoring");
      const redirectInbox = await inbox(INBOX_REDIRECT, redirectTester);
      inboxRow.set(INBOX_REDIRECT, redirectInbox.id);
      const offResponder = await mk(OFF_RESPONDER_BOT, "production");
      await suDb.agent.update({
        where: { id: offResponder },
        data: { enabled: false },
      });
      const holdingWatcher = await mk(HOLDING_WATCHER_BOT, "monitoring");
      const freeWatcher = await mk(FREE_WATCHER_BOT, "monitoring");
      const heldWatcherInbox = await inbox(INBOX_HELD_WATCHER, offResponder);
      inboxRow.set(INBOX_HELD_WATCHER, heldWatcherInbox.id);
      const offAlone = await mk(OFF_ALONE_BOT, "production");
      await suDb.agent.update({
        where: { id: offAlone },
        data: { enabled: false },
      });
      await inbox(INBOX_OFF_ALONE, offAlone);
      const testerAlone = await mk(TESTER_ALONE_BOT, "test");
      await inbox(INBOX_TEST_ALONE, testerAlone);
      const pickyProd = await mk(PICKY_PROD_BOT, "production", GROUPS_ONLY);
      await inbox(INBOX_PICKY_PROD, pickyProd);
      const openTester = await mk(OPEN_TESTER_BOT, "test", INDIVIDUALS_ONLY);
      const openTestWatcher = await mk(OPEN_TEST_WATCHER_BOT, "monitoring");
      const testOpenInbox = await inbox(INBOX_TEST_OPEN, openTester);
      const lateResponder = await mk(LATE_RESPONDER_BOT, "production");
      const lateWatcher = await mk(LATE_WATCHER_BOT, "monitoring");
      const lateBindInbox = await inbox(INBOX_LATE_BIND, lateResponder);
      await suDb.inbox.update({
        where: { id: lateBindInbox.id },
        data: { responderBoundAt: new Date() },
      });
      await suDb.inboxObserver.create({
        data: {
          tenantId,
          inboxId: attachingInbox.id,
          agentId: attaching,
          attachedAt: null,
        },
      });
      // In the order attached (`InboxObserver.id`), one row at a time.
      for (const [inboxId, agentId] of [
        [prodInbox.id, prodWatcher],
        [watched.id, first],
        [watched.id, second],
        [tested.id, testWatcher],
        [pickyReaderInbox.id, pickyReader],
        [pickyReaderInbox.id, openWatcher],
        [pickyWatcherInbox.id, pickyWatcher],
        [testTwoInbox.id, memoryFirst],
        [testTwoInbox.id, memorySecond],
        [lostFirstInbox.id, lostFirst],
        [lostFirstInbox.id, liveSecond],
        [redirectInbox.id, redirectWatcher],
        [heldWatcherInbox.id, holdingWatcher],
        [heldWatcherInbox.id, freeWatcher],
        [lateBindInbox.id, lateWatcher],
        [testOpenInbox.id, openTestWatcher],
      ] as const) {
        await suDb.inboxObserver.create({
          data: { tenantId, inboxId, agentId, attachedAt: new Date(0) },
        });
      }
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
          .$executeRawUnsafe(
            `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
          )
          .catch(() => {});
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    // Beside a production responder the responder reads; the observer's route reads nothing.
    test("the responder reads on its route, and the observer's route reads nothing", async () => {
      const messageId = await deliver({
        convId: 1,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_WATCHER_BOT,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      await deliver({
        convId: 1,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        messageId,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(1))
        expect(l.agentId).toBe(agentOf.get(PROD_BOT) as bigint);
    });

    // Observers only: the first attached reads, in both delivery orders.
    test.each(["reader first", "reader last"] as const)(
      "the first observer attached reads, whatever arrives first (%s)",
      async (order) => {
        const convId = order === "reader first" ? 2 : 3;
        const routes =
          order === "reader first"
            ? [FIRST_ATTACHED_BOT, SECOND_ATTACHED_BOT]
            : [SECOND_ATTACHED_BOT, FIRST_ATTACHED_BOT];
        let messageId: number | undefined;
        for (const bot of routes)
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_WATCHED,
            bot,
            human: true,
            messageId,
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(FIRST_ATTACHED_BOT) as bigint);
      },
    );

    // Beside a responder that does not remember, the reader is also the one the message is filed
    // under, whatever route arrives first.
    test.each(["reader first", "reader last"] as const)(
      "the reader is the one that remembers, with what it read (%s)",
      async (order) => {
        const convId = order === "reader first" ? 9 : 10;
        const routes =
          order === "reader first"
            ? [MEMORY_FIRST_BOT, MEMORY_SECOND_BOT]
            : [MEMORY_SECOND_BOT, MEMORY_FIRST_BOT];
        let messageId: number | undefined;
        for (const bot of routes)
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST_TWO,
            bot,
            human: true,
            messageId,
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(MEMORY_FIRST_BOT) as bigint);
        const appends = await appendsOf(messageId as number);
        expect(appends.map((a) => a.agentId)).toEqual([
          agentOf.get(MEMORY_FIRST_BOT) as bigint,
        ]);
        expect(appends[0]?.text).toContain(TRANSCRIPT);
      },
    );

    // A test responder outside a conversation /teste activated does not answer, so the first observer
    // reads, the attendant's media too.
    test("outside an activated conversation the observer reads, not the test responder", async () => {
      const messageId = await deliver({
        convId: 4,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
      });
      await deliver({
        convId: 4,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        messageId,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      await deliver({
        convId: 4,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        attendant: true,
      });
      for (const l of await readingLines(4))
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // A live attendant reply is read by the reader its own payload implies: the mirror still says the
    // test bot holds the activated conversation (message events do not move it), the payload names a
    // person, so the observer reads it.
    test("an attendant's reply is read by the reader its payload's holder implies", async () => {
      await deliver({
        convId: 85,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 85 },
        data: {
          testActivatedAt: new Date(),
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: TESTER_BOT,
        },
      });
      providers.stt = 0;
      providers.vision = 0;
      await deliver({
        convId: 85,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        attendant: true,
      });
      const lines = await readingLines(85);
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines)
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // A template a person sends from the composer resolves no runtime, and is elected with the
    // same live evidence as any attendant reply.
    test("a person's template is read by the reader its payload's holder implies", async () => {
      await deliver({
        convId: 86,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 86 },
        data: {
          testActivatedAt: new Date(),
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: TESTER_BOT,
        },
      });
      providers.stt = 0;
      providers.vision = 0;
      await deliver({
        convId: 86,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        attendant: true,
        template: true,
      });
      const lines = await readingLines(86);
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines)
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // A refusal the reader recorded for itself keeps an attendant's media unread too, as the
    // conversation's mark does.
    test("an attendant's media the reader refused for itself is not read", async () => {
      await deliver({
        convId: 71,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      const conv = await mirrorOf(71);
      recordWatcherMediaRefusal(
        tenantId,
        conv.id,
        agentOf.get(TEST_WATCHER_BOT) as bigint,
        9_999_999,
      );
      providers.stt = 0;
      providers.vision = 0;
      await deliver({
        convId: 71,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        attendant: true,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    // A replay owed only to memory on the test responder's route reads nothing where it does not
    // answer: the observer is the reader.
    test("a memory-only replay on a test responder's route outside an activation reads nothing", async () => {
      await deliver({
        convId: 12,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        owesMemoryOnly: true,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    test("inside an activated conversation the test responder reads, and the observer's route reads nothing", async () => {
      await deliver({
        convId: 5,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 5 },
        data: { testActivatedAt: new Date() },
      });
      await clearFlowLog(suDb, { tenantId });
      providers.stt = 0;
      providers.vision = 0;
      const messageId = await deliver({
        convId: 5,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      await deliver({
        convId: 5,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        messageId,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(5))
        expect(l.agentId).toBe(agentOf.get(TESTER_BOT) as bigint);
    });

    // The test responder's turn reads the message and writes it to the thread with what it read: the
    // observer's route appends nothing, in either order, so no copy of the message reaches the memory
    // unread.
    test.each(["responder first", "observer first"] as const)(
      "inside an activated conversation the observer's route leaves the message to the reader's turn (%s)",
      async (order) => {
        const convId = order === "responder first" ? 31 : 32;
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data: { testActivatedAt: new Date() },
        });
        await clearFlowLog(suDb, { tenantId });
        providers.stt = 0;
        providers.vision = 0;
        const routes =
          order === "responder first"
            ? [TESTER_BOT, TEST_WATCHER_BOT]
            : [TEST_WATCHER_BOT, TESTER_BOT];
        let messageId: number | undefined;
        for (const bot of routes)
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST,
            bot,
            messageId,
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(TESTER_BOT) as bigint);
        const watcher = agentOf.get(TEST_WATCHER_BOT) as bigint;
        expect(
          (await appendsOf(messageId as number)).filter(
            (a) => a.agentId === watcher,
          ),
        ).toEqual([]);
      },
    );

    // Each route resolves the holder for the candidate as the candidate's own route does: the stored
    // row still names the test bot, a late voice note's payload names a person, and the test responder
    // takes the person's assignment, so on both routes the observer is the reader.
    test.each(["observer first", "responder first"] as const)(
      "a late voice note a person holds is read by the observer on every route (%s)",
      async (order) => {
        const convId = order === "observer first" ? 43 : 44;
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data: {
            testActivatedAt: new Date(),
            assigneeType: "AgentBot",
            assigneeId: TESTER_BOT,
            status: "pending",
          },
        });
        providers.stt = 0;
        providers.vision = 0;
        let messageId: number | undefined;
        for (const bot of order === "observer first"
          ? [TEST_WATCHER_BOT, TESTER_BOT]
          : [TESTER_BOT, TEST_WATCHER_BOT])
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST,
            bot,
            messageId,
            human: true,
            status: "pending",
            event: "message_updated",
          });
        expect(providers.stt).toBe(1);
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
      },
    );

    // The election pairs the delivery's assignee with the delivery's own status: a handback that moves
    // the stored row to pending after this delivery mirrored it does not hand the reading to a test
    // responder whose own delivery saw the conversation open.
    test("a status change landing after the mirror does not move the reading", async () => {
      await deliver({
        convId: 51,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 51 },
        data: {
          testActivatedAt: new Date(),
          assigneeType: null,
          assigneeId: null,
          status: "open",
        },
      });
      const handbackMidway = appDb.$extends({
        query: {
          conversation: {
            async findUnique({ args, query }) {
              const select = (args as { select?: Record<string, unknown> })
                .select;
              if (select?.testActivatedAt && select.contactId)
                await suDb.conversation.updateMany({
                  where: { tenantId, chatwootConversationId: 51 },
                  data: { status: "pending" },
                });
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      providers.stt = 0;
      providers.vision = 0;
      await deliver({
        convId: 51,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        status: "open",
        base: handbackMidway,
      });
      expect(providers.stt).toBe(1);
      for (const l of await readingLines(51))
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // The test responder answers only a conversation it would take on its own route: one the row says
    // another bot holds, or one the row settled as open, is the observer's to read.
    test.each([
      ["another bot holds it", "observer first"],
      ["another bot holds it", "responder first"],
      ["it is open", "observer first"],
      ["it is open", "responder first"],
    ] as const)(
      "inside an activated conversation the observer reads when %s (%s)",
      async (kind, order) => {
        const convId =
          (kind === "another bot holds it" ? 45 : 47) +
          (order === "responder first" ? 1 : 0);
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data:
            kind === "another bot holds it"
              ? {
                  testActivatedAt: new Date(),
                  assigneeType: "AgentBot",
                  assigneeId: 99_999,
                  status: "pending",
                }
              : {
                  testActivatedAt: new Date(),
                  assigneeType: null,
                  assigneeId: null,
                  status: "open",
                },
        });
        providers.stt = 0;
        providers.vision = 0;
        let messageId: number | undefined;
        for (const bot of order === "observer first"
          ? [TEST_WATCHER_BOT, TESTER_BOT]
          : [TESTER_BOT, TEST_WATCHER_BOT])
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST,
            bot,
            messageId,
            ...(kind === "it is open" ? { status: "open" as const } : {}),
          });
        expect(providers.stt).toBe(1);
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
      },
    );

    // Only a new customer message is the test responder's turn's to write: an attendant's reply and a
    // late transcript run no turn, so the observer's route still appends them.
    test.each(["attendant reply", "late transcript"] as const)(
      "inside an activated conversation the observer's route still appends a message no turn writes (%s)",
      async (kind) => {
        const convId = kind === "attendant reply" ? 33 : 34;
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data: { testActivatedAt: new Date() },
        });
        const messageId =
          kind === "attendant reply"
            ? await deliver({
                convId,
                chatwootInboxId: INBOX_TEST,
                bot: TEST_WATCHER_BOT,
                attendant: true,
                heldByBot: TESTER_BOT,
              })
            : await deliver({
                convId,
                chatwootInboxId: INBOX_TEST,
                bot: TEST_WATCHER_BOT,
                event: "message_updated",
                transcribed: TRANSCRIPT,
              });
        expect((await appendsOf(messageId)).map((a) => a.agentId)).toContain(
          agentOf.get(TEST_WATCHER_BOT) as bigint,
        );
      },
    );

    // The memory owner beside an activated test responder gets a late voice note's words from the
    // reader's write-back, which the fork re-fires as an update carrying them. Its own update of the
    // unread note is not the reader's, so it owes nothing and closes as before this debt existed: no
    // recovery, and the write-back's update remembers the words once.
    test("an owner watcher's unread update owes nothing and leaves the words to the test reader's write-back", async () => {
      const convId = 98;
      await deliver({
        convId,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { testActivatedAt: new Date() },
      });
      providers.stt = 0;
      providers.vision = 0;
      writeBacks.length = 0;
      const messageId = await deliver({
        convId,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        event: "message_updated",
      });
      expect(providers.stt).toBe(1);
      expect(writeBacks).toContainEqual({ messageId, words: TRANSCRIPT });
      const watcher = agentOf.get(TEST_WATCHER_BOT) as bigint;
      await deliver({
        convId,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        messageId,
        event: "message_updated",
        ledger: true,
      });
      expect(providers.stt).toBe(1);
      expect(
        await suDb.chatwootWebhookDelivery.findMany({
          where: {
            tenantId,
            conversationId: convId,
            event: "message_updated",
            routeAgentBotId: TEST_WATCHER_BOT,
          },
          select: { status: true, lateMediaUnread: true },
        }),
      ).toEqual([{ status: "PROCESSED", lateMediaUnread: false }]);
      expect(await recoveryArmedFor(convId)).toBe(false);
      expect(
        (await appendsOf(messageId)).filter((a) => a.agentId === watcher),
      ).toEqual([]);
      await deliver({
        convId,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        messageId,
        event: "message_updated",
        transcribed: TRANSCRIPT,
      });
      const owned = (await appendsOf(messageId)).filter(
        (a) => a.agentId === watcher,
      );
      expect(owned).toHaveLength(1);
      expect(owned[0]?.text).toContain(TRANSCRIPT);
    });

    // The memory owner's own row of a late voice note can die before its first reading, leaving the
    // recovery to give it that reading. The replay asks the election then, once: the owner is not the
    // reader, so its row owes nothing and closes, whether the reader's delivery came first or after,
    // and the words reach the owner's memory once, by the reader's route.
    for (const order of ["reader first", "owner's replay first"] as const)
      test(`an owner's row that died before its reading owes nothing on its replay (${order})`, async () => {
        const convId = order === "reader first" ? 110 : 111;
        const messageId = convId * 1000 + 101;
        await deliver({
          convId,
          chatwootInboxId: INBOX_HELD_WATCHER,
          bot: FREE_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data: {
            assigneeType: "AgentBot",
            assigneeId: HOLDING_WATCHER_BOT,
            status: "pending",
          },
        });
        providers.stt = 0;
        const reader = () =>
          deliver({
            convId,
            chatwootInboxId: INBOX_HELD_WATCHER,
            bot: FREE_WATCHER_BOT,
            heldByBot: HOLDING_WATCHER_BOT,
            messageId,
            event: "message_updated",
            ledger: true,
          });
        const ownerReplay = () =>
          deliver({
            convId,
            chatwootInboxId: INBOX_HELD_WATCHER,
            bot: HOLDING_WATCHER_BOT,
            heldByBot: HOLDING_WATCHER_BOT,
            messageId,
            event: "message_updated",
            ledger: true,
            lateMediaUndecided: "hold",
          });
        if (order === "reader first") {
          await reader();
          await ownerReplay();
        } else {
          await ownerReplay();
          await reader();
        }
        expect(providers.stt).toBe(1);
        expect(
          await suDb.chatwootWebhookDelivery.findFirst({
            where: {
              tenantId,
              conversationId: convId,
              event: "message_updated",
              routeAgentBotId: HOLDING_WATCHER_BOT,
            },
            select: {
              status: true,
              lateMediaUnread: true,
              lateMediaOwed: true,
            },
          }),
        ).toEqual({
          status: "PROCESSED",
          lateMediaUnread: false,
          lateMediaOwed: null,
        });
        const appends = await appendsOf(messageId);
        expect(appends).toHaveLength(1);
        expect(appends[0]?.agentId).toBe(
          agentOf.get(HOLDING_WATCHER_BOT) as bigint,
        );
        expect(appends[0]?.text).toContain(TRANSCRIPT);
      });

    // The memory owner whose bot holds the conversation is not the reader: the other watcher reads the
    // late voice note and files it under the owner. The owner's own update of it is not the reader's,
    // so it owes nothing and closes, with no recovery.
    test("a memory owner that is not the reader owes nothing on a late voice note", async () => {
      const convId = 100;
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: FREE_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: {
          assigneeType: "AgentBot",
          assigneeId: HOLDING_WATCHER_BOT,
          status: "pending",
        },
      });
      providers.stt = 0;
      const readerSaid: string[] = [];
      const messageId = await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: FREE_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
        event: "message_updated",
        ledger: true,
        onIngest: (o) => readerSaid.push(o),
      });
      expect(readerSaid).toEqual(["queued"]);
      expect(providers.stt).toBe(1);
      const owner = agentOf.get(HOLDING_WATCHER_BOT) as bigint;
      const ownerSaid: string[] = [];
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: HOLDING_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
        messageId,
        event: "message_updated",
        ledger: true,
        onIngest: (o) => ownerSaid.push(o),
      });
      expect(ownerSaid).toEqual([]);
      expect(
        await suDb.chatwootWebhookDelivery.findFirst({
          where: {
            tenantId,
            conversationId: convId,
            event: "message_updated",
            routeAgentBotId: HOLDING_WATCHER_BOT,
          },
          select: { status: true, lateMediaUnread: true },
        }),
      ).toEqual({ status: "PROCESSED", lateMediaUnread: false });
      expect(await recoveryArmedFor(convId)).toBe(false);
      // The same once the reader's words were written back and the replay rebuilds with them.
      const rebuiltSaid: string[] = [];
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: HOLDING_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
        messageId,
        event: "message_updated",
        transcribed: TRANSCRIPT,
        arrivedUnread: true,
        onIngest: (o) => rebuiltSaid.push(o),
      });
      expect(rebuiltSaid).toEqual([]);
      expect(providers.stt).toBe(1);
      const appends = await appendsOf(messageId);
      expect(appends.map((a) => a.agentId)).toEqual([owner]);
      expect(appends[0]?.text).toContain(TRANSCRIPT);
    });

    // Only the reader's row is owed, so a memory owner that is not the reader owes nothing even when
    // the ledger has no row of the reader's for this update (its delivery never reached us) and the
    // refusal mark says nothing: the owner's live update closes, as before this debt existed.
    test("a memory owner owes nothing whether or not the reader's row is on the ledger", async () => {
      const convId = 109;
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: FREE_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: {
          assigneeType: "AgentBot",
          assigneeId: HOLDING_WATCHER_BOT,
          status: "pending",
        },
      });
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: HOLDING_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
        messageId: 109_101,
        event: "message_updated",
        ledger: true,
      });
      expect(providers.stt).toBe(0);
      expect(
        await suDb.chatwootWebhookDelivery.findMany({
          where: { tenantId, conversationId: convId, event: "message_updated" },
          select: { status: true, lateMediaUnread: true },
        }),
      ).toEqual([{ status: "PROCESSED", lateMediaUnread: false }]);
      expect(await recoveryArmedFor(convId)).toBe(false);
    });

    // The stand-down needs an elected reader that is another agent. An election that cannot be read
    // is not one (the note stays owed for the next attempt), and neither is an inbox with no reader at
    // all: there a switched-off responder's update waits for its switch, as any of its deliveries does.
    test("a memory owner whose election cannot be read states nothing on a late voice note", async () => {
      const convId = 101;
      await deliver({
        convId,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: FREE_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: {
          assigneeType: "AgentBot",
          assigneeId: HOLDING_WATCHER_BOT,
          status: "pending",
        },
      });
      for (const [lateMediaUndecided, lateMediaOwed] of [
        [undefined, false],
        ["hold", false],
        ["hold", true],
      ] as const) {
        const ownerSaid: string[] = [];
        await deliver({
          convId,
          chatwootInboxId: INBOX_HELD_WATCHER,
          bot: HOLDING_WATCHER_BOT,
          heldByBot: HOLDING_WATCHER_BOT,
          messageId: 101_101,
          event: "message_updated",
          ledger: true,
          base: electionDownBase(),
          ...(lateMediaUndecided ? { lateMediaUndecided } : {}),
          ...(lateMediaOwed ? { lateMediaOwed } : {}),
          onIngest: (o) => ownerSaid.push(o),
        });
        expect(ownerSaid).toEqual([]);
      }
      // A switched-off route reads nothing, so the election's failure decides nothing live: the row
      // closes as any delivery to it does. A recovery's replay, of a row never read or one already
      // decided owed, keeps the note owed until the route is on again.
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { tenantId, conversationId: convId, event: "message_updated" },
        select: { status: true },
        orderBy: { id: "asc" },
      });
      expect(rows.map((r) => r.status)).toEqual(["PROCESSED", "DEAD", "DEAD"]);
    });

    test("a switched-off responder with no reader in its inbox states nothing on a late voice note", async () => {
      const convId = 102;
      await deliver({
        convId,
        chatwootInboxId: INBOX_OFF_ALONE,
        bot: OFF_ALONE_BOT,
        text: "oi",
      });
      for (const [lateMediaUndecided, lateMediaOwed] of [
        [undefined, false],
        ["hold", false],
        ["hold", true],
      ] as const) {
        const said: string[] = [];
        await deliver({
          convId,
          chatwootInboxId: INBOX_OFF_ALONE,
          bot: OFF_ALONE_BOT,
          messageId: 102_101,
          event: "message_updated",
          ledger: true,
          ...(lateMediaUndecided ? { lateMediaUndecided } : {}),
          ...(lateMediaOwed ? { lateMediaOwed } : {}),
          onIngest: (o) => said.push(o),
        });
        expect(said).toEqual([]);
      }
      // The live reading closes as any delivery to a switched-off route does. A recovery's replay, of a
      // row never read or one already decided owed, keeps the note owed until the route is on again.
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { tenantId, conversationId: convId, event: "message_updated" },
        select: { status: true },
        orderBy: { id: "asc" },
      });
      expect(rows.map((r) => r.status)).toEqual(["PROCESSED", "DEAD", "DEAD"]);
    });

    // The reader's refusal is the conversation's: nobody reads, its late update included.
    test("an observer reader's refusal marks the conversation, and the other observer does not read", async () => {
      const messageId = await deliver({
        convId: 6,
        chatwootInboxId: INBOX_PICKY_READER,
        bot: OPEN_WATCHER_BOT,
        human: true,
      });
      await deliver({
        convId: 6,
        chatwootInboxId: INBOX_PICKY_READER,
        bot: PICKY_READER_BOT,
        human: true,
        messageId,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(6)).mediaRefusedThroughMessageId).toBe(
        BigInt(messageId),
      );
      await deliver({
        convId: 6,
        chatwootInboxId: INBOX_PICKY_READER,
        bot: OPEN_WATCHER_BOT,
        human: true,
        messageId,
        event: "message_updated",
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      // The reader's gate now lets the conversation through: its route still does not read the refused
      // message, nor put the question to the gate again.
      await suDb.agent.update({
        where: { id: agentOf.get(PICKY_READER_BOT) as bigint },
        data: {
          settings: {
            debounce: { enabled: false },
            split: { enabled: false },
            stt: {
              enabled: true,
              provider: "openai",
              credentialRef: `vault:${vaultKeyId}`,
            },
            vision: {
              enabled: true,
              provider: "openai",
              credentialRef: `vault:${vaultKeyId}`,
            },
            contactAuth: {
              enabled: true,
              rule: { kind: "conversation_type", type: "individual" },
            },
          },
        },
      });
      const asked = (await gateLines(6)).length;
      await deliver({
        convId: 6,
        chatwootInboxId: INBOX_PICKY_READER,
        bot: PICKY_READER_BOT,
        human: true,
        messageId,
        event: "message_updated",
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await gateLines(6)).length).toBe(asked);
    });

    // An observer whose attach Chatwoot has not confirmed yet is not the reader of record, but with no
    // reader at all its own delivery reads.
    test("an observer inside its attach window reads where the inbox has no reader", async () => {
      await deliver({
        convId: 11,
        chatwootInboxId: INBOX_ATTACHING,
        bot: ATTACHING_BOT,
        human: true,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(11))
        expect(l.agentId).toBe(agentOf.get(ATTACHING_BOT) as bigint);
    });

    // Another observer's gate decides its own observation only.
    test("a non-reader observer's refusal marks nothing, and the responder reads", async () => {
      const messageId = await deliver({
        convId: 7,
        chatwootInboxId: INBOX_PICKY_WATCHER,
        bot: PICKY_WATCHER_BOT,
      });
      await deliver({
        convId: 7,
        chatwootInboxId: INBOX_PICKY_WATCHER,
        bot: PLAIN_PROD_BOT,
        messageId,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      expect((await mirrorOf(7)).mediaRefusedThroughMessageId).toBeNull();
      for (const l of await readingLines(7))
        expect(l.agentId).toBe(agentOf.get(PLAIN_PROD_BOT) as bigint);
    });

    // The late update that brings the voice note is read on the reader's route only.
    test("a late voice note is read on the reader's route only", async () => {
      const messageId = await deliver({
        convId: 8,
        chatwootInboxId: INBOX_WATCHED,
        bot: SECOND_ATTACHED_BOT,
        human: true,
        event: "message_updated",
      });
      expect(providers.stt).toBe(0);
      await deliver({
        convId: 8,
        chatwootInboxId: INBOX_WATCHED,
        bot: FIRST_ATTACHED_BOT,
        human: true,
        messageId,
        event: "message_updated",
      });
      expect(providers.stt).toBe(1);
      for (const l of await readingLines(8))
        expect(l.agentId).toBe(agentOf.get(FIRST_ATTACHED_BOT) as bigint);
    });

    // Every caller names the conversation, so the occurrence recovery elects the reader the live
    // delivery does.
    test("the reader of a conversation follows its activation, for any caller", async () => {
      const inboxId = inboxRow.get(INBOX_TEST) as bigint;
      for (const convId of [19, 20])
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 20 },
        data: { testActivatedAt: new Date() },
      });
      expect(
        (
          await mediaReaderFor(tenantId, inboxId, appDb, {
            chatwootConversationId: 19,
          })
        )?.agentId,
      ).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
      expect(
        (
          await mediaReaderFor(tenantId, inboxId, appDb, {
            chatwootConversationId: 20,
          })
        )?.agentId,
      ).toBe(agentOf.get(TESTER_BOT) as bigint);
    });

    // A person holding an activated conversation: the test responder does not answer it, so the
    // observer reads.
    test("an activated conversation a person holds is read by the observer", async () => {
      await deliver({
        convId: 13,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 13 },
        data: { testActivatedAt: new Date() },
      });
      const messageId = await deliver({
        convId: 13,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        human: true,
      });
      await deliver({
        convId: 13,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        human: true,
        messageId,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(13))
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // The test responder's own gate refuses, but outside an activation it is not the reader: its
    // refusal decides its reply, not the media.
    test.each(["responder first", "observer first"] as const)(
      "a non-reader test responder's refusal does not keep the observer from reading (%s)",
      async (order) => {
        const convId = order === "responder first" ? 14 : 15;
        const routes =
          order === "responder first"
            ? [PICKY_TESTER_BOT, TEST_PICKY_WATCHER_BOT]
            : [TEST_PICKY_WATCHER_BOT, PICKY_TESTER_BOT];
        let messageId: number | undefined;
        for (const bot of routes)
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST_PICKY,
            bot,
            messageId,
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        expect(
          (await mirrorOf(convId)).mediaRefusedThroughMessageId,
        ).toBeNull();
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(TEST_PICKY_WATCHER_BOT) as bigint);
      },
    );

    // A responder whose bot is gone receives no delivery, so it is not the reader.
    test("a responder with no route is not the reader: the observer reads", async () => {
      await deliver({
        convId: 16,
        chatwootInboxId: INBOX_NO_ROUTE,
        bot: ROUTED_WATCHER_BOT,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(16))
        expect(l.agentId).toBe(agentOf.get(ROUTED_WATCHER_BOT) as bigint);
    });
    // An observer whose bot is gone receives no delivery either: the next one attached reads.
    test("an observer with no route is skipped: the next one attached is the reader", async () => {
      expect(
        (
          await mediaReaderFor(
            tenantId,
            inboxRow.get(INBOX_LOST_FIRST) as bigint,
            appDb,
            { chatwootConversationId: null },
          )
        )?.agentId,
      ).toBe(agentOf.get(LIVE_SECOND_BOT) as bigint);
    });

    // An activation that cannot be read elects nobody: the observer is never the answer to it.
    test("an episode sibling that cannot be read fails the election instead of electing the observer", async () => {
      await deliver({
        convId: 17,
        chatwootInboxId: INBOX_REDIRECT,
        bot: REDIRECT_WATCHER_BOT,
        text: "oi",
      });
      const failing = appDb.$extends({
        query: {
          conversation: {
            async findFirst() {
              throw new Error("sibling read is down");
            },
          },
        },
      }) as unknown as PrismaClient;
      await expect(
        mediaReaderFor(
          tenantId,
          inboxRow.get(INBOX_REDIRECT) as bigint,
          failing,
          { chatwootConversationId: 17 },
        ),
      ).rejects.toThrow("sibling read is down");
    });
    // A late voice note on a test responder's route asks the strict election: an activation the
    // sibling read could not answer reads nothing, hands the note to nobody else, and does not fail
    // the delivery. A test responder remembers nothing by design, so the row owes nothing and closes.
    test("a late voice note whose episode cannot be read is read by nobody, and its row closes owing nothing", async () => {
      await deliver({
        convId: 18,
        chatwootInboxId: INBOX_REDIRECT,
        bot: REDIRECT_TESTER_BOT,
        text: "oi",
      });
      const siblingDown = appDb.$extends({
        query: {
          conversation: {
            async findFirst({ args, query }) {
              const where = args.where as {
                inbox?: { chatwootInboxId?: number };
              };
              if (where?.inbox?.chatwootInboxId === INBOX_REDIRECT + 1)
                throw new Error("sibling read is down");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      await deliver({
        convId: 18,
        chatwootInboxId: INBOX_REDIRECT,
        bot: REDIRECT_TESTER_BOT,
        event: "message_updated",
        base: siblingDown,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: { startsWith: `mrr-${process.pid}-18-` },
          event: "message_updated",
        },
        select: { status: true },
      });
      expect(row.status).toBe("PROCESSED");
      expect(await recoveryArmedFor(18)).toBe(false);
    });
    // The memory owner is elected from the same routed watchers as the reader.
    test("a watcher with no route owns no memory: the inbox's watchers list only routed ones", async () => {
      expect(
        (
          await inboxWatchers(
            tenantId,
            inboxRow.get(INBOX_LOST_FIRST) as bigint,
            appDb,
          )
        )?.map((w) => w.agentId),
      ).toEqual([agentOf.get(LIVE_SECOND_BOT) as bigint]);
    });

    // A watcher whose bot holds the conversation is delivered as the responder, so it is not the
    // reader: the next watcher reads.
    test("a watcher whose bot holds the conversation is skipped, and the next watcher reads", async () => {
      await deliver({
        convId: 21,
        chatwootInboxId: INBOX_HELD_WATCHER,
        bot: FREE_WATCHER_BOT,
        heldByBot: HOLDING_WATCHER_BOT,
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(21))
        expect(l.agentId).toBe(agentOf.get(FREE_WATCHER_BOT) as bigint);
    });

    // The delivery's own holder decides which watcher is held, as it decides which path the route
    // takes: a stored row that has not caught up does not leave the media unread.
    test.each([
      ["payload holds", "held first"],
      ["payload releases", "held first"],
      ["payload holds", "free first"],
      ["payload releases", "free first"],
    ] as const)(
      "a held watcher is the one the delivery says holds the conversation (%s, %s)",
      async (kind, order) => {
        const convId =
          (kind === "payload holds" ? 35 : 36) +
          (order === "free first" ? 6 : 0);
        await deliver({
          convId,
          chatwootInboxId: INBOX_HELD_WATCHER,
          bot: FREE_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data:
            kind === "payload holds"
              ? { assigneeType: null, assigneeId: null, status: "pending" }
              : {
                  assigneeType: "AgentBot",
                  assigneeId: HOLDING_WATCHER_BOT,
                  status: "pending",
                },
        });
        providers.stt = 0;
        providers.vision = 0;
        let messageId: number | undefined;
        for (const bot of order === "held first"
          ? [HOLDING_WATCHER_BOT, FREE_WATCHER_BOT]
          : [FREE_WATCHER_BOT, HOLDING_WATCHER_BOT])
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_HELD_WATCHER,
            bot,
            messageId,
            ...(kind === "payload holds"
              ? { heldByBot: HOLDING_WATCHER_BOT }
              : {}),
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        const expected =
          kind === "payload holds" ? FREE_WATCHER_BOT : HOLDING_WATCHER_BOT;
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(expected) as bigint);
      },
    );

    // A payload that says nothing about the assignee is routed by the row: the watcher the row names is
    // held, and the next one reads.
    test.each(["held first", "free first"] as const)(
      "a payload silent on the assignee holds the watcher the row names (%s)",
      async (order) => {
        const convId = order === "held first" ? 49 : 50;
        await deliver({
          convId,
          chatwootInboxId: INBOX_HELD_WATCHER,
          bot: FREE_WATCHER_BOT,
          text: "oi",
        });
        await suDb.conversation.updateMany({
          where: { tenantId, chatwootConversationId: convId },
          data: {
            assigneeType: "AgentBot",
            assigneeId: HOLDING_WATCHER_BOT,
            status: "pending",
          },
        });
        providers.stt = 0;
        providers.vision = 0;
        let messageId: number | undefined;
        for (const bot of order === "held first"
          ? [HOLDING_WATCHER_BOT, FREE_WATCHER_BOT]
          : [FREE_WATCHER_BOT, HOLDING_WATCHER_BOT])
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_HELD_WATCHER,
            bot,
            messageId,
            noMeta: true,
          });
        expect(providers).toEqual({ stt: 1, vision: 1 });
        for (const l of await readingLines(convId))
          expect(l.agentId).toBe(agentOf.get(FREE_WATCHER_BOT) as bigint);
      },
    );

    // A delivery that runs as the responder on another bot's route (the conversation still held by
    // that bot) answers it, but the elected reader is the watcher: the answer path reads nothing.
    test("the answer path reads only where its agent is the elected reader", async () => {
      await deliver({
        convId: 22,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 22 },
        data: {
          testActivatedAt: new Date(),
          assigneeType: "AgentBot",
          assigneeId: PROD_BOT,
        },
      });
      await deliver({
        convId: 22,
        chatwootInboxId: INBOX_TEST,
        bot: PROD_BOT,
        heldByBot: PROD_BOT,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });
    // A refusal mark sends nothing to a provider, but what the attachment already carries is kept.
    test("a message under a refusal mark keeps the words its voice note already carries", async () => {
      await deliver({
        convId: 23,
        chatwootInboxId: INBOX_TEST_TWO,
        bot: MEMORY_FIRST_BOT,
        human: true,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 23 },
        data: { mediaRefusedThroughMessageId: 1_000_000_000 },
      });
      const messageId = await deliver({
        convId: 23,
        chatwootInboxId: INBOX_TEST_TWO,
        bot: MEMORY_FIRST_BOT,
        human: true,
        transcribed: "SENTINELA-JA-LIDO",
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      const appends = await appendsOf(messageId);
      expect(appends.length).toBe(1);
      expect(appends[0]?.text).toContain("SENTINELA-JA-LIDO");
    });
    // A delivery on a bot the responder does not own (the conversation still held by an earlier bot)
    // is no route of the responder's: a responder without a bot of its own is not elected there.
    test("a responder without a bot is not elected on another bot's delivery", async () => {
      await deliver({
        convId: 24,
        chatwootInboxId: INBOX_NO_ROUTE,
        bot: ROUTED_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 24 },
        data: { assigneeType: "AgentBot", assigneeId: PROD_BOT },
      });
      await deliver({
        convId: 24,
        chatwootInboxId: INBOX_NO_ROUTE,
        bot: PROD_BOT,
        heldByBot: PROD_BOT,
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    // The flush, the snoozed follow-up and the re-engage open a missing file with the turn's agent:
    // only where that agent is the conversation's elected reader.
    test("a turn's missing-media fill reads only where its agent is the elected reader", async () => {
      for (const convId of [25, 26])
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          text: "oi",
        });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 26 },
        data: { testActivatedAt: new Date() },
      });
      const tester = await suDb.agent.findUniqueOrThrow({
        where: { id: agentOf.get(TESTER_BOT) as bigint },
        select: { settings: true },
      });
      const fill = async (convId: number) => {
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: convId },
          select: { id: true },
        });
        let calls = 0;
        await fillMissingAudio({
          tenantId,
          instanceId,
          conversationId: convId,
          settings: tester.settings,
          pending: [
            {
              id: 990_000 + convId,
              audio: { id: 1, dataUrl: `${CW_BASE}/a.ogg` },
              transcribedText: null,
            },
          ] as never,
          fill: {
            turnId: crypto.randomUUID(),
            convDbId: conv.id,
            agentId: agentOf.get(TESTER_BOT) as bigint,
            inboxDbId: inboxRow.get(INBOX_TEST) as bigint,
            threadId: `t-${convId}`,
          },
          base: appDb,
          deps: {
            transcribe: (async () => {
              calls += 1;
              return "lido";
            }) as never,
          },
        });
        return calls;
      };
      expect(await fill(25)).toBe(0);
      expect(await fill(26)).toBe(1);
    });
    // An admission that waited on the gate is a wait like a transcription, whatever it answered: the
    // turn re-asks whose conversation it is before the model runs.
    test("a fill whose admission waited and refused reports the wait", async () => {
      await deliver({
        convId: 119,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 119 },
        data: { testActivatedAt: new Date() },
      });
      const tester = await suDb.agent.findUniqueOrThrow({
        where: { id: agentOf.get(TESTER_BOT) as bigint },
        select: { settings: true },
      });
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 119 },
        select: { id: true },
      });
      let calls = 0;
      let asked = 0;
      const waited = await fillMissingAudio({
        tenantId,
        instanceId,
        conversationId: 119,
        settings: tester.settings,
        pending: [
          {
            id: 990_119,
            audio: { id: 1, dataUrl: `${CW_BASE}/a.ogg` },
            transcribedText: null,
          },
        ] as never,
        fill: {
          turnId: crypto.randomUUID(),
          convDbId: conv.id,
          agentId: agentOf.get(TESTER_BOT) as bigint,
          inboxDbId: inboxRow.get(INBOX_TEST) as bigint,
          threadId: "t-119",
          admit: async () => {
            asked += 1;
            return false;
          },
        },
        base: appDb,
        deps: {
          transcribe: (async () => {
            calls += 1;
            return "lido";
          }) as never,
        },
      });
      expect(asked).toBe(1);
      expect(calls).toBe(0);
      expect(waited).toBe(true);
    });
    // A text reply has no media to read, so its answer path does not ask the election: an election
    // that cannot be read does not hold up a reply with nothing to read.
    test("a text reply does not wait on the reader election", async () => {
      const electionDown = appDb.$extends({
        query: {
          chatwootAgentBot: {
            async findMany() {
              throw new Error("election is down");
            },
          },
        },
      }) as unknown as PrismaClient;
      await deliver({
        convId: 27,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        text: "oi",
        base: electionDown,
      });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: { startsWith: `mrr-${process.pid}-27-` },
        },
        select: { status: true },
      });
      expect(row.status).toBe("PROCESSED");
    });
    // A person holds the conversation, so the delivery owes only the append. An election that cannot
    // be read reads nothing and fails nothing: the duty is on the row, and the replay remembers the
    // message without answering it.
    test("an unreadable election on a person's conversation leaves the memory-only duty for the replay", async () => {
      const messageId = await deliver({
        convId: 73,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        human: true,
        base: electionDownBase(),
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: { startsWith: `mrr-${process.pid}-73-` },
        },
        orderBy: { id: "desc" },
        select: { owesMemoryOnly: true },
      });
      expect(row.owesMemoryOnly).toBe(true);
      await suDb.schedulerJob.deleteMany({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          dedupeKey: { endsWith: `:${messageId}` },
        },
      });
      await deliver({
        convId: 73,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        messageId,
        owesMemoryOnly: true,
      });
      expect(await appendsOf(messageId)).toHaveLength(1);
      expect(
        await suDb.messageReplyClaim.count({
          where: { messageId, reason: { not: "DISPENSED" } },
        }),
      ).toBe(0);
    });

    // A refusal mark that cannot be read refuses the pass, and the delivery that owes memory only
    // still has that duty on its row and finishes.
    test("an unreadable refusal mark on a person's conversation refuses the reading and keeps the duty", async () => {
      await deliver({
        convId: 76,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        human: true,
        base: markDownBase(),
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: { startsWith: `mrr-${process.pid}-76-` },
        },
        orderBy: { id: "desc" },
        select: { owesMemoryOnly: true },
      });
      expect(row.owesMemoryOnly).toBe(true);
    });

    // A watcher whose election cannot be read still asks its gate: its refusal is kept, fail-closed,
    // and nothing goes to a provider.
    test("a watcher's refusal is kept when the election cannot be read", async () => {
      await deliver({
        convId: 77,
        chatwootInboxId: INBOX_PICKY_WATCHER,
        bot: PICKY_WATCHER_BOT,
        base: electionDownBase(),
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(77)).mediaRefusedThroughMessageId).not.toBeNull();
    });

    // An unreadable mark is not a known refusal: the watcher's gate is still asked and its no is
    // kept, and nothing goes to a provider whatever it answers.
    test("a watcher's refusal is kept when the refusal mark cannot be read", async () => {
      // The observer reader's gate takes groups only, whatever an earlier test left on it.
      const reader = agentOf.get(PICKY_READER_BOT) as bigint;
      const { settings } = await suDb.agent.findUniqueOrThrow({
        where: { id: reader },
        select: { settings: true },
      });
      await suDb.agent.update({
        where: { id: reader },
        data: {
          settings: {
            ...(settings as Record<string, unknown>),
            ...GROUPS_ONLY,
          },
        },
      });
      try {
        await deliver({
          convId: 78,
          chatwootInboxId: INBOX_PICKY_READER,
          bot: PICKY_READER_BOT,
          human: true,
          base: markDownBase(),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect(
          (await mirrorOf(78)).mediaRefusedThroughMessageId,
        ).not.toBeNull();
      } finally {
        await suDb.agent.update({
          where: { id: reader },
          data: { settings: settings as Prisma.InputJsonValue },
        });
      }
    });

    test("a watcher's yes reads nothing when the refusal mark cannot be read", async () => {
      await deliver({
        convId: 79,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        base: markDownBase(),
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    // The memory-only duty is written once per delivery: the settlement writes it again only when
    // the early write missed.
    test.each([
      ["lands", 80, 0, 1],
      ["fails", 81, 1, 2],
    ] as const)(
      "a person's conversation writes the memory-only duty once, again only when the early write %s",
      async (_case, convId, failFirst, expected) => {
        const duty = dutyWritesBase(failFirst);
        await deliver({
          convId,
          chatwootInboxId: INBOX_TEST_ALONE,
          bot: TESTER_ALONE_BOT,
          human: true,
          base: duty.base,
        });
        expect(duty.writes()).toBe(expected);
        const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: {
            tenantId,
            deliveryId: { startsWith: `mrr-${process.pid}-${convId}-` },
          },
          orderBy: { id: "desc" },
          select: { owesMemoryOnly: true },
        });
        expect(row.owesMemoryOnly).toBe(true);
      },
    );

    // Each route that asks the election finishes its delivery when it cannot be read: the bot's own
    // conversation and an observer's route beside a test responder.
    test.each([
      ["the responder's route", 74, INBOX_PROD, PROD_BOT],
      ["an observer's route", 75, INBOX_TEST, TEST_WATCHER_BOT],
    ] as const)(
      "an unreadable election does not fail the delivery on %s",
      async (_route, convId, chatwootInboxId, bot) => {
        await deliver({
          convId,
          chatwootInboxId,
          bot,
          base: electionDownBase(),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: {
            tenantId,
            deliveryId: { startsWith: `mrr-${process.pid}-${convId}-` },
          },
          orderBy: { id: "desc" },
          select: { status: true },
        });
        expect(row.status).not.toBe("PENDING");
      },
    );

    // The gate's refusal is kept when the election cannot be read: unknown is not "another route
    // reads", so the mark is written, fail-closed.
    test("a gate refusal is marked when the reader election cannot be read", async () => {
      const electionDown = appDb.$extends({
        query: {
          chatwootAgentBot: {
            async findMany() {
              throw new Error("election is down");
            },
          },
        },
      }) as unknown as PrismaClient;
      await deliver({
        convId: 28,
        chatwootInboxId: INBOX_TEST_PICKY,
        bot: PICKY_TESTER_BOT,
        text: "oi",
        base: electionDown,
      }).catch(() => undefined);
      expect((await mirrorOf(28)).mediaRefusedThroughMessageId).not.toBeNull();
    });
    // A responder bound after the message was emitted never received it: the observer that did is
    // not elected away in its favor, and reads.
    test("a responder bound after the emission does not take the reading from the observer", async () => {
      await deliver({
        convId: 29,
        chatwootInboxId: INBOX_LATE_BIND,
        bot: LATE_WATCHER_BOT,
        emittedAt: new Date(Date.now() - 3_600_000),
      });
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(29))
        expect(l.agentId).toBe(agentOf.get(LATE_WATCHER_BOT) as bigint);
    });

    // On an activated test conversation, a delivery naming a person as the holder is read with that
    // holder, even while the stored row still shows nobody: the test responder does not answer, so the
    // observer reads.
    test("an observer's delivery naming a person as holder reads an activated test conversation", async () => {
      await deliver({
        convId: 30,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        text: "oi",
      });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: 30 },
        data: {
          testActivatedAt: new Date(),
          assigneeType: null,
          assigneeId: null,
          status: "pending",
        },
      });
      await deliver({
        convId: 30,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        human: true,
        emittedAt: new Date(Date.now() - 3_600_000),
      });
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: 30 },
        select: { assigneeType: true },
      });
      expect(row.assigneeType).toBeNull();
      expect(providers).toEqual({ stt: 1, vision: 1 });
      for (const l of await readingLines(30))
        expect(l.agentId).toBe(agentOf.get(TEST_WATCHER_BOT) as bigint);
    });

    // The observer leaves the append to the reader's turn, and the responder's availability gate
    // consumes the message before any turn: the responder's route writes it to the thread with what it
    // read, in either order.
    const closedHours = async <T>(bot: number, run: () => Promise<T>) => {
      const tester = agentOf.get(bot) as bigint;
      const closed = await suDb.businessHours.create({
        data: {
          tenantId,
          name: `mrr-fechado-${bot}-${seq}`,
          timezone: "UTC",
          windows: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
            day,
            start: "00:00",
            end: "23:59",
          })),
          exceptions: [
            {
              date: new Date(Date.now() - 86_400_000)
                .toISOString()
                .slice(0, 10),
              dateEnd: new Date(Date.now() + 86_400_000)
                .toISOString()
                .slice(0, 10),
              label: "Fechado",
              ranges: [],
            },
          ],
        },
        select: { id: true },
      });
      await suDb.agent.update({
        where: { id: tester },
        data: { businessHoursId: closed.id },
      });
      try {
        return await run();
      } finally {
        await suDb.agent.update({
          where: { id: tester },
          data: { businessHoursId: null },
        });
      }
    };
    const activate = async (
      convId: number,
      chatwootInboxId: number,
      bot: number,
    ) => {
      await deliver({ convId, chatwootInboxId, bot, text: "oi" });
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { testActivatedAt: new Date() },
      });
    };
    test.each(["responder first", "observer first"] as const)(
      "a message the reader's gate consumes without a turn is remembered with what it read (%s)",
      async (order) => {
        const convId = order === "responder first" ? 52 : 53;
        await activate(convId, INBOX_TEST, TEST_WATCHER_BOT);
        await closedHours(TESTER_BOT, async () => {
          providers.stt = 0;
          providers.vision = 0;
          let messageId: number | undefined;
          for (const bot of order === "responder first"
            ? [TESTER_BOT, TEST_WATCHER_BOT]
            : [TEST_WATCHER_BOT, TESTER_BOT])
            messageId = await deliver({
              convId,
              chatwootInboxId: INBOX_TEST,
              bot,
              messageId,
            });
          const appends = await appendsOf(messageId as number);
          expect(appends).toHaveLength(1);
          expect(appends[0]?.text).toContain(TRANSCRIPT);
          expect(providers).toEqual({ stt: 1, vision: 1 });
        });
      },
    );

    // The dispensal decides the message's fate, so it is durable before the reading starts: a
    // crash in the reading leaves no burst that answers a message the gate silenced.
    test("a message the reader's gate consumes is dispensed before its media is read", async () => {
      await activate(82, INBOX_TEST, TEST_WATCHER_BOT);
      const dispensedAtRead: number[] = [];
      onProvider = async () => {
        const conv = await mirrorOf(82);
        dispensedAtRead.push(
          await suDb.messageReplyClaim.count({
            where: { conversationId: conv.id, reason: "DISPENSED" },
          }),
        );
      };
      try {
        await closedHours(TESTER_BOT, () =>
          deliver({ convId: 82, chatwootInboxId: INBOX_TEST, bot: TESTER_BOT }),
        );
      } finally {
        onProvider = null;
      }
      expect(dispensedAtRead).toEqual([1]);
    });

    // The read after the gate (does the agent observe now) can fail and leave the delivery for the
    // sweep: by then the dispensal and the memory-only duty are already on record, so the replay and
    // the next burst both leave the message unanswered.
    test("a consumed message keeps its dispensal and its memory-only duty when a later read fails", async () => {
      await activate(84, INBOX_TEST, TEST_WATCHER_BOT);
      const observesDown = appDb.$extends({
        query: {
          agent: {
            async findUnique({ args, query }) {
              const select = args.select as Record<string, unknown> | undefined;
              if (
                select?.enabled === true &&
                select?.mode === true &&
                Object.keys(select).length === 2
              )
                throw new Error("injected: observes unreadable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      await closedHours(TESTER_BOT, () =>
        deliver({
          convId: 84,
          chatwootInboxId: INBOX_TEST,
          bot: TESTER_BOT,
          base: observesDown,
        }).catch(() => undefined),
      );
      const conv = await mirrorOf(84);
      expect(
        await suDb.messageReplyClaim.count({
          where: { conversationId: conv.id, reason: "DISPENSED" },
        }),
      ).toBe(1);
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: {
          tenantId,
          deliveryId: { startsWith: `mrr-${process.pid}-84-` },
        },
        orderBy: { id: "desc" },
        select: { owesMemoryOnly: true, status: true },
      });
      expect(row.status).not.toBe("PROCESSED");
      expect(row.owesMemoryOnly).toBe(true);
    });

    // An unread copy made because the election could not be read is a fallback: it states nothing,
    // so the elected reader's own route still appends what it read.
    test("an unread fallback on a consuming route does not make the reader stand down", async () => {
      const messageId = await deliver({
        convId: 83,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        base: electionDownBase(),
        ledger: true,
      });
      providers.stt = 0;
      providers.vision = 0;
      await deliver({
        convId: 83,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        messageId,
        ledger: true,
      });
      const appends = await appendsOf(messageId);
      expect(appends.map((a) => a.agentId)).toEqual([
        agentOf.get(TEST_WATCHER_BOT) as bigint,
      ]);
      expect(appends[0]?.text).toContain(TRANSCRIPT);
      expect(providers).toEqual({ stt: 1, vision: 1 });
    });

    // A consumed message with no media is not the reader's: the observer appends it, and the
    // responder's route files no copy of its own.
    test("a consumed text message stays the observer's append", async () => {
      await activate(57, INBOX_TEST, TEST_WATCHER_BOT);
      await closedHours(TESTER_BOT, async () => {
        let messageId: number | undefined;
        for (const bot of [TEST_WATCHER_BOT, TESTER_BOT])
          messageId = await deliver({
            convId: 57,
            chatwootInboxId: INBOX_TEST,
            bot,
            messageId,
            text: "fora do horário",
          });
        expect(
          (await appendsOf(messageId as number)).map((a) => a.agentId),
        ).toEqual([agentOf.get(TEST_WATCHER_BOT) as bigint]);
      });
    });

    // The append is the message's only way into the memory: a queue that refuses it is asked again,
    // and then the delivery stays open for the sweep instead of settling.
    test("a consumed message whose append cannot be queued leaves the delivery open", async () => {
      await activate(58, INBOX_TEST, TEST_WATCHER_BOT);
      let arms = 0;
      const noQueue = appDb.$extends({
        query: {
          schedulerJob: {
            $allOperations({ args, query }) {
              const shape = JSON.stringify(args, (_k, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (shape.includes("INGEST_MESSAGE")) {
                arms += 1;
                throw new Error("injected: scheduler unavailable");
              }
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      await closedHours(TESTER_BOT, async () => {
        const messageId = await deliver({
          convId: 58,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
        });
        await expect(
          deliver({
            convId: 58,
            chatwootInboxId: INBOX_TEST,
            bot: TESTER_BOT,
            messageId,
            base: noQueue,
            sleep: async () => {},
          }),
        ).rejects.toThrow("could not be armed");
        expect(arms).toBeGreaterThan(1);
        const last = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: { tenantId },
          orderBy: { id: "desc" },
          select: { status: true },
        });
        expect(last.status).toBe("PROCESSING");
      });
    });

    // The same transit beside a responder switched off: its own route would elect the observer too,
    // so the observer's refusal is the reader's, and it marks the conversation.
    test("an observer's refusal beside a switched-off responder in transit marks the conversation", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      const responder = agentOf.get(PLAIN_PROD_BOT) as bigint;
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      await suDb.agent.update({
        where: { id: responder },
        data: { enabled: false },
      });
      try {
        await deliver({
          convId: 59,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          emittedAt: new Date(),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect(
          (await mirrorOf(59)).mediaRefusedThroughMessageId,
        ).not.toBeNull();
      } finally {
        await suDb.agent.update({
          where: { id: responder },
          data: { enabled: true },
        });
        await suDb.inbox.update({
          where: { id: row },
          data: { responderBoundAt: null },
        });
      }
    });

    // The same, with the watcher still inside its attach window: no election names anyone, so
    // nothing contests the watcher's refusal, and it marks the conversation.
    test("an attaching observer's refusal beside a switched-off responder marks the conversation", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      const responder = agentOf.get(PLAIN_PROD_BOT) as bigint;
      const watcher = agentOf.get(PICKY_WATCHER_BOT) as bigint;
      const attached = await suDb.inboxObserver.findFirstOrThrow({
        where: { inboxId: row, agentId: watcher },
        select: { id: true, attachedAt: true },
      });
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      await suDb.agent.update({
        where: { id: responder },
        data: { enabled: false },
      });
      await suDb.inboxObserver.update({
        where: { id: attached.id },
        data: { attachedAt: null },
      });
      try {
        await deliver({
          convId: 69,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          emittedAt: new Date(),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect(
          (await mirrorOf(69)).mediaRefusedThroughMessageId,
        ).not.toBeNull();
      } finally {
        await suDb.inboxObserver.update({
          where: { id: attached.id },
          data: { attachedAt: attached.attachedAt },
        });
        await suDb.agent.update({
          where: { id: responder },
          data: { enabled: true },
        });
        await suDb.inbox.update({
          where: { id: row },
          data: { responderBoundAt: null },
        });
      }
    });

    // A message emitted well before the responder was bound never reached it: nothing is in transit,
    // the observer is the reader, and its refusal marks the conversation.
    test("an observer's refusal of a message emitted before the binding marks the conversation", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      try {
        await deliver({
          convId: 60,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          emittedAt: new Date(Date.now() - 3_600_000),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect(
          (await mirrorOf(60)).mediaRefusedThroughMessageId,
        ).not.toBeNull();
      } finally {
        await suDb.inbox.update({
          where: { id: row },
          data: { responderBoundAt: null },
        });
      }
    });

    // A consumed message whose election cannot be read takes the same road as any consumption: the
    // responder's route appends nothing, keeps the message out of every later reply, sends nothing and
    // settles. The watcher's delayed append is what holds it, unread, when it comes due.
    test("a consumed message whose election cannot be read is remembered unread, once", async () => {
      await activate(61, INBOX_TEST, TEST_WATCHER_BOT);
      const electionDown = appDb.$extends({
        query: {
          inbox: {
            async findUnique({ args, query }) {
              if (
                (args.select as { observers?: unknown } | undefined)
                  ?.observers !== undefined
              )
                throw new Error("injected: election unreadable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      const saver = new MemorySaver();
      await closedHours(TESTER_BOT, async () => {
        const messageId = await deliver({
          convId: 61,
          chatwootInboxId: INBOX_TEST,
          bot: TEST_WATCHER_BOT,
          checkpointer: saver,
          ledger: true,
        });
        providers.stt = 0;
        providers.vision = 0;
        await deliver({
          convId: 61,
          chatwootInboxId: INBOX_TEST,
          bot: TESTER_BOT,
          messageId,
          base: electionDown,
          ledger: true,
          checkpointer: saver,
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        // The unread copy is the fallback both routes armed, the later arm's words.
        expect(await appendsOf(messageId)).toEqual([]);
        const fallbacks = await fallbacksOf(messageId);
        expect(fallbacks).toHaveLength(1);
        expect(fallbacks[0]?.text).toMatch(/áudio/);
        expect(fallbacks[0]?.text).not.toContain(TRANSCRIPT);
        const last = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: { tenantId },
          orderBy: { id: "desc" },
          select: { status: true },
        });
        expect(last.status).toBe("PROCESSED");
        const conv = await mirrorOf(61);
        const dispensed = await suDb.messageReplyClaim.count({
          where: { conversationId: conv.id, messageId, reason: "DISPENSED" },
        });
        const mark = await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { lastHandledMessageId: true },
        });
        expect(
          dispensed > 0 || (mark.lastHandledMessageId ?? 0) >= messageId,
        ).toBe(true);
        await runFallback(messageId, saver);
        expect(await threadCopies(saver, 61, messageId)).toHaveLength(1);
      });
    });

    // A watcher attached after the emission never received the message, so no fallback of its waits
    // for it: an unreadable election on the consuming route still remembers it, unread.
    test("a consumed message no watcher received is remembered unread when the election fails", async () => {
      await activate(67, INBOX_TEST, TEST_WATCHER_BOT);
      const electionDown = appDb.$extends({
        query: {
          inbox: {
            async findUnique({ args, query }) {
              if (
                (args.select as { observers?: unknown } | undefined)
                  ?.observers !== undefined
              )
                throw new Error("injected: election unreadable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      await closedHours(TESTER_BOT, async () => {
        providers.stt = 0;
        providers.vision = 0;
        const messageId = await deliver({
          convId: 67,
          chatwootInboxId: INBOX_TEST,
          bot: TESTER_BOT,
          base: electionDown,
          ledger: true,
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        // A fallback that states nothing, written when it comes due with no reader having appended.
        expect(await appendsOf(messageId)).toEqual([]);
        const fallbacks = await fallbacksOf(messageId);
        expect(fallbacks.map((f) => f.agentId)).toEqual([
          agentOf.get(TESTER_BOT) as bigint,
        ]);
        expect(fallbacks[0]?.text).toMatch(/áudio/);
        const saver = new MemorySaver();
        await runFallback(messageId, saver);
        expect(await threadCopies(saver, 67, messageId)).toHaveLength(1);
      });
    });

    // The turn path, in both orders: the observer's append waits as a fallback, the reader's turn
    // writes the message with what it read, and the fallback, when it comes due, finds the message
    // held and writes nothing: one copy, with the words.
    test.each(["observer first", "responder first"] as const)(
      "beside a reading turn the message is remembered once, with its words (%s)",
      async (order) => {
        const convId = order === "observer first" ? 63 : 64;
        await activate(convId, INBOX_TEST, TEST_WATCHER_BOT);
        const saver = new MemorySaver();
        let messageId: number | undefined;
        for (const bot of order === "observer first"
          ? [TEST_WATCHER_BOT, TESTER_BOT]
          : [TESTER_BOT, TEST_WATCHER_BOT])
          messageId = await deliver({
            convId,
            chatwootInboxId: INBOX_TEST,
            bot,
            messageId,
            checkpointer: saver,
            ledger: true,
          });
        expect(await runFallback(messageId as number, saver)).toBe(true);
        const copies = await threadCopies(saver, convId, messageId as number);
        expect(copies).toHaveLength(1);
        expect(copies[0]).toContain(TRANSCRIPT);
      },
    );

    // Known gap: a responder whose route kept nothing for a message a person holds, switched on before
    // the observer's delivery runs, still wins the election (nothing records that its route skipped
    // the media), so the observer appends the unread marker and no provider is asked. Fail-closed.
    test("a reader whose route kept nothing leaves the observer's append unread", async () => {
      const prod = agentOf.get(PROD_BOT) as bigint;
      await suDb.agent.update({
        where: { id: prod },
        data: { enabled: false },
      });
      const saver = new MemorySaver();
      let messageId = 0;
      try {
        messageId = await deliver({
          convId: 65,
          chatwootInboxId: INBOX_PROD,
          bot: PROD_BOT,
          human: true,
          checkpointer: saver,
          ledger: true,
        });
      } finally {
        await suDb.agent.update({
          where: { id: prod },
          data: { enabled: true },
        });
      }
      await deliver({
        convId: 65,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_WATCHER_BOT,
        messageId,
        human: true,
        checkpointer: saver,
        ledger: true,
      });
      const appends = await appendsOf(messageId);
      expect(appends).toHaveLength(1);
      expect(appends[0]?.text).toMatch(/áudio/);
      expect(appends[0]?.text).not.toContain(TRANSCRIPT);
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    // A watcher still inside its attach window is already delivered to: beside an activated test
    // responder whose gate consumes the message, the responder's route still writes it with what it
    // read.
    test("a consumed message beside a watcher still attaching is remembered with what it read", async () => {
      const row = inboxRow.get(INBOX_TEST) as bigint;
      const watcher = agentOf.get(TEST_WATCHER_BOT) as bigint;
      await activate(66, INBOX_TEST, TEST_WATCHER_BOT);
      const attached = await suDb.inboxObserver.findFirstOrThrow({
        where: { inboxId: row, agentId: watcher },
        select: { id: true, attachedAt: true },
      });
      await suDb.inboxObserver.update({
        where: { id: attached.id },
        data: { attachedAt: null },
      });
      try {
        await closedHours(TESTER_BOT, async () => {
          const messageId = await deliver({
            convId: 66,
            chatwootInboxId: INBOX_TEST,
            bot: TESTER_BOT,
          });
          const appends = await appendsOf(messageId);
          expect(appends).toHaveLength(1);
          expect(appends[0]?.text).toContain(TRANSCRIPT);
        });
      } finally {
        await suDb.inboxObserver.update({
          where: { id: attached.id },
          data: { attachedAt: attached.attachedAt },
        });
      }
    });

    // A test conversation not activated and held by the observer's bot has no reader: that delivery
    // runs as the responder's, whose gate consumes it, and nobody deferred an append to it, so it
    // reads and remembers nothing.
    test("a consumption with no elected reader appends nothing", async () => {
      const messageId = await deliver({
        convId: 62,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
        heldByBot: TEST_WATCHER_BOT,
      });
      expect(await appendsOf(messageId)).toEqual([]);
      expect(providers).toEqual({ stt: 0, vision: 0 });
    });

    // With no watcher beside it, nothing stood down for the turn: the gate's consumption leaves the
    // memory as a test agent always has.
    test("a test responder with no watcher keeps a consumed message out of the memory", async () => {
      await activate(55, INBOX_TEST_ALONE, TESTER_ALONE_BOT);
      await closedHours(TESTER_ALONE_BOT, async () => {
        const messageId = await deliver({
          convId: 55,
          chatwootInboxId: INBOX_TEST_ALONE,
          bot: TESTER_ALONE_BOT,
        });
        expect(await appendsOf(messageId)).toEqual([]);
        expect(providers).toEqual({ stt: 0, vision: 0 });
      });
    });

    // Not activated, the test responder is not the reader and its gate consumes the message: the
    // observer reads and appends, and the responder's route adds no second copy.
    test("a consumption on a route that is not the reader's leaves the append to the observer", async () => {
      const messageId = await deliver({
        convId: 56,
        chatwootInboxId: INBOX_TEST,
        bot: TEST_WATCHER_BOT,
      });
      await deliver({
        convId: 56,
        chatwootInboxId: INBOX_TEST,
        bot: TESTER_BOT,
        messageId,
      });
      const appends = await appendsOf(messageId);
      expect(appends.map((a) => a.agentId)).toEqual([
        agentOf.get(TEST_WATCHER_BOT) as bigint,
      ]);
      expect(providers).toEqual({ stt: 1, vision: 1 });
    });

    // An update of a voice note older than the binding is still emitted to the responder bound since:
    // the observer's refusal of it marks nothing, and stays the watcher's own.
    test("an observer's refusal of a late update of a message older than the binding marks nothing", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      try {
        await deliver({
          convId: 72,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          event: "message_updated",
          emittedAt: new Date(Date.now() - 3_600_000),
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect((await mirrorOf(72)).mediaRefusedThroughMessageId).toBeNull();
      } finally {
        await suDb.inbox.update({
          where: { id: row },
          data: { responderBoundAt: null },
        });
      }
    });

    // The watcher refuses while the readership is in dispute, the responder is then unbound and the
    // watcher's gate comes to allow: the late update of the same voice note is still not read by it.
    test("a watcher's refusal kept during a dispute holds for the late update of that message", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      const watcher = agentOf.get(PICKY_WATCHER_BOT) as bigint;
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: row },
        select: { agentId: true },
      });
      const settings = await suDb.agent.findUniqueOrThrow({
        where: { id: watcher },
        select: { settings: true },
      });
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      try {
        const emittedAt = new Date();
        const messageId = await deliver({
          convId: 70,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          emittedAt,
        });
        expect((await mirrorOf(70)).mediaRefusedThroughMessageId).toBeNull();
        await suDb.inbox.update({
          where: { id: row },
          data: { agentId: null, responderBoundAt: null },
        });
        await suDb.agent.update({
          where: { id: watcher },
          data: {
            settings: {
              ...(settings.settings as Record<string, unknown>),
              contactAuth: { enabled: false },
            },
          },
        });
        providers.stt = 0;
        providers.vision = 0;
        await deliver({
          convId: 70,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          messageId,
          event: "message_updated",
          emittedAt,
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
      } finally {
        await suDb.agent.update({
          where: { id: watcher },
          data: { settings: settings.settings ?? {} },
        });
        await suDb.inbox.update({
          where: { id: row },
          data: { agentId: before.agentId, responderBoundAt: null },
        });
      }
    });

    // A gate's yes belongs to the agent whose gate gave it, and answers only the late update of the
    // same message. On a conversation a person holds, the responder is the reader and runs no turn,
    // so its media pass asks its own gate, which refuses: another agent's yes for the message does
    // not answer for it, and neither does its own on a creation.
    test.each([
      ["another agent's yes remembered", 87],
      ["its own yes remembered", 88],
      ["nothing remembered", 89],
    ] as const)(
      "a creation on a reader with no verdict of its own asks its gate, %s",
      async (label, convId) => {
        const messageId = convId * 1_000 + 1;
        const remembered =
          label === "another agent's yes remembered"
            ? PLAIN_PROD_BOT
            : label === "its own yes remembered"
              ? PICKY_PROD_BOT
              : null;
        if (remembered !== null)
          rememberMediaAdmission(
            mediaAdmissionKey(
              tenantId,
              instanceId,
              messageId,
              agentOf.get(remembered) as bigint,
            ),
          );
        await deliver({
          convId,
          messageId,
          chatwootInboxId: INBOX_PICKY_PROD,
          bot: PICKY_PROD_BOT,
          human: true,
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        expect((await mirrorOf(convId)).mediaRefusedThroughMessageId).toBe(
          BigInt(messageId),
        );
      },
    );

    // The test responder's turn asks its gate on a conversation not activated, where it is not the
    // reader: the yes it gets is remembered for it alone, and no other agent's gate reads it.
    test("a test responder's yes outside an activation answers for no other agent", async () => {
      const messageId = 90_001;
      await deliver({
        convId: 90,
        messageId,
        chatwootInboxId: INBOX_TEST_OPEN,
        bot: OPEN_TESTER_BOT,
      });
      const admitted = (bot: number) =>
        mediaAlreadyAdmitted(
          mediaAdmissionKey(
            tenantId,
            instanceId,
            messageId,
            agentOf.get(bot) as bigint,
          ),
        );
      expect(admitted(OPEN_TESTER_BOT)).toBe(true);
      expect(admitted(OPEN_TEST_WATCHER_BOT)).toBe(false);
    });

    // The late update of a voice note the reader's gate refuses: the refusal's mark and nothing in
    // memory, and the update's row says the route put nothing there, so no fallback reads it as an append.
    test("a refused late update closes stating that its route remembered nothing", async () => {
      const messageId = 91_001;
      await deliver({
        convId: 91,
        messageId,
        chatwootInboxId: INBOX_PICKY_PROD,
        bot: PICKY_PROD_BOT,
        human: true,
        ledger: true,
      });
      await deliver({
        convId: 91,
        messageId,
        chatwootInboxId: INBOX_PICKY_PROD,
        bot: PICKY_PROD_BOT,
        human: true,
        ledger: true,
        event: "message_updated",
      });
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(91)).mediaRefusedThroughMessageId).toBe(
        BigInt(messageId),
      );
      expect(
        await suDb.chatwootWebhookDelivery.findFirst({
          where: { tenantId, conversationId: 91, event: "message_updated" },
          select: { status: true, routeRemembers: true },
        }),
      ).toEqual({ status: "PROCESSED", routeRemembers: false });
    });

    // A reading that could not finish (the provider failed) decides nothing, so the update's row goes
    // back to stating nothing rather than claiming the route chose to put nothing in memory, and to the
    // recovery, armed in the same write, instead of closing.
    test("a late update whose reading fails leaves its route's answer open, for the recovery", async () => {
      onProvider = async () => {
        throw new Error("provider down");
      };
      try {
        await deliver({
          convId: 92,
          messageId: 92_001,
          chatwootInboxId: INBOX_PROD,
          bot: PROD_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
        });
      } finally {
        onProvider = null;
      }
      expect(providers.stt).toBeGreaterThan(0);
      expect(
        await suDb.chatwootWebhookDelivery.findFirst({
          where: { tenantId, conversationId: 92, event: "message_updated" },
          select: { status: true, routeRemembers: true },
        }),
      ).toEqual({ status: "DEAD", routeRemembers: null });
      expect(await recoveryArmedFor(92)).toBe(true);
    });

    // A late update of a message older than the ledger keeps is read and then not taken up: that is a
    // decision with nothing left to remember, and it closes the row.
    test("a late update of a message past the ledger's window closes with nothing to remember", async () => {
      await deliver({
        convId: 107,
        messageId: 107_001,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        human: true,
        ledger: true,
        sentAt: new Date(Date.now() - LEDGER_READ_HORIZON_MS - 60 * 60 * 1000),
        event: "message_updated",
      });
      expect(providers.stt).toBeGreaterThan(0);
      expect(await appendsOf(107_001)).toEqual([]);
      expect(
        await suDb.chatwootWebhookDelivery.findFirst({
          where: { tenantId, conversationId: 107, event: "message_updated" },
          select: { status: true },
        }),
      ).toEqual({ status: "PROCESSED" });
    });

    // A live reading on a conversation the bot holds, with no turn on the ledger over the message:
    // ownership proves nothing, so the row goes to the recovery instead of closing, and the recovery's
    // replay, which no turn is coming for, remembers the words.
    test("a live late update on a conversation the bot holds goes to the recovery, which remembers", async () => {
      const at = {
        convId: 108,
        messageId: 108_001,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        heldByBot: PROD_BOT,
        ledger: true,
        event: "message_updated" as const,
      };
      await deliver(at);
      expect(providers.stt).toBeGreaterThan(0);
      expect(await appendsOf(108_001)).toEqual([]);
      expect(await recoveryArmedFor(108)).toBe(true);
      await deliver({ ...at, lateMediaUndecided: "hold" });
      expect(await appendsOf(108_001)).toHaveLength(1);
      expect(
        (
          await suDb.chatwootWebhookDelivery.findMany({
            where: { tenantId, conversationId: 108, event: "message_updated" },
            select: { status: true },
            orderBy: { id: "asc" },
          })
        ).map((r) => r.status),
      ).toEqual(["DEAD", "PROCESSED"]);
    });

    // A voice note with no url yet is still owed its words: the reading cannot happen, which decides
    // nothing, so the row goes to the recovery instead of closing as if the update brought no audio.
    test("a late update whose voice note has no url yet goes to the recovery", async () => {
      await deliver({
        convId: 105,
        messageId: 105_001,
        chatwootInboxId: INBOX_PROD,
        bot: PROD_BOT,
        human: true,
        ledger: true,
        noUrl: true,
        event: "message_updated",
      });
      expect(providers.stt).toBe(0);
      expect(
        await suDb.chatwootWebhookDelivery.findFirst({
          where: { tenantId, conversationId: 105, event: "message_updated" },
          select: { status: true },
        }),
      ).toEqual({ status: "DEAD" });
      expect(await recoveryArmedFor(105)).toBe(true);
    });

    // The put-back is a CAS on this attempt's own claim: one that lost (the row moved under it) arms
    // nothing, or the row someone else took would get a recovery of its own.
    test("a late update whose put-back lost its claim arms no recovery", async () => {
      onProvider = async () => {
        throw new Error("provider down");
      };
      const lost = appDb.$extends({
        query: {
          chatwootWebhookDelivery: {
            async updateMany({ args, query }) {
              const data = args.data as { status?: string };
              const where = args.where as { claimedAt?: unknown };
              if (data?.status === "DEAD" && where?.claimedAt !== undefined)
                return { count: 0 };
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      try {
        await deliver({
          convId: 103,
          messageId: 103_001,
          chatwootInboxId: INBOX_PROD,
          bot: PROD_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
          base: lost,
        });
      } finally {
        onProvider = null;
      }
      expect(providers.stt).toBeGreaterThan(0);
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, conversationId: 103, event: "message_updated" },
        select: { id: true, status: true },
      });
      expect(row.status).toBe("PROCESSING");
      expect(
        await suDb.schedulerJob.count({
          where: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            payload: { path: ["deliveryRowId"], equals: String(row.id) },
          },
        }),
      ).toBe(0);
    });

    // A watcher reader whose gate cannot be read at all, on a recovery's replay: no answer, so the note
    // goes back for the next attempt, with nothing sent to a provider and no refusal written.
    test("a replay whose watcher gate cannot be read leaves the note undecided and unmarked", async () => {
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockRejectedValue(new Error("injected: gate unreadable"));
      const readings: string[] = [];
      try {
        await deliver({
          convId: 93,
          messageId: 93_001,
          chatwootInboxId: INBOX_PICKY_READER,
          bot: PICKY_READER_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
          lateMediaUndecided: "hold",
          onLateMediaReading: (r) => readings.push(r),
        });
      } finally {
        gate.mockRestore();
      }
      expect(readings).toEqual(["undecided"]);
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(93)).mediaRefusedThroughMessageId).toBeNull();
    });

    // An endpoint that failed to answer decides nothing, live or on a replay: no mark, and the next
    // attempt (the recovery's, for a live update) asks again.
    const endpointFailed = {
      outcome: "error",
      reason: "timeout",
      stage: "endpoint",
      shared: false,
    } as const;
    test("a replay whose watcher gate endpoint fails leaves the note undecided and unmarked", async () => {
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockResolvedValue(endpointFailed as never);
      const readings: string[] = [];
      try {
        await deliver({
          convId: 94,
          messageId: 94_001,
          chatwootInboxId: INBOX_PICKY_READER,
          bot: PICKY_READER_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
          lateMediaUndecided: "hold",
          onLateMediaReading: (r) => readings.push(r),
        });
      } finally {
        gate.mockRestore();
      }
      expect(readings).toEqual(["undecided"]);
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(94)).mediaRefusedThroughMessageId).toBeNull();
    });

    // The reader here is an observer on an inbox with no responder: it remembers nothing, so its row
    // owes nothing and closes, as before this debt existed.
    test("a live update whose observer gate endpoint fails writes no mark and owes nothing", async () => {
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockResolvedValue(endpointFailed as never);
      try {
        await deliver({
          convId: 95,
          messageId: 95_001,
          chatwootInboxId: INBOX_PICKY_READER,
          bot: PICKY_READER_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
        });
      } finally {
        gate.mockRestore();
      }
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(95)).mediaRefusedThroughMessageId).toBeNull();
      expect(await recoveryArmedFor(95)).toBe(false);
    });

    test("a live update whose responder gate endpoint fails writes no mark and goes to the recovery", async () => {
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockResolvedValue(endpointFailed as never);
      try {
        await deliver({
          convId: 96,
          messageId: 96_001,
          chatwootInboxId: INBOX_PICKY_PROD,
          bot: PICKY_PROD_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
        });
      } finally {
        gate.mockRestore();
      }
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(96)).mediaRefusedThroughMessageId).toBeNull();
      expect(await recoveryArmedFor(96)).toBe(true);
    });

    // The watcher's own gate answered no: that is a decision even when the mark could not be read,
    // so a recovery's attempt keeps the refusal rather than leaving the note undecided.
    test("a replay whose watcher gate denies keeps the refusal with the mark unreadable", async () => {
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockResolvedValue({ ...endpointFailed, outcome: "denied" } as never);
      const readings: string[] = [];
      try {
        await deliver({
          convId: 97,
          messageId: 97_001,
          chatwootInboxId: INBOX_PICKY_READER,
          bot: PICKY_READER_BOT,
          human: true,
          ledger: true,
          event: "message_updated",
          lateMediaUndecided: "hold",
          onLateMediaReading: (r) => readings.push(r),
          base: markDownBase(),
        });
      } finally {
        gate.mockRestore();
      }
      expect(readings).toEqual(["no_words"]);
      expect(providers).toEqual({ stt: 0, vision: 0 });
      expect((await mirrorOf(97)).mediaRefusedThroughMessageId).toBe(97_001n);
    });

    // A production responder bound a moment ago whose delivery has not landed yet: the observer's
    // route elects the observer, whose gate refuses. That refusal is the watcher's own and marks
    // nothing, so the responder, which received the message, reads it under its own gate.
    test("an observer's refusal while the responder's delivery is in transit marks nothing", async () => {
      const row = inboxRow.get(INBOX_PICKY_WATCHER) as bigint;
      await suDb.inbox.update({
        where: { id: row },
        data: { responderBoundAt: new Date() },
      });
      try {
        const emittedAt = new Date();
        const messageId = await deliver({
          convId: 54,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PICKY_WATCHER_BOT,
          emittedAt,
        });
        expect(providers).toEqual({ stt: 0, vision: 0 });
        await deliver({
          convId: 54,
          chatwootInboxId: INBOX_PICKY_WATCHER,
          bot: PLAIN_PROD_BOT,
          messageId,
          emittedAt,
        });
        expect((await mirrorOf(54)).mediaRefusedThroughMessageId).toBeNull();
        expect(providers).toEqual({ stt: 1, vision: 1 });
        for (const l of await readingLines(54))
          expect(l.agentId).toBe(agentOf.get(PLAIN_PROD_BOT) as bigint);
      } finally {
        await suDb.inbox.update({
          where: { id: row },
          data: { responderBoundAt: null },
        });
      }
    });
  },
);
