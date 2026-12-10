import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import config from "@/config";
import { chatwootThreadId, contactInboxThreadId } from "@/graph/checkpointer";
import {
  clearTurnInFlight,
  isTurnInFlight,
  markTurnInFlight,
} from "@/graph/inflight";
import {
  armIngest,
  fallbackHandler,
  ingestFallbackKey,
  ingestHandler,
} from "@/graph/ingest-job";
import type { RuntimeDeps } from "@/graph/runtime";
import { FOLLOWUP_SKIP_SENTINEL } from "@/graph/silence";
import {
  clearTurnOwning,
  markTurnOwning,
  threadBusyForResetOn,
} from "@/graph/thread-claim";
import { buildThreadStateGraph } from "@/graph/thread-state";
import * as tenancy from "@/lib/tenancy";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import * as speaksModule from "@/modules/agents/speaks";
import { followUpDedupeKey } from "@/modules/channel-redirect/followup";
import { stashMediaAnnotation } from "@/modules/chatwoot/annotations";
import {
  ChatwootApiError,
  type ChatwootClient,
} from "@/modules/chatwoot/client";
import { CHATWOOT_PLATFORM_SENT_KEY } from "@/modules/chatwoot/constants";
import { drainStoredChatwootDeliveries } from "@/modules/chatwoot/delivery-queue";
import * as deliverySweepModule from "@/modules/chatwoot/delivery-sweep";
import {
  decideDoubtfulRows,
  retireCoveredDeliveries,
  returnUnconfirmedReplay,
} from "@/modules/chatwoot/delivery-sweep";
import * as humanTakeoverModule from "@/modules/chatwoot/human-takeover";
import { LEDGER_READ_HORIZON_MS } from "@/modules/chatwoot/ledger-retention";
import * as mediaReaderModule from "@/modules/chatwoot/media-reader";
import { TURN_BEARING_EVENT } from "@/modules/chatwoot/normalize";
import * as reconcileModule from "@/modules/chatwoot/reconcile";
import {
  announceUnanswered,
  deliveryRecoveryDedupeKey,
  MAX_RECOVERY_AGE_MS,
  MAX_RECOVERY_ATTEMPTS,
  putRowBack,
  recoverStrandedDelivery,
  recoveryAgeCeilingMs,
  registerDeliveryRecoveryHandler,
  runRecoveryJob,
} from "@/modules/chatwoot/recover-delivery";
import * as webhookModule from "@/modules/chatwoot/webhook";
import { mediaRefusalKey } from "@/modules/contact-auth/media-refusal";
import * as contactAuthService from "@/modules/contact-auth/service";
import {
  clearContactAuthState,
  rememberMediaRefusal,
} from "@/modules/contact-auth/state";
import * as failureNoteModule from "@/modules/conversations/failure-note";
import * as watermarkModule from "@/modules/debounce/watermark";
import { claimReplyBurst } from "@/modules/debounce/watermark";
import { recoverySubjectOf } from "@/modules/flowlog/alerts";
import * as flowlogModule from "@/modules/flowlog/service";
import { JOB_DEATH_LEVEL } from "@/modules/scheduler/lanes";
import {
  type ClaimedJob,
  claimDueTrafficJobs,
} from "@/modules/scheduler/service";
import {
  getDeadLetterHandler,
  getJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { burnSchedulerJobId } from "../utils/scheduler";
import { HandoffThenThrowModel } from "../utils/scripted-models";

// Answering the customer whose delivery a process death stranded: the sweep leaves the ledger row
// DEAD and the message unanswered, and this file pins the recovery all the way to a reply reaching
// Chatwoot.
//
// The stub Chatwoot is the seam every caller uses (`deps.makeClient`), so the recovery's REST read
// (the page that ENDS at the stranded message id) is exercised up to the socket; a mocked module
// would only prove the call happened.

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

// Burned from `scheduler_jobs_id_seq`, never a literal: tests/utils/scheduler.ts says why.
let phantomJobId = 0n;

const CHATWOOT_INBOX_ID = 71;
// An inbox BOUND to an agent that has no `ChatwootAgentBot` row: the persona was never provisioned,
// or its row was deleted out of band. Deliveries still reach it, through another persona's route.
const NO_PERSONA_INBOX = 72;
// An inbox the mirror knows and NOBODY is bound to: the `no_agent` case, whose operator-facing line
// the delivery path writes.
const UNBOUND_INBOX = 73;
const OBSERVED_INBOX = 75;
const AGENT_BOT_ID = 11;
const OBSERVER_BOT_ID = 13;
const REPLY = "Desculpe a demora, estou aqui!";
// When the customer wrote, in epoch seconds. An hour ago rather than a fixed literal: it has to be
// inside `MAX_RECOVERY_AGE_MS` for the recovery to run at all, and far enough from `now` that a
// `lastInboundAt` stamped from the recovery's own clock cannot pass for it.
const SENT_AT = Math.floor(Date.now() / 1000) - 3600;

let tenantId = 0n;
let agentDbId = 0n;
let secondAgentDbId = 0n;
let watcherAgentDbId = 0n;
let observedInboxDbId = 0n;
let instanceId = 0n;
let inboxDbId = 0n;
let deliverySeq = 0;

const sysCtx = (t: bigint): TenantContext => ({
  tenantId: t,
  userId: null,
  role: "TENANT_ADMIN",
});

const threadOf = (convId: number) =>
  chatwootThreadId(tenantId, instanceId, convId);

interface Stub {
  // NonNullable, because it is optional on `RuntimeDeps` and every stub here supplies it: a test
  // that wraps it needs `Parameters<...>` to resolve.
  makeClient: NonNullable<RuntimeDeps["makeClient"]>;
  sent: Array<[number, string]>;
  // Private notes, which is where a guardrail announces a decision the customer never sees.
  notes: Array<[number, string]>;
  asked: Array<[number, number | undefined]>;
}

// A Chatwoot that holds one page of history and records what was posted back to it.
//
// `conv` is the LIVE conversation the recovery reads first, in the fork's `GET /conversations/:id`
// shape: `id` is the display id, `status` a string, the assignee under `meta`, no `contact_inbox`.
// It defaults to an unassigned pending conversation whose newest event IS the message.
function stubChatwoot(opts: {
  page?: unknown;
  // What the UNANCHORED read returns — the newest page, which is what says whether the customer has
  // written again since the strand. Defaults to the anchored page, which is the ordinary case: a
  // conversation whose newest message still IS the stranded one.
  recent?: unknown;
  // Runs on the ANCHORED read, which is inside the recovery's awaits: the window between the
  // conversation load at the top and the fence before the handoff. A test uses it to move the world
  // the way a webhook arriving right then would.
  onAnchoredRead?: () => Promise<void>;
  // What the unanchored read returns from the SECOND call on. There are exactly two on a recovery
  // that reaches a turn — the recovery's own freshness read, then `shouldPost`'s — so this is how a
  // test puts a message into the window between them.
  recentAfterFirst?: unknown;
  // What the catch-up read (`?after=`) returns: the fork's listing by id, which carries the
  // reactions its paged reads leave out.
  caughtUp?: unknown;
  throwOnRead?: boolean;
  // Every read of the messages fails once a send was refused: the reconciliation read included.
  failReadAfterRefusedSend?: boolean;
  // The Nth send and every one after it are rejected: a Chatwoot that accepts the first balloon of a
  // split reply and refuses the rest.
  failSendFrom?: number;
  conv?: {
    // A snapshot with no `meta` at all: Chatwoot saying nothing about who holds it.
    noMeta?: boolean;
    customAttributes?: Record<string, unknown>;
    labels?: string[];
    groupType?: string;
    // Under `meta`, where the REST view renders it.
    channel?: string;
    // The snapshot's own version, `updated_at`.
    updatedAt?: number;
    status?: string;
    assigneeType?: string | null;
    assigneeId?: number | null;
    lastActivityAt?: number;
    // The inbox the live conversation names, when it is not the shared one.
    inboxId?: number;
  };
}): Stub {
  const sent: Array<[number, string]> = [];
  const notes: Array<[number, string]> = [];
  const asked: Array<[number, number | undefined]> = [];
  let unanchored = 0;
  let sends = 0;
  let refusedSend = false;
  const c = opts.conv ?? {};
  const client = {
    getConversation: async (conversationId: number) => {
      if (opts.throwOnRead) throw new Error("connect ECONNREFUSED");
      return {
        id: conversationId,
        status: c.status ?? "pending",
        inbox_id: c.inboxId ?? CHATWOOT_INBOX_ID,
        last_activity_at: c.lastActivityAt ?? SENT_AT,
        timestamp: c.lastActivityAt ?? SENT_AT,
        ...(c.customAttributes
          ? { custom_attributes: c.customAttributes }
          : {}),
        ...(c.labels ? { labels: c.labels } : {}),
        ...(c.groupType ? { group_type: c.groupType } : {}),
        ...(c.updatedAt !== undefined ? { updated_at: c.updatedAt } : {}),
        meta: c.noMeta
          ? undefined
          : {
              ...(c.assigneeType != null
                ? {
                    assignee_type: c.assigneeType,
                    assignee: { id: c.assigneeId, name: "outro" },
                  }
                : { assignee: null }),
              sender: { id: 77, name: "Cliente" },
              ...(c.channel ? { channel: c.channel } : {}),
            },
      };
    },
    getMessages: async (
      conversationId: number,
      o?: { before?: number; after?: number },
    ) => {
      if (opts.throwOnRead || (opts.failReadAfterRefusedSend && refusedSend))
        throw new Error("connect ECONNREFUSED");
      if (o?.after !== undefined) return opts.caughtUp ?? { payload: [] };
      asked.push([conversationId, o?.before]);
      if (o?.before === undefined) {
        unanchored += 1;
        if (unanchored > 1 && opts.recentAfterFirst !== undefined)
          return opts.recentAfterFirst;
        return opts.recent ?? opts.page ?? { payload: [] };
      }
      await opts.onAnchoredRead?.();
      return opts.page ?? { payload: [] };
    },
    sendMessage: async (conversationId: number, content: string) => {
      sends += 1;
      if (opts.failSendFrom !== undefined && sends >= opts.failSendFrom) {
        refusedSend = true;
        throw new Error("chatwoot 502");
      }
      sent.push([conversationId, content]);
      return {};
    },
    toggleTyping: async () => ({}),
    // The guardrail announces its own decision as a private note. Absent, a tripped guardrail throws
    // and the turn reads as a provider failure rather than as the policy decision it is.
    sendPrivateNote: async (conversationId: number, content: string) => {
      notes.push([conversationId, content]);
      return {};
    },
    // Best-effort context reads a turn makes. Present so the stub is a Chatwoot that ANSWERS them
    // rather than one that is missing them: their absence is swallowed by the turn's own catch, and
    // a failure there would look like a passing test.
    listLabels: async () => [],
    listCustomAttributeDefinitions: async () => [],
    kanbanTaskForConversation: async () => null,
  } as unknown as ChatwootClient;
  return { makeClient: async () => client, sent, notes, asked };
}

// `turns` counts how many times a model was built, which is how many turns actually ran. The gate
// decides BEFORE the turn, so a recovery that lets a conversation through on a gate it should have
// closed is visible here even when the turn's own late re-check catches it afterwards and nothing
// reaches the customer.
function depsWith(
  stub: Stub,
  turns: { built: number } = { built: 0 },
): RuntimeDeps {
  return {
    makeClient: stub.makeClient,
    makeModel: () => {
      turns.built += 1;
      return new FakeListChatModel({ responses: [REPLY] });
    },
    checkpointer: new MemorySaver(),
    sleep: async () => {},
  };
}

// One incoming message, in the shape the REST read returns it: `message_type` as an INTEGER (the
// divergence from the webhook wire that `messageTypeOf` exists for), and `inbox_id` as a scalar
// beside it, which the fork's `api/v1/models/_message.json.jbuilder` renders on every message.
function pageWith(
  msgs: Array<{
    id: number;
    content: string;
    createdAt?: number;
    // A reply a PERSON wrote in the composer: public outgoing with a `user` sender. It is what the
    // third-party boundary sees, and nothing here changes attribution.
    byUser?: boolean;
    // The channel refused it: Chatwoot keeps the row with the provider's error.
    refused?: string;
    // Posted by this platform under a user sender (a case opening, say), marked as such.
    platformSent?: boolean;
    // A public outgoing reply from the agent bot with this Chatwoot id.
    byBot?: number;
  }>,
  // `null` drops the key, which is what a Chatwoot that does not render it looks like from here.
  inboxId: number | null = CHATWOOT_INBOX_ID,
) {
  return {
    payload: msgs.map((m) => ({
      id: m.id,
      content: m.content,
      message_type: m.byUser || m.byBot !== undefined ? 1 : 0,
      private: false,
      ...(inboxId !== null ? { inbox_id: inboxId } : {}),
      // Epoch SECONDS, as the REST read gives it.
      created_at: m.createdAt ?? SENT_AT,
      sender:
        m.byBot !== undefined
          ? { id: m.byBot, name: "Bot", type: "agent_bot" }
          : m.byUser
            ? { id: 41, name: "Ana", type: "user" }
            : { id: 77, name: "Cliente", type: "contact" },
      attachments: [],
      ...(m.refused || m.platformSent
        ? {
            content_attributes: {
              ...(m.refused ? { external_error: m.refused } : {}),
              ...(m.platformSent ? { [CHATWOOT_PLATFORM_SENT_KEY]: true } : {}),
            },
          }
        : {}),
    })),
  };
}

// The same page, for a message whose whole content is a voice note the STT has since transcribed.
// `content` is empty, as it is on the wire for an audio: the words live on the attachment, which is
// what makes the write-back update the only readable form the message ever takes.
function audioPageWith(
  msgs: Array<{
    id: number;
    transcript: string;
    createdAt?: number;
    // Text beside the audio. Empty is the ordinary voice note; a command-looking string is the case
    // where the command fence would fire on a message that was never a command.
    content?: string;
  }>,
  inboxId: number = CHATWOOT_INBOX_ID,
) {
  return {
    payload: msgs.map((m) => ({
      id: m.id,
      content: m.content ?? "",
      message_type: 0,
      private: false,
      inbox_id: inboxId,
      created_at: m.createdAt ?? SENT_AT,
      sender: { id: 77, name: "Cliente", type: "contact" },
      attachments: [
        {
          id: 5000 + m.id,
          file_type: "audio",
          data_url: "https://chat.recover.example/audio.ogg",
          // NOTE: UNDER `meta`, where the REST message list carries an eager pass's write-back (the
          // webhook carries it at the top level). The recovery reads REST, so the webhook spelling
          // here would pass a rebuild that cannot work.
          meta: { transcribed_text: m.transcript },
        },
      ],
    })),
  };
}

// SETTLED and scoped. `emitFlowEvent` is fire-and-forget, and several cases assert that NO line was
// written, which a raw read passes for the wrong reason; the helper waits for the in-flight writes
// instead of polling for an arrival. Scoped by conversation, or it answers with a neighbour's row.
async function deliveryLines(convDbId: bigint) {
  return flowLogRows(suDb, {
    orderBy: { id: "asc" },
    where: { tenantId, stage: "delivery", conversationId: convDbId },
    select: { level: true, source: true, agentId: true, detail: true },
  });
}

async function seedConversation(
  convId: number,
  over: {
    assigneeType?: string | null;
    assigneeId?: number | null;
    lastEventAt?: Date;
    status?: string;
    redirectOriginDisplayId?: number | null;
    redirectOriginAt?: number;
    // The mirror's inbox FK, nullable in the schema and left null by every event that named no
    // inbox (`upsertInbox` returns null, and the create writes it). Overridable so the recovery can
    // be asked what it rebuilds from a mirror that never learned the route.
    inboxId?: bigint | null;
  } = {},
) {
  return suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: over.status ?? "pending",
      assigneeType: over.assigneeType ?? null,
      assigneeId: over.assigneeId ?? null,
      inboxId: over.inboxId === undefined ? inboxDbId : over.inboxId,
      threadId: threadOf(convId),
      lastEventAt: over.lastEventAt ?? new Date(),
      contactInboxId: 71_000 + convId,
      redirectOriginDisplayId: over.redirectOriginDisplayId ?? null,
      // Stamped with the pairing, as the mirror always does: a pairing reaches the row from a
      // webhook, and every webhook carries the `updated_at` that orders it. A fixture that sets one
      // without the other is a row production cannot produce.
      chatwootRedirectOriginAt:
        over.redirectOriginDisplayId != null
          ? (over.redirectOriginAt ?? SENT_AT)
          : null,
    },
    select: { id: true },
  });
}

// The ledger row exactly as the sweep leaves it: terminal on DEAD, naming a conversation and a
// message and holding no payload.
async function seedDeadDelivery(over: {
  conversationId: number | null;
  inboundMessageId?: number | null;
  attempts?: number;
  status?: "DEAD" | "PROCESSING" | "PROCESSED";
  // How long ago THIS application inserted the row, which is not when the customer wrote.
  receivedAgoMs?: number;
  // The route the delivery arrived on, as the live path records it. Null (the default) is a row an
  // older build wrote, where the recovery falls back to the inbox's persona.
  routeAgentBotId?: number | null;
  // Whether the receiver recorded that route as an OBSERVER's.
  routeObserved?: boolean | null;
  // The event the delivery carried. `message_created` by default; `message_updated` is the write-back
  // that brought a voice note's transcription.
  event?: string;
  // The inbox's binding generation when the delivery was received. Undefined is a row an older build
  // wrote, which carries none.
  bindingGeneration?: number | null;
  // Whether the update arrived with its voice note unread, as the receiver recorded it. Undefined is
  // a row that says nothing (any other event, or an older build).
  lateMediaUnread?: boolean | null;
}): Promise<bigint> {
  deliverySeq += 1;
  const row = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `rec-${process.pid}-${deliverySeq}`,
      event: over.event ?? "message_created",
      status: over.status ?? "DEAD",
      receivedAt: new Date(Date.now() - (over.receivedAgoMs ?? 60 * 60 * 1000)),
      claimedAt: new Date(Date.now() - 60 * 60 * 1000),
      attempts: over.attempts ?? 0,
      conversationId: over.conversationId,
      inboundMessageId:
        over.inboundMessageId === undefined ? 9301 : over.inboundMessageId,
      routeAgentBotId: over.routeAgentBotId ?? null,
      routeObserved: over.routeObserved ?? null,
      bindingGeneration: over.bindingGeneration ?? null,
      lateMediaUnread: over.lateMediaUnread ?? null,
    },
    select: { id: true },
  });
  return row.id;
}

async function ledger(rowId: bigint) {
  return suDb.chatwootWebhookDelivery.findUniqueOrThrow({
    where: { id: rowId },
    select: { status: true, attempts: true },
  });
}

// Whether a send that could not be confirmed marked the row.
async function marked(rowId: bigint): Promise<boolean> {
  return (
    (
      await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: rowId },
        select: { sendUnconfirmedAt: true },
      })
    ).sendUnconfirmedAt !== null
  );
}

// Every status a ledger row takes while `run` runs, each with whether a send that could not be
// confirmed already marked the row at that instant, recorded by a trigger on the table and dropped after.
async function statusesOf<T>(
  rowId: bigint,
  run: () => Promise<T>,
): Promise<{ result: T; seen: { status: string; decided: boolean }[] }> {
  const audit = `audit_${process.pid}_${rowId}`;
  await suDb.$executeRawUnsafe(
    `CREATE TABLE ${audit} (seq bigserial, status text, decided boolean)`,
  );
  await suDb.$executeRawUnsafe(`
    CREATE FUNCTION ${audit}() RETURNS trigger SECURITY DEFINER AS $$
    BEGIN
      INSERT INTO ${audit} (status, decided)
        SELECT NEW.status::text, NEW.send_unconfirmed_at IS NOT NULL;
      RETURN NULL;
    END $$ LANGUAGE plpgsql`);
  await suDb.$executeRawUnsafe(
    `CREATE TRIGGER ${audit} AFTER UPDATE OF status ON chatwoot_webhook_deliveries FOR EACH ROW WHEN (NEW.id = ${rowId} AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION ${audit}()`,
  );
  try {
    const result = await run();
    const seen: { status: string; decided: boolean }[] =
      await suDb.$queryRawUnsafe(
        `SELECT status, decided FROM ${audit} ORDER BY seq`,
      );
    return { result, seen };
  } finally {
    await suDb.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS ${audit} ON chatwoot_webhook_deliveries`,
    );
    await suDb.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${audit}()`);
    await suDb.$executeRawUnsafe(`DROP TABLE IF EXISTS ${audit}`);
  }
}

describe.skipIf(!dbUp)("recovering a delivery the sweep gave up on", () => {
  beforeAll(async () => {
    phantomJobId = await burnSchedulerJobId(suDb);
    // NOTE: registered as src/index.ts does at boot, and read back through `getJobHandler` so an
    // unregistered handler fails here. Not undone: the registry is process-global
    // (tests/utils/job-registry.ts), but this is the PRODUCTION handler, and unregistering would
    // leave the registrar's module latch set, so a later caller would silently register nothing.
    registerDeliveryRecoveryHandler();
    const t = await suDb.tenant.create({
      data: { name: "REC", slug: `rec-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 71,
      baseUrl: "https://chat.recover.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        // NOTE: debounce OFF so the reply is inline and assertable; the debounced path has its own
        // test below. channelRedirect ON because the follow-up ladder arms off the event, not the
        // mirror, so it is where a rebuilt body with a stale pairing shows. The entry inbox is a
        // number no fixture uses.
        settings: {
          debounce: { enabled: false },
          channelRedirect: {
            enabled: true,
            widgetInboxId: CHATWOOT_INBOX_ID,
            entryInboxId: 74,
            chatFollowupEnabled: true,
          },
        },
      },
    });
    agentDbId = agent.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: AGENT_BOT_ID,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `rec-route-${process.pid}`,
        name: "Atendente",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: CHATWOOT_INBOX_ID,
        name: "Suporte",
        agentId: agent.id,
      },
    });
    inboxDbId = inbox.id;
    const orphan = await suDb.agent.create({
      data: {
        tenantId,
        name: "Sem persona",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: { debounce: { enabled: false } },
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: NO_PERSONA_INBOX,
        name: "Sem persona",
        agentId: orphan.id,
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: UNBOUND_INBOX,
        name: "Sem agente",
      },
    });
    // A SECOND persona, complete with its own Chatwoot bot: what an operator rebinds an inbox TO.
    // It has a bot of its own so a rebind is only that — swapping which persona answers — rather
    // than also hitting the persona-less refusal, which is a different case with its own tests.
    const second = await suDb.agent.create({
      data: {
        tenantId,
        name: "Segunda persona",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: { debounce: { enabled: false } },
      },
    });
    secondAgentDbId = second.id;
    // A WATCHER and the inbox it only observes: no responder, so the recovery has nothing to derive
    // a route from and must take the one the delivery arrived on.
    const watcher = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora",
        systemPrompt: "Você observa.",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        mode: "monitoring",
        settings: { debounce: { enabled: false } },
      },
    });
    watcherAgentDbId = watcher.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: watcher.id,
        chatwootAgentBotId: OBSERVER_BOT_ID,
        accessToken: encryptJson("BOT3"),
        webhookSecret: encryptJson("S3"),
        webhookRouteTokenHash: `rec-route3-${process.pid}`,
        name: "Observadora",
      },
    });
    const observed = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: OBSERVED_INBOX,
        name: "Humanos",
      },
    });
    observedInboxDbId = observed.id;
    await suDb.inboxObserver.create({
      // Older than any delivery these tests seed (an hour back), so the binding predates them.
      data: {
        tenantId,
        inboxId: observed.id,
        agentId: watcher.id,
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: second.id,
        chatwootAgentBotId: AGENT_BOT_ID + 1,
        accessToken: encryptJson("BOT2"),
        webhookSecret: encryptJson("S2"),
        webhookRouteTokenHash: `rec-route2-${process.pid}`,
        name: "Segunda persona",
      },
    });
  });

  afterAll(async () => {
    if (!dbUp) return;
    for (const table of [
      "execution_logs",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "conversations",
      "contacts",
      "inboxes",
      "chatwoot_agent_bots",
      "agent_tool_selections",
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

  test("the customer gets the answer the strand owed them", async () => {
    const convId = 8901;
    const messageId = 9401;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("recovered");
    // NOTE: the assertion about the customer: a reply reached the conversation nothing was going to
    // answer.
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
  });

  // The bug it catches: the recovery held its reservation on the thread until the turn returned, so
  // every rewrite of the channel at the end of the replayed turn read it as another invoke and left
  // what it was there to take out.
  test("a replayed turn's end-of-turn rewrite of the thread is not refused by the recovery's own hold", async () => {
    const convId = 8891;
    const messageId = 9391;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
    });
    const checkpointer = new MemorySaver();
    let answered = 0;
    // A reply that is only the silence token: the turn sends nothing and takes the token back out.
    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        ...depsWith(stub),
        makeModel: () => {
          const answer = async () => {
            answered += 1;
            return new AIMessage(FOLLOWUP_SKIP_SENTINEL);
          };
          return {
            invoke: answer,
            bindTools: () => ({ invoke: answer }),
          } as unknown as BaseChatModel;
        },
        checkpointer,
      },
    });
    // The model answered with the token, so a thread without it is the rollback's doing, not an
    // invoke that failed before writing one.
    expect(answered).toBe(1);
    expect(outcome).toBe("superseded");
    expect(stub.sent).toEqual([]);
    const graphKey = contactInboxThreadId(
      tenantId,
      instanceId,
      71_000 + convId,
    );
    const messages = ((
      (
        await buildThreadStateGraph(checkpointer).getState({
          configurable: { thread_id: graphKey },
        })
      ).values as { messages?: BaseMessage[] }
    )?.messages ?? []) as BaseMessage[];
    // Positive control: the replay wrote the thread, so an empty read would measure nothing.
    expect(messages.some((m) => m.getType() === "human")).toBe(true);
    expect(
      messages.filter((m) =>
        JSON.stringify(m.content).includes(FOLLOWUP_SKIP_SENTINEL),
      ),
    ).toEqual([]);
    expect(isTurnInFlight(graphKey)).toBe(false);
    expect(isTurnInFlight(threadOf(convId))).toBe(false);
  });

  describe("a conversation the mirror never learned", () => {
    // A recovery teaches the shared inbox the channel the live read names, so a case that reads
    // WhatsApp puts the inbox back, or every later case in the file inherits the shorter ceiling.
    async function keepingInboxChannel(run: () => Promise<void>) {
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true, metadataAt: true },
      });
      try {
        await run();
      } finally {
        await suDb.inbox.update({ where: { id: inboxDbId }, data: before });
      }
    }

    // The mirror failing is how a first message strands, so the conversation it belonged to has no
    // row: the recovery reads it from Chatwoot instead of giving up on exactly those customers.
    const contactOf = async (chatwootContactId: number, name?: string) =>
      suDb.contact.upsert({
        where: {
          tenantId_chatwootInstanceId_chatwootContactId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootContactId,
          },
        },
        create: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootContactId,
          ...(name !== undefined ? { name } : {}),
        },
        update: name !== undefined ? { name } : {},
        select: { id: true },
      });
    const dropContact = (chatwootContactId: number) =>
      suDb.contact.deleteMany({
        where: { tenantId, chatwootInstanceId: instanceId, chatwootContactId },
      });
    // The delivery path mirrors these conversations and the contact Chatwoot names, and the contact
    // id is the stub's for every test in this file.
    afterEach(async () => {
      await suDb.conversation.deleteMany({
        where: {
          tenantId,
          chatwootConversationId: { gte: 7310, lte: 7346 },
        },
      });
      await dropContact(77);
    });

    test("is answered from Chatwoot's own reading, and the mirror learns it", async () => {
      const convId = 7310;
      const messageId = 7810;
      // A contact the mirror never saw: an earlier test's conversation may have mirrored this one.
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      expect(outcome).toBe("recovered");
      expect(stub.sent).toEqual([[convId, REPLY]]);
      expect(await ledger(rowId)).toEqual({
        status: "PROCESSED",
        attempts: 1,
      });
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { id: true, contactInboxId: true },
      });
      // A first contact: no other conversation names its pairing, so the turn is the conversation's.
      expect(mirrored.contactInboxId).toBeNull();
      // ...and the row is linked to the contact Chatwoot named, with its identity, so a contact gate
      // has someone to ask about.
      const linked = await suDb.conversation.findFirstOrThrow({
        where: { id: mirrored.id },
        select: {
          contact: { select: { chatwootContactId: true, name: true } },
        },
      });
      expect(linked.contact).toEqual({
        chatwootContactId: 77,
        name: "Cliente",
      });
      const lines = await deliveryLines(mirrored.id);
      expect(
        lines.map((l) => (l.detail as { outcome?: string }).outcome),
      ).toContain("recovered");
    });

    // A replay of a conversation the mirror never had creates the row on its way, and a decision the
    // recovery writes after the delivery path could not is filed under it.
    test("files the decision of an unmirrored replay under the conversation it mirrored", async () => {
      const convId = 7346;
      const messageId = 7846;
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: {
          ...depsWith(stub),
          makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
        },
      });
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { id: true },
      });

      expect(outcome).toBe("unconfirmed");
      expect(
        (await deliveryLines(mirrored.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
    });

    test("takes the contact's pairing from its other conversation on the same inbox", async () => {
      const convId = 7311;
      const messageId = 7811;
      const contact = await contactOf(77);
      const earlier = await seedConversation(7312);
      await suDb.conversation.update({
        where: { id: earlier.id },
        data: { contactId: contact.id, contactInboxId: 71_555 },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "voltei" }]),
      });
      const saver = new MemorySaver();
      const outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: { ...depsWith(stub), checkpointer: saver },
      });
      expect(outcome).toBe("recovered");
      // The memory the contact's next conversations read, not one only this conversation has.
      const tuple = await saver.getTuple({
        configurable: {
          thread_id: contactInboxThreadId(tenantId, instanceId, 71_555),
        },
      });
      expect(tuple).toBeDefined();
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { contactInboxId: true },
      });
      expect(mirrored.contactInboxId).toBe(71_555);
      await suDb.conversation.deleteMany({
        where: { tenantId, chatwootConversationId: { in: [convId, 7312] } },
      });
      await dropContact(77);
    });

    test("takes no pairing when the contact's conversations name two", async () => {
      const convId = 7313;
      const messageId = 7813;
      const contact = await contactOf(77);
      for (const [other, pairing] of [
        [7314, 71_601],
        [7315, 71_602],
      ] as const) {
        const row = await seedConversation(other);
        await suDb.conversation.update({
          where: { id: row.id },
          data: { contactId: contact.id, contactInboxId: pairing },
        });
      }
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { contactInboxId: true },
      });
      expect(mirrored.contactInboxId).toBeNull();
      await suDb.conversation.deleteMany({
        where: {
          tenantId,
          chatwootConversationId: { in: [convId, 7314, 7315] },
        },
      });
      await dropContact(77);
    });

    test("takes no pairing from the contact's conversation on another inbox", async () => {
      // A pairing is per inbox: borrowing one from another inbox would write this turn into the
      // memory of a channel the customer never wrote on.
      const convId = 7320;
      const messageId = 7820;
      const contact = await contactOf(77);
      const elsewhere = await seedConversation(7321, {
        inboxId: observedInboxDbId,
      });
      await suDb.conversation.update({
        where: { id: elsewhere.id },
        data: { contactId: contact.id, contactInboxId: 71_701 },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { contactInboxId: true },
      });
      expect(mirrored.contactInboxId).toBeNull();
      await suDb.conversation.deleteMany({
        where: { tenantId, chatwootConversationId: { in: [convId, 7321] } },
      });
      await dropContact(77);
    });

    test("takes the pairing two of the contact's conversations share", async () => {
      const convId = 7322;
      const messageId = 7822;
      const contact = await contactOf(77);
      for (const other of [7323, 7324]) {
        const row = await seedConversation(other);
        await suDb.conversation.update({
          where: { id: row.id },
          data: { contactId: contact.id, contactInboxId: 71_702 },
        });
      }
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      const mirrored = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { contactInboxId: true },
      });
      expect(mirrored.contactInboxId).toBe(71_702);
      await suDb.conversation.deleteMany({
        where: {
          tenantId,
          chatwootConversationId: { in: [convId, 7323, 7324] },
        },
      });
      await dropContact(77);
    });

    test("links a contact the mirror already has without restating its identity", async () => {
      const convId = 7312;
      const messageId = 7812;
      await contactOf(77, "Nome mais novo");
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: {
          contact: { select: { chatwootContactId: true, name: true } },
        },
      });
      // Read at the stranded message's clock, Chatwoot's "Cliente" must not overwrite a newer name.
      expect(row.contact).toEqual({
        chatwootContactId: 77,
        name: "Nome mais novo",
      });
      await suDb.conversation.deleteMany({
        where: { tenantId, chatwootConversationId: convId },
      });
      await dropContact(77);
    });

    test("carries the conversation's attributes, labels and type into the row it creates", async () => {
      const convId = 7313;
      const messageId = 7813;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: {
          customAttributes: { plano: "ouro" },
          labels: ["vip"],
          groupType: "group",
        },
      });
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      // What a contact gate's label and attribute rules read, from Chatwoot rather than empty.
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: {
          customAttributes: true,
          labels: true,
          conversationType: true,
        },
      });
      expect(row.customAttributes).toEqual({ plano: "ouro" });
      expect(row.labels).toEqual(["vip"]);
      expect(row.conversationType).toBe("group");
    });

    test("states no redirect pairing it never read, and marks its facts for the row it creates", async () => {
      // Only the mirror knows the pairing, and a webhook can store one after the re-read; a null
      // here would clear it. The facts are read before that webhook, so they create and never update.
      const convId = 7326;
      const messageId = 7826;
      // No conversation of an earlier test may lend this contact a pairing.
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { labels: ["vip"], lastActivityAt: SENT_AT + 600 },
      });
      const real = webhookModule.processChatwootDelivery;
      const path = spyOn(webhookModule, "processChatwootDelivery");
      path.mockImplementation((p) => real(p));
      let handed: Parameters<typeof real>[0] | undefined;
      try {
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: depsWith(stub),
          }),
        ).toBe("recovered");
        handed = path.mock.calls[0]?.[0];
      } finally {
        path.mockRestore();
      }
      expect(handed).toBeDefined();
      expect(handed?.normalized.redirectOriginDisplayId).toBeUndefined();
      expect(handed?.normalized.factsOnCreateOnly).toBe(true);
      // The row it creates is stamped no older than the reading those facts came from.
      expect(handed?.normalized.createActivityAt).toBe(SENT_AT + 600);
    });

    test("leaves a memory-only replay DEAD when no pairing names the memory it owes", async () => {
      // A transcription replay is owed to the contact's shared memory; with no row and nothing to
      // inherit it would settle with the words remembered nowhere.
      const convId = 7327;
      const messageId = 7827;
      // No conversation of an earlier test may lend this contact a pairing.
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        event: "message_updated",
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("leaves it DEAD too when a webhook created the row without a pairing during the reads", async () => {
      const convId = 7328;
      const messageId = 7828;
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        event: "message_updated",
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        onAnchoredRead: async () => {
          await suDb.conversation.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootConversationId: convId,
              status: "pending",
              inboxId: inboxDbId,
              threadId: threadOf(convId),
              lastEventAt: new Date(),
            },
          });
        },
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("leaves a memory-only replay DEAD rather than send it to an inherited pairing", async () => {
      // An inherited pairing is an inference; a webhook storing another one after the re-read would
      // leave the words in the wrong memory, so a replay owed only to memory waits for a stored one.
      const convId = 7329;
      const messageId = 7829;
      await dropContact(77);
      const contact = await contactOf(77);
      const sibling = await seedConversation(7330);
      await suDb.conversation.update({
        where: { id: sibling.id },
        data: { contactId: contact.id, contactInboxId: 71_729 },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        event: "message_updated",
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("leaves a reply replay DEAD when a takeover turns it into memory no pairing names", async () => {
      // The row owed a reply, so the memory-only guard does not stop it; a person holding the
      // conversation now closes the gate, and what is left is memory with nowhere stored to hold it.
      const convId = 7332;
      const messageId = 7832;
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { status: "open", assigneeType: "User", assigneeId: 41 },
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unreachable");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    });

    test("keeps it DEAD on the next attempt, when the row the first attempt created has no pairing", async () => {
      // The first attempt mirrors the conversation; the second finds that row, which still names no
      // memory, and the words are still owed.
      const convId = 7333;
      const messageId = 7833;
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { status: "open", assigneeType: "User", assigneeId: 41 },
      });
      const attempt = () =>
        recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        });
      expect(await attempt()).toBe("unreachable");
      expect(
        await suDb.conversation.findFirst({
          where: { tenantId, chatwootConversationId: convId },
          select: { contactInboxId: true },
        }),
      ).toEqual({ contactInboxId: null });
      // The first attempt left the row owing memory only, so the second is refused before its claim.
      expect(await attempt()).toBe("unrecoverable");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    });

    test("puts it back to DEAD on a row that exists without a pairing, not only on the attempt that creates one", async () => {
      const convId = 7334;
      const messageId = 7834;
      await dropContact(77);
      // The mirror's row is the state the recovery reads, so the takeover is on it.
      const seeded = await seedConversation(convId);
      await suDb.conversation.update({
        where: { id: seeded.id },
        data: {
          status: "open",
          assigneeType: "User",
          assigneeId: 41,
          contactInboxId: null,
        },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { status: "open", assigneeType: "User", assigneeId: 41 },
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unreachable");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    });

    test.each([
      [7335, "Channel::Whatsapp", "unrecoverable"],
      [7336, "Channel::Api", "recovered"],
    ] as const)(
      "a conversation the mirror never learned takes its ceiling from the live channel (%i, %s)",
      async (convId, channel, outcome) => {
        await keepingInboxChannel(async () => {
          // No mirror row: the channel Chatwoot names is all there is, and the refusal still reaches
          // the team (the hand-over takes the route's persona).
          await dropContact(77);
          const messageId = convId + 500;
          const rowId = await seedDeadDelivery({
            conversationId: convId,
            inboundMessageId: messageId,
            receivedAgoMs: 2 * 60 * 60 * 1000,
            routeAgentBotId: AGENT_BOT_ID,
            routeObserved: false,
          });
          const stub = stubChatwoot({
            page: pageWith([
              {
                id: messageId,
                content: "oi, alguém aí?",
                createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
              },
            ]),
            conv: { channel },
          });
          expect(
            await recoverStrandedDelivery({
              tenantId,
              deliveryRowId: rowId,
              base: appDb,
              deps: depsWith(stub),
            }),
          ).toBe(outcome);
          expect(stub.sent).toEqual(
            outcome === "recovered" ? [[convId, REPLY]] : [],
          );
          // Refused on the receipt, before any message is read.
          if (outcome === "unrecoverable") expect(stub.asked).toEqual([]);
        });
      },
    );

    test.each([
      ["an older build wrote, with no route", null],
      ["whose route bot was re-provisioned since", 999],
    ] as const)(
      "an unmirrored WhatsApp row %s keeps six hours",
      async (_, routeBot) => {
        await keepingInboxChannel(async () => {
          // Nothing could hand a refusal over (no inbox and no route bot to post as), so it is answered
          // late rather than left with the bot.
          const convId = routeBot === null ? 7344 : 7345;
          const messageId = convId + 500;
          await dropContact(77);
          const rowId = await seedDeadDelivery({
            conversationId: convId,
            inboundMessageId: messageId,
            receivedAgoMs: 2 * 60 * 60 * 1000,
            routeAgentBotId: routeBot,
            routeObserved: routeBot === null ? null : false,
          });
          const stub = stubChatwoot({
            page: pageWith([
              {
                id: messageId,
                content: "oi",
                createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
              },
            ]),
            conv: { channel: "Channel::Whatsapp" },
          });
          expect(
            await recoverStrandedDelivery({
              tenantId,
              deliveryRowId: rowId,
              base: appDb,
              deps: depsWith(stub),
            }),
          ).toBe("recovered");
          expect(stub.sent).toEqual([[convId, REPLY]]);
        });
      },
    );

    test("refuses on the live channel a message the customer wrote two hours ago, unmirrored, though its webhook arrived late", async () => {
      await keepingInboxChannel(async () => {
        // The receipt is recent, so only the check on the customer's clock can refuse it, and with no
        // mirror row the live conversation is what names the channel there too.
        const convId = 7343;
        const messageId = 7843;
        await dropContact(77);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          receivedAgoMs: 10 * 60 * 1000,
          routeAgentBotId: AGENT_BOT_ID,
          routeObserved: false,
        });
        const stub = stubChatwoot({
          page: pageWith([
            {
              id: messageId,
              content: "oi",
              createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
            },
          ]),
          conv: { channel: "Channel::Whatsapp" },
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: depsWith(stub),
          }),
        ).toBe("unrecoverable");
        expect(stub.sent).toEqual([]);
      });
    });

    test("refuses a WhatsApp reply the customer wrote ninety minutes ago, though its webhook arrived late", async () => {
      // The receipt is recent, so the check before the network lets it through; the live read
      // carries the customer's own clock, and the mirror names the channel.
      const convId = 7338;
      const messageId = 7838;
      const waInbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7338,
          name: "WhatsApp late",
          channelType: "Channel::Whatsapp",
        },
        select: { id: true },
      });
      const conv = await seedConversation(convId);
      await suDb.conversation.update({
        where: { id: conv.id },
        data: { inboxId: waInbox.id },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        receivedAgoMs: 10 * 60 * 1000,
      });
      const stub = stubChatwoot({
        page: pageWith([
          {
            id: messageId,
            content: "oi",
            createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
          },
        ]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("refuses a WhatsApp reply past ninety minutes from the mirror, and hands the conversation over", async () => {
      const convId = 7337;
      const messageId = 7837;
      const waInbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7337,
          name: "WhatsApp",
          channelType: "Channel::Whatsapp",
        },
        select: { id: true },
      });
      // The stranded message reopened it in Chatwoot; the mirror never heard.
      const conv = await seedConversation(convId, {
        inboxId: waInbox.id,
        status: "resolved",
        lastEventAt: new Date((SENT_AT - 600) * 1000),
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        receivedAgoMs: 2 * 60 * 60 * 1000,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(stub.asked).toEqual([]);
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
      // Refused after the live state was reconciled, so the hand-over below does not read a stale
      // `resolved` as somebody else's decision.
      expect(
        (
          await suDb.conversation.findUniqueOrThrow({
            where: { id: conv.id },
            select: { status: true },
          })
        ).status,
      ).toBe("pending");
      // The job is still what says so: refused, the conversation goes to the team as unanswered
      // instead of sitting with the bot.
      const result = await runRecoveryJob(
        {
          id: phantomJobId,
          tenantId,
          kind: "DELIVERY_RECOVERY",
          payload: { deliveryRowId: String(rowId) },
          attempts: 0,
          claimSeq: 0,
        },
        appDb,
        depsWith(stub),
      );
      expect(result.outcome).toBe("done");
      expect(stub.sent).toEqual([]);
      expect(
        (await deliveryLines(conv.id)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "unanswered"]]);
    });

    test("refuses on the route's WhatsApp inbox when the mirror row named no inbox", async () => {
      // The recovery fills the mirror's null inbox from the route, so that is the channel the
      // hand-over reads, and the check on the customer's clock reads it too.
      const convId = 7339;
      const messageId = 7839;
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true },
      });
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { channelType: "Channel::Whatsapp" },
      });
      try {
        const conv = await seedConversation(convId, { inboxId: null });
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          receivedAgoMs: 2 * 60 * 60 * 1000,
        });
        const stub = stubChatwoot({
          page: pageWith([
            {
              id: messageId,
              content: "oi",
              createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
            },
          ]),
          // No channel on the live read: the route's inbox is what names it.
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: depsWith(stub),
          }),
        ).toBe("unrecoverable");
        expect(stub.sent).toEqual([]);
        expect(
          (
            await suDb.conversation.findUniqueOrThrow({
              where: { id: conv.id },
              select: { inboxId: true },
            })
          ).inboxId,
        ).toBe(inboxDbId);
      } finally {
        await suDb.inbox.update({ where: { id: inboxDbId }, data: before });
      }
    });

    test("retries a WhatsApp delivery past ninety minutes whose live snapshot did not parse", async () => {
      // Nothing was reconciled, so a terminal refusal would hand the stale mirror to the hand-over.
      const convId = 7340;
      const messageId = 7840;
      const waInbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7340,
          name: "WhatsApp unparsed",
          channelType: "Channel::Whatsapp",
        },
        select: { id: true },
      });
      await seedConversation(convId, { inboxId: waInbox.id });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        receivedAgoMs: 2 * 60 * 60 * 1000,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });
      const inner = stub.makeClient;
      const deps: RuntimeDeps = {
        ...depsWith(stub),
        makeClient: async (...a: Parameters<Stub["makeClient"]>) => {
          const c = (await inner(...a)) as unknown as Record<string, unknown>;
          const orig = c.getConversation as (
            id: number,
          ) => Promise<Record<string, unknown>>;
          c.getConversation = async (id: number) => {
            const r = await orig(id);
            delete r.status;
            return r;
          };
          return c as never;
        },
      };
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps,
        }),
      ).toBe("unreachable");
      expect(stub.sent).toEqual([]);
    });

    test("refuses a WhatsApp reply whose mirror row a webhook created during the reads", async () => {
      // Not mirrored at the load, mirrored by the time the customer's clock is read: the hand-over
      // reads that row, so the ceiling does too.
      const convId = 7341;
      const messageId = 7841;
      await dropContact(77);
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true },
      });
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { channelType: "Channel::Whatsapp" },
      });
      try {
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          receivedAgoMs: 2 * 60 * 60 * 1000,
        });
        const stub = stubChatwoot({
          page: pageWith([
            {
              id: messageId,
              content: "oi",
              createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
            },
          ]),
          onAnchoredRead: async () => {
            await suDb.conversation.create({
              data: {
                tenantId,
                chatwootInstanceId: instanceId,
                chatwootConversationId: convId,
                status: "pending",
                inboxId: inboxDbId,
                threadId: threadOf(convId),
                lastEventAt: new Date(),
              },
            });
          },
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: depsWith(stub),
          }),
        ).toBe("unrecoverable");
        expect(stub.sent).toEqual([]);
      } finally {
        await suDb.inbox.update({ where: { id: inboxDbId }, data: before });
      }
    });

    test("refuses on the live channel when the mirror's inbox never learned its own", async () => {
      const convId = 7342;
      const messageId = 7842;
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true, metadataAt: true },
      });
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { channelType: null, metadataAt: null },
      });
      try {
        await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          receivedAgoMs: 2 * 60 * 60 * 1000,
        });
        const stub = stubChatwoot({
          page: pageWith([
            {
              id: messageId,
              content: "oi",
              createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
            },
          ]),
          conv: { channel: "Channel::Whatsapp" },
        });
        expect(
          await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: depsWith(stub),
          }),
        ).toBe("unrecoverable");
        expect(stub.sent).toEqual([]);
      } finally {
        await suDb.inbox.update({ where: { id: inboxDbId }, data: before });
      }
    });

    test("a WhatsApp delivery that owes only memory keeps six hours", () => {
      const row = {
        routeObserved: false,
        event: TURN_BEARING_EVENT,
        owesMemoryOnly: null as boolean | null,
      };
      expect(recoveryAgeCeilingMs(row, "Channel::Whatsapp")).toBe(
        90 * 60 * 1000,
      );
      expect(
        recoveryAgeCeilingMs(
          { ...row, owesMemoryOnly: true },
          "Channel::Whatsapp",
        ),
      ).toBe(MAX_RECOVERY_AGE_MS);
      expect(recoveryAgeCeilingMs(row, "Channel::Api")).toBe(
        MAX_RECOVERY_AGE_MS,
      );
    });

    test("positions the contact it states at the live reading, even on a row a webhook created meanwhile", async () => {
      const convId = 7331;
      const messageId = 7831;
      await dropContact(77);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { lastActivityAt: SENT_AT + 900 },
        // A conversation event that named no contact.
        onAnchoredRead: async () => {
          await suDb.conversation.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootConversationId: convId,
              status: "pending",
              inboxId: inboxDbId,
              threadId: threadOf(convId),
              lastEventAt: new Date(),
            },
          });
        },
      });
      const real = webhookModule.processChatwootDelivery;
      const path = spyOn(webhookModule, "processChatwootDelivery");
      path.mockImplementation((p) => real(p));
      let handed: Parameters<typeof real>[0] | undefined;
      try {
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        });
        handed = path.mock.calls[0]?.[0];
      } finally {
        path.mockRestore();
      }
      expect(handed?.normalized.contact?.id).toBe(77);
      expect(handed?.normalized.createActivityAt).toBe(SENT_AT + 900);
    });

    test("leaves a mirrored conversation's attributes to the events that stored them", async () => {
      // The body is filed at the stranded message's clock, so attributes restated in it would land on
      // the row as that old a reading, over what the events stored. The mirror keeps its own.
      const convId = 7325;
      const messageId = 7825;
      const conv = await seedConversation(convId, {
        lastEventAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });
      await suDb.conversation.update({
        where: { id: conv.id },
        data: { customAttributes: { plano: "prata" }, labels: ["antigo"] },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { customAttributes: { plano: "ouro" }, labels: ["vip"] },
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      const row = await suDb.conversation.findFirstOrThrow({
        where: { id: conv.id },
        select: { customAttributes: true, labels: true },
      });
      expect(row).toEqual({
        customAttributes: { plano: "prata" },
        labels: ["antigo"],
      });
    });

    test("teaches an inbox that never learned its channel the one Chatwoot renders", async () => {
      const convId = 7310;
      const messageId = 7810;
      const before = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true, metadataAt: true },
      });
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { channelType: null, metadataAt: null },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { channel: "Channel::Whatsapp" },
      });
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      const inbox = await suDb.inbox.findUniqueOrThrow({
        where: { id: inboxDbId },
        select: { channelType: true },
      });
      expect(inbox.channelType).toBe("Channel::Whatsapp");
      await suDb.inbox.update({ where: { id: inboxDbId }, data: before });
    });

    test("creates the row with the version its state was read at", async () => {
      const convId = 7311;
      const messageId = 7811;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const version = SENT_AT + 1800.25;
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { updatedAt: version },
      });
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      // A delayed event older than the snapshot then loses to it, instead of reading as newer.
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { chatwootStatusAt: true },
      });
      expect(row.chatwootStatusAt).toBe(version);
    });

    test("repairs the route and contact of a row a webhook created during the reads", async () => {
      const convId = 7316;
      const messageId = 7816;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        // A conversation event that named no inbox and no contact, newer than the stranded message.
        onAnchoredRead: async () => {
          await suDb.conversation.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootConversationId: convId,
              status: "pending",
              inboxId: null,
              threadId: threadOf(convId),
              lastEventAt: new Date(),
            },
          });
        },
      });
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      const row = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: {
          inboxId: true,
          contact: { select: { chatwootContactId: true } },
        },
      });
      expect(row.inboxId).toBe(inboxDbId);
      // The event that created it named no contact either, and the contact gate fails closed
      // without one.
      expect(row.contact?.chatwootContactId).toBe(77);
    });

    test("is not answered when Chatwoot does not say who holds it", async () => {
      const convId = 7315;
      const messageId = 7815;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { noMeta: true },
      });
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unreachable");
      expect(stub.sent).toEqual([]);
    });

    test("is not answered when Chatwoot says a person holds it", async () => {
      const convId = 7316;
      const messageId = 7816;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
        conv: { status: "open", assigneeType: "User", assigneeId: 41 },
      });
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      expect(stub.sent).toEqual([]);
    });
  });

  // A STRANDED REACTION NO PAGED READ CARRIES. The fork keeps a reaction on a
  // `before` page only when the message it reacts to is in that page of the same conversation, so a
  // reaction to an older message reads as deleted there. The catch-up read finds it, and the
  // customer's turn happens instead of the row being settled as unrecoverable.
  test("a stranded reaction the anchored page leaves out is still recovered", async () => {
    const convId = 8746;
    const messageId = 9746;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const earlier = pageWith([{ id: messageId - 5, content: "obrigada!" }]);
    const reaction = {
      payload: [
        {
          ...(pageWith([{ id: messageId, content: "❤️" }]).payload[0] ?? {}),
          content_attributes: { is_reaction: true },
        },
      ],
    };
    const stub = stubChatwoot({
      page: earlier,
      recent: earlier,
      caughtUp: reaction,
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  // What the catch-up read found is part of the freshness answer. Two
  // stranded reactions the default page leaves out: recovering the older one would answer it after
  // the customer reacted again, so it is refused like any older message.
  test("a newer reaction only the catch-up read carries still counts as the customer writing again", async () => {
    const convId = 8748;
    const messageId = 9748;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const earlier = pageWith([{ id: messageId - 5, content: "obrigada!" }]);
    const reactionRow = (id: number, emoji: string) => ({
      ...(pageWith([{ id, content: emoji }]).payload[0] ?? {}),
      content_attributes: { is_reaction: true },
    });
    const stub = stubChatwoot({
      page: earlier,
      recent: earlier,
      caughtUp: {
        payload: [
          reactionRow(messageId, "❤️"),
          reactionRow(messageId + 2, "😂"),
        ],
      },
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
  });

  // A FULL catch-up read stops short of the newest page, so it is no
  // coverage. Merged, it would place the stranded reaction inside what was seen while a newer
  // message sat in the gap; left out, the newest page says the reaction is more than a page behind.
  test("a full catch-up read is not coverage for the freshness check", async () => {
    const convId = 8749;
    const messageId = 9749;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    // The newest page holds only our own reply; the customer's newer message sits in the gap.
    const newest = {
      payload: pageWith([{ id: messageId + 500, content: "ok" }]).payload.map(
        (m) => ({ ...m, message_type: 1 }),
      ),
    };
    const caught = pageWith(
      Array.from({ length: 100 }, (_, i) => ({
        id: messageId + i,
        content: i === 0 ? "❤️" : "…",
      })),
    );
    const stub = stubChatwoot({
      page: newest,
      recent: newest,
      caughtUp: {
        payload: caught.payload.map((m, i) =>
          i === 0
            ? { ...m, content_attributes: { is_reaction: true } }
            : { ...m, message_type: 2 },
        ),
      },
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
  });

  // The other half: a full read of newer REACTIONS the default page leaves
  // out, over a newest page that reaches below the stranded one: the page alone would look covered
  // and fresh, and the reactions the read carried are what says the customer went on.
  test("a full catch-up read of newer reactions refuses the replay", async () => {
    const convId = 8750;
    const messageId = 9850;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const older = pageWith([{ id: messageId - 5, content: "obrigada!" }]);
    const caught = pageWith(
      Array.from({ length: 100 }, (_, i) => ({
        id: messageId + i,
        content: "❤️",
      })),
    );
    const stub = stubChatwoot({
      page: older,
      recent: older,
      caughtUp: {
        payload: caught.payload.map((m) => ({
          ...m,
          content_attributes: { is_reaction: true },
        })),
      },
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
  });

  // A RECOVERY THAT DELIVERED HALF AN ANSWER IS STILL A SETTLED ROW. A second pass cannot post the
  // rest: the first pass claimed the handled watermark (monotonic CAS) before the first balloon, so
  // `shouldPost` supersedes it, and keeping the row would spend every attempt, one model call each,
  // on that silence. So the missing half is a badge on the conversation, and the row is PROCESSED.
  test("a reply that arrived in half settles the row and leaves a badge", async () => {
    const convId = 8996;
    const messageId = 9496;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      // NOTE: fails the second balloon AND the consolidated retry of the remainder.
      failSendFrom: 2,
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        makeClient: stub.makeClient,
        makeModel: () =>
          new FakeListChatModel({
            responses: ["Olá!\n\nJá te respondo.\n\nUm instante."],
          }),
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    });

    expect(outcome).toBe("recovered");
    // NOTE: what reached the customer: the first balloon, once.
    expect(stub.sent).toEqual([[convId, "Olá!"]]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
    // And the half that did not, said where an operator sees it.
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { lastError: true },
    });
    expect(conv.lastError).toContain("incompleta");
  });

  // A REPLY WHOSE SEND CANNOT BE CONFIRMED IS NOT AN ANSWER. Chatwoot refused it and the
  // reconciliation read failed, so it may or may not be with the customer: the row goes back to the
  // loss list, without a retry that would answer twice if it landed.
  test("a reply whose send cannot be confirmed leaves the row on the list", async () => {
    const convId = 9016;
    const messageId = 9516;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      failSendFrom: 1,
      failReadAfterRefusedSend: true,
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        makeClient: stub.makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    });

    expect(outcome).toBe("unconfirmed");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { lastError: true },
    });
    expect(conv.lastError).toContain("não foi possível confirmar");
  });

  // The same doubt on a transfer's closing line, sent on the way out of a turn whose next model call
  // threw: the throw alone is retried, but a retry here would send the line twice if it landed.
  test("a transfer line that cannot be confirmed before a throw leaves the row on the list without a retry", async () => {
    const convId = 9017;
    const messageId = 9517;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "quero falar com alguém" }]),
      failSendFrom: 1,
      failReadAfterRefusedSend: true,
    });
    const client = await stub.makeClient({} as never);
    let transferred = false;
    const withTransfer = {
      ...(client as unknown as Record<string, unknown>),
      toggleStatus: async () => {
        transferred = true;
        return {};
      },
    } as unknown as ChatwootClient;

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        makeClient: async () => withTransfer,
        makeModel: () =>
          new HandoffThenThrowModel(
            "Vou te encaminhar para o time.",
          ) as unknown as BaseChatModel,
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    });

    expect(transferred).toBe(true);
    expect(stub.sent).toEqual([]);
    expect(outcome).toBe("unconfirmed");
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
  });

  // THE REPLAY'S ROW NEVER PASSES THROUGH PROCESSED. Nothing revisits that state, so a worker that
  // exits between the delivery path closing the row and the recovery putting it back would drop it
  // from the worklist for good. Every status the row takes is recorded by a trigger, and the row is
  // decided before it leaves PROCESSING.
  test.each([
    ["a reply", 9028, "reply"],
    ["a transfer line sent before a throw", 9029, "transfer-throws"],
  ] as const)(
    "%s whose send cannot be confirmed puts the replay's row back without closing it",
    async (_name, convId, model) => {
      const messageId = convId + 500;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "quero falar com alguém" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const client = await stub.makeClient({} as never);
      const withTransfer = {
        ...(client as unknown as Record<string, unknown>),
        toggleStatus: async () => ({}),
      } as unknown as ChatwootClient;
      // Whether the row was decided before the replay's own settlement returns it, i.e. by the hook the
      // runtime awaits before it releases the turn's claim.
      const realReturn = deliverySweepModule.returnUnconfirmedReplay;
      const atReturn: { decided: boolean | null } = { decided: null };
      const returning = spyOn(
        deliverySweepModule,
        "returnUnconfirmedReplay",
      ).mockImplementation(async (args) => {
        if (atReturn.decided === null) atReturn.decided = await marked(rowId);
        return realReturn(args);
      });
      const { result: outcome, seen } = await statusesOf(rowId, () =>
        recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: {
            makeClient:
              model === "reply" ? stub.makeClient : async () => withTransfer,
            makeModel: () =>
              model === "reply"
                ? new FakeListChatModel({ responses: ["Olá!"] })
                : (new HandoffThenThrowModel(
                    "Vou te encaminhar para o time.",
                  ) as unknown as BaseChatModel),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        }),
      ).finally(() => returning.mockRestore());

      expect(atReturn.decided).toBe(true);
      expect(outcome).toBe("unconfirmed");
      expect(seen).toEqual([
        { status: "PROCESSING", decided: false },
        { status: "DEAD", decided: true },
      ]);
      expect(
        (await deliveryLines(conv.id)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "unconfirmed"]]);
    },
  );

  // The sweep can return a slow replay's row to DEAD before the replay's own settlement does, and a
  // confirmed answer can then correct it to PROCESSED. The recovery's fallback for a row it did not
  // return itself marks the doubt and leaves that correction alone. Left
  // DEAD, with every mark of the delivery path and of the message's settlement refused, the row is
  // marked where the sweep put it, so a later replay does not post again.
  test.each([
    ["an answer corrected", 9058, true],
    ["nothing corrected", 9059, false],
  ] as const)(
    "a replay whose row the sweep returned and %s ends where that left it",
    async (_label, convId, correct) => {
      const messageId = convId + 500;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "quero falar com alguém" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const realReturn = deliverySweepModule.returnUnconfirmedReplay;
      let hooked = 0;
      const hooking = correct
        ? null
        : spyOn(deliverySweepModule, "decideDoubtfulRows").mockImplementation(
            async () => {
              hooked += 1;
              throw new Error("mark not stored");
            },
          );
      // The message's settlement is refused as well, which otherwise marks the DEAD rows it covers.
      const settling = correct
        ? null
        : spyOn(
            deliverySweepModule,
            "retireCoveredDeliveries",
          ).mockRejectedValue(new Error("settlement not stored"));
      let corrected = 0;
      const returning = spyOn(
        deliverySweepModule,
        "returnUnconfirmedReplay",
      ).mockImplementation(async (args) => {
        // The sweep reports the row lost, then an answer that did land corrects it.
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { status: "DEAD" },
        });
        if (correct)
          corrected = (
            await suDb.chatwootWebhookDelivery.updateMany({
              where: { id: rowId, status: "DEAD" },
              data: { status: "PROCESSED", processedAt: new Date() },
            })
          ).count;
        return realReturn(args);
      });
      const outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: {
          makeClient: stub.makeClient,
          makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
          checkpointer: new MemorySaver(),
          sleep: async () => {},
        },
      }).finally(() => {
        returning.mockRestore();
        hooking?.mockRestore();
        settling?.mockRestore();
      });

      expect(corrected).toBe(correct ? 1 : 0);
      expect(hooked > 0).toBe(!correct);
      expect(outcome).toBe("unconfirmed");
      expect((await ledger(rowId)).status).toBe(correct ? "PROCESSED" : "DEAD");
      expect(await marked(rowId)).toBe(true);
    },
  );

  // A REPLY A PERSON ALREADY WROTE SETTLES THE ROW. The recovered turn rereads the page, finds the
  // agent's reply above the stranded message, and stops: `answered-elsewhere` is `taken-over` without
  // the attribution change. Outside `TURN_SETTLED`, the row would go back to DEAD and a conversation a
  // person just answered would be listed as lost.
  test("a message a person already answered settles the row", async () => {
    const convId = 8997;
    const messageId = 9497;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([
        { id: messageId, content: "tem alguém?" },
        // NOTE: the human agent answered while the delivery was stranded. The attribution does NOT
        // change: if it did, the ownership recheck would close first with `taken-over`.
        {
          id: messageId + 1,
          content: "oi, sou a Ana do suporte",
          byUser: true,
        },
      ]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        makeClient: stub.makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    });

    expect(outcome).toBe("recovered");
    // NOTE: nothing is said over the person...
    expect(stub.sent).toEqual([]);
    // NOTE: ...and the row is closed instead of going back to the lost list.
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
  });

  // The same reply, on a replay whose row the sweep took back mid-turn and another turn's doubtful send
  // marked: the replay's last write is refused, so it reports nothing recovered and the row stays on
  // the loss list.
  test("a replay whose close is refused by another turn's mark reports nothing recovered", async () => {
    const convId = 9061;
    const messageId = 9561;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([
        { id: messageId, content: "tem alguém?" },
        {
          id: messageId + 1,
          content: "oi, sou a Ana do suporte",
          byUser: true,
        },
      ]),
    });
    const realRetire = deliverySweepModule.retireCoveredDeliveries;
    let marked = 0;
    const retiring = spyOn(
      deliverySweepModule,
      "retireCoveredDeliveries",
    ).mockImplementation(async (args) => {
      if (marked === 0)
        marked = (
          await suDb.chatwootWebhookDelivery.updateMany({
            where: { id: rowId, status: "PROCESSING" },
            data: { status: "DEAD", sendUnconfirmedAt: new Date() },
          })
        ).count;
      return realRetire(args);
    });
    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        makeClient: stub.makeClient,
        makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    }).finally(() => retiring.mockRestore());

    expect(marked).toBe(1);
    expect(outcome).toBe("superseded");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("DEAD");
  });

  // The same person's reply, on a delivery whose first attempt took the reply claim before it died.
  // The replay stands down on that claim before its model, and the claim alone does not say the reply
  // went out: the reply a person wrote is what settles the row, and without it the row stays DEAD.
  // A newer customer message decides whether to post, not whether this one was answered.
  test.each([
    ["a person answered", 9011, true, false, "PROCESSED"],
    ["a person's reply the channel refused", 9015, "refused", false, "DEAD"],
    ["the platform posted as a user", 9018, "platform", false, "DEAD"],
    [
      "the bot the delivery arrived on replied",
      9019,
      "route-bot",
      false,
      "DEAD",
    ],
    [
      "a person answered and the open-message read fails",
      9014,
      true,
      "read-fails",
      "PROCESSED",
    ],
    [
      "a person answered and the customer wrote again",
      9013,
      true,
      true,
      "PROCESSED",
    ],
    ["nobody answered", 9012, false, false, "DEAD"],
  ] as const)(
    "a delivery whose first attempt took the claim settles when %s",
    async (_label, convId, personReplied, variant, expected) => {
      const wroteAgain = variant === true;
      const messageId = convId + 500;
      const conv = await seedConversation(convId);
      await suDb.conversation.update({
        where: { id: conv.id },
        data: { replyClaimFloorMessageId: 0 },
      });
      const claim = await claimReplyBurst({
        tenantId,
        conversationDbId: conv.id,
        toMessageId: messageId,
        maxHandledAllowed: messageId - 1,
        messageIds: [messageId],
        initiatedBy: "automatic",
        base: appDb,
      });
      expect(claim.won).toBe(true);
      // After a rebind, the responder's route a delivery arrived on is a bot other than the inbox's
      // persona, and its acknowledgement is not an answer from somebody else.
      const routeBot = AGENT_BOT_ID + 7;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        ...(personReplied === "route-bot"
          ? { routeAgentBotId: routeBot, routeObserved: false }
          : {}),
      });
      const answered = [
        { id: messageId, content: "tem alguém?" },
        ...(personReplied
          ? [
              {
                id: messageId + 1,
                content: "oi, sou a Ana do suporte",
                ...(personReplied === "route-bot"
                  ? { byBot: routeBot }
                  : { byUser: true }),
                ...(personReplied === "refused"
                  ? { refused: "Message failed to send" }
                  : {}),
                ...(personReplied === "platform" ? { platformSent: true } : {}),
              },
            ]
          : []),
      ];
      // The newer message arrives after the recovery's own freshness read, so it reaches the
      // stand-down's read and not the recovery's.
      const stub = stubChatwoot({
        page: pageWith(answered),
        ...(wroteAgain
          ? {
              recentAfterFirst: pageWith([
                ...answered,
                { id: messageId + 2, content: "e amanhã, tem horário?" },
              ]),
            }
          : {}),
      });
      // The open-message read is the post gate's alone: whether a person answered is read off the page.
      const selection =
        variant === "read-fails"
          ? spyOn(watermarkModule, "readSelectionState").mockRejectedValue(
              new Error("selection read failed"),
            )
          : null;
      try {
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: {
            makeClient: stub.makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        });
      } finally {
        selection?.mockRestore();
      }

      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).toBe(expected);
    },
  );

  // A TURN STOPPED BEFORE THE INVOKE SETTLES THE ROW, BECAUSE THE INGESTION HAS THE MESSAGE.
  // `taken-over-unread`: nothing read the message, and the ingestion the receiver arms in the SAME
  // pass stores it (if it cannot arm, the receiver throws, which reaches here as `turnThrew`). Kept
  // out of `TURN_SETTLED`, the row would go back to DEAD with the watermark already advanced, and no
  // later attempt could post.
  test("a takeover that stops the turn before the invoke settles the row, because the ingestion has the message", async () => {
    const convId = 8998;
    const messageId = 9498;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }]),
    });
    let leituras = 0;

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: {
        ...depsWith(stub),
        ownershipRead: async () => {
          leituras += 1;
          return { ours: false, closed: { outcome: "taken_over" } };
        },
      },
    });

    // NOTE: the read really happened; without this the test passes with the whole gate removed.
    expect(leituras).toBeGreaterThan(0);
    // NOTE: nothing is said over the person who took over...
    expect(stub.sent).toEqual([]);
    // NOTE: ...and the row CLOSES, because the message is stored. DEAD with the watermark already
    // advanced would list the conversation as lost with no later attempt able to answer.
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
    expect(outcome).toBe("recovered");
  });

  test("a conversation the mirror still calls resolved is answered anyway", async () => {
    // An incoming message on a resolved conversation REOPENS it in the fork
    // (`Message#reopen_resolved_conversation`: `pending` on a bot inbox, `open` otherwise), and the
    // delivery that would have mirrored that is the one that died. Built from the mirror alone, the
    // body says `resolved`, `shouldBotHandle` refuses, and a recovery is reported that answered nobody.
    const convId = 8926;
    const messageId = 9429;
    const conv = await seedConversation(convId, {
      status: "resolved",
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "voltei" }]),
      // NOTE: what Chatwoot holds: the reopen already happened there.
      conv: { status: "pending" },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);

    // The mirror is REPAIRED, not merely bypassed: every gate downstream reads this row, so
    // leaving it on `resolved` would hand the next delivery the same wrong answer.
    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      select: { status: true },
    });
    expect(row.status).toBe("pending");
  });

  test("a route whose agent has no persona bot is refused, not answered loosely", async () => {
    // `agentBotChatwootId` is null for an inbox bound to an agent with no `ChatwootAgentBot`.
    // Passing the null on is worse than refusing: `heldByAnotherParty` cannot compare ids, the gate
    // goes LOOSE, and another AgentBot's conversation reads as ours; a real client without the
    // persona's token refuses by name, so the cost is a model call and a recovery reported anyway.
    // A live delivery never reaches this state: its `agentBotId` is the route token's bot.
    const convId = 8950;
    const messageId = 9450;
    await seedConversation(convId, {
      inboxId: null,
      assigneeType: "AgentBot",
      assigneeId: AGENT_BOT_ID + 500,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], NO_PERSONA_INBOX),
      conv: { assigneeType: "AgentBot", assigneeId: AGENT_BOT_ID + 500 },
    });
    const turns = { built: 0 };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect(turns.built).toBe(0);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("the same refusal holds when nobody else owns the conversation", async () => {
    // Not narrowed to "another bot holds it": what is missing is the identity. A client built
    // without the persona's token refuses by name, so an unassigned conversation here would spend a
    // model call to post nothing and then report a recovery.
    const convId = 8951;
    const messageId = 9451;
    await seedConversation(convId, {
      inboxId: null,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], NO_PERSONA_INBOX),
    });
    const turns = { built: 0 };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("unrecoverable");
    expect(turns.built).toBe(0);
  });

  test("an inbox bound to NOBODY still runs the path, and stays on the worklist", async () => {
    // Not the refusal above: an inbox with no agent at all is `no_agent`, whose operator line
    // the delivery path writes. It runs the path AND KEEPS THE ROW: `no-agent` answered nobody, so it
    // is not a close (see `TURN_ANSWERED`). The line names the inbox, the DEAD row names the message.
    const convId = 8952;
    const messageId = 9452;
    const conv = await seedConversation(convId, {
      inboxId: null,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], UNBOUND_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("superseded");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    // NOTE: the path really ran (the `no_agent` line is here), and no `recovered` line beside it.
    expect(await deliveryLines(conv.id)).toEqual([]);
    const noAgent = await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, stage: "route", conversationId: conv.id },
      select: { detail: true },
    });
    expect(noAgent.map((r) => r.detail)).toEqual([
      { outcome: "no_agent", chatwootInboxId: UNBOUND_INBOX },
    ]);
    // No turn took the recovery's reservation, so the recovery gives it back itself.
    expect(isTurnInFlight(threadOf(convId))).toBe(false);
    expect(
      isTurnInFlight(
        contactInboxThreadId(tenantId, instanceId, 71_000 + convId),
      ),
    ).toBe(false);
  });

  // The observer's path relies on this recovery for a delivery that died before its watermark. An
  // observed inbox names no responder, so the identity comes from the route on the row, not the inbox.
  // CLOSED, NOT PUT BACK: with no responder the route remembers nothing and says so; read as "no route
  // asked", the replay would go back to DEAD and retry until its attempts ran out.
  test("a delivery stranded on an OBSERVER's route is re-run on that route", async () => {
    const convId = 8974;
    const messageId = 9474;
    const conv = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: true,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    // NOTE: nothing is said on an observer's route, nothing is remembered for a responder the inbox
    // does not have, and the row is closed with the watermark past the message.
    expect(stub.sent).toEqual([]);
    const armed = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "INGEST_MESSAGE" },
      select: { payload: true },
    });
    expect(
      armed.filter((j) =>
        JSON.stringify(j.payload).includes(String(messageId)),
      ),
    ).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { lastHandledMessageId: true },
        })
      ).lastHandledMessageId,
    ).toBe(messageId);
  });

  // THE FRESHNESS CHECK IS THE RESPONDER'S, and asking it of an observer loses the message for good.
  // It refuses because the newer message's own delivery carries the
  // REPLY — a premise about answering. An observer's replay answers nobody: what it owes is the
  // watermark and the verdict its delivery died before reaching.
  test("a newer customer message does not refuse an OBSERVER's replay", async () => {
    const convId = 8988;
    const messageId = 9488;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: true,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
      // The customer wrote again while the row sat stranded. On a responder's route this is the
      // refusal; here it is not even read.
      recent: pageWith(
        [
          { id: messageId, content: "oi" },
          { id: messageId + 4, content: "esqueça, já resolvi" },
        ],
        OBSERVED_INBOX,
      ),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).not.toBe("unrecoverable");
    // Still nothing said to the customer, and the replay ran to its close.
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  // The transcription replay on the RESPONDER's route: a `message_updated` drives no turn, so every
  // read and refusal that protects a reply stands aside. One premise, three checks: no unanchored
  // read, no refusal on a newer customer message, and none for audio older than the age ceiling (the
  // words arrive on a write-back of an older message). The row's own receipt still bounds it.
  // Decided too (a doubtful send marked it, and an announcer already said what was lost), it still
  // replays: the decision keeps a reply from being posted twice, and this replay posts none.
  test.each([
    ["undecided", 8899, false],
    ["decided", 9060, true],
  ] as const)(
    "a stranded transcription is replayed without the reads a reply would need (%s)",
    async (_label, convId, decided) => {
      const messageId = convId + 600;
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          status: "open",
          // NOTE: a colleague owns the conversation: no turn was coming, and the append is the only
          // memory the message gets.
          assigneeType: "User",
          assigneeId: 9,
          inboxId: inboxDbId,
          threadId: threadOf(convId),
          lastEventAt: new Date((SENT_AT - 600) * 1000),
          contactInboxId: 71_000 + convId,
        },
        select: { id: true },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        event: "message_updated",
        routeAgentBotId: AGENT_BOT_ID,
        // Recent: the UPDATE is what this replays, and it is what the ceiling is asked of.
        receivedAgoMs: 20 * 60 * 1000,
      });
      if (decided) {
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { sendUnconfirmedAt: new Date() },
        });
        await suDb.executionLog.create({
          data: {
            tenantId,
            turnId: crypto.randomUUID(),
            conversationId: conv.id,
            stage: "delivery",
            level: "warn",
            status: "error",
            source: "inbox",
            detail: {
              outcome: "memory_unrecovered",
              deliveryRowId: String(rowId),
            },
          },
        });
      }
      // Older than MAX_RECOVERY_AGE_MS, on the message's own clock.
      const audioCreatedAt = Math.floor(Date.now() / 1000) - 7 * 60 * 60;
      const stub = stubChatwoot({
        // NOTE: the LIVE conversation agrees with the mirror. The rebuild takes ownership from here,
        // so the default (unassigned) would hand the replay a conversation the bot owns, and the ingest
        // gate would refuse it for the wrong reason.
        conv: { status: "open", assigneeType: "User", assigneeId: 9 },
        page: audioPageWith([
          {
            id: messageId,
            transcript: "queria remarcar meu ingresso",
            createdAt: audioCreatedAt,
          },
        ]),
        // Never read on this route. Seeded with a newer customer message so that a build which DID
        // read it would refuse the replay, rather than passing for the wrong reason.
        recent: pageWith([
          {
            id: messageId + 4,
            content: "deixa, já resolvi",
            createdAt: SENT_AT,
          },
        ]),
      });

      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      // The unanchored read is the one with no `before`. None was made.
      expect(stub.asked.filter(([, before]) => before === undefined)).toEqual(
        [],
      );
      expect(stub.sent).toEqual([]);
      const armed = await suDb.schedulerJob.findMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
        select: { payload: true },
      });
      expect(
        armed.filter((j) =>
          JSON.stringify(j.payload).includes(String(messageId)),
        ).length,
      ).toBeGreaterThan(0);
      expect((await ledger(rowId)).status).toBe("PROCESSED");
    },
  );

  // An update that brought a voice note nobody read yet, stranded before its reading: the row names
  // the message, and the replay reads the note with no turn. What memory gets follows the reading,
  // as it does live; one that decides nothing is held until the attempts are spent.
  async function recoverUnreadNote(over: {
    convId: number;
    stt?: "words" | "fails" | "off";
    gate?: Record<string, unknown>;
    attempts?: number;
    // A provider timeout this process already holds for the note, from the live reading.
    timedOutBefore?: boolean;
    // The database the replay writes through, for a write that has to fail.
    base?: PrismaClient;
    // How many recoveries run one after the other on the row; the outcome is the last one's.
    runs?: number;
    mode?: "test" | "monitoring";
    // A conversation the bot holds and /teste activated, where a test responder reads.
    activated?: boolean;
    // The stranded row is the observer's, on the inbox it watches with no responder of ours.
    observerOnly?: boolean;
    // The stranded row is the observer's, on an inbox that names a responder whose bot is gone, so
    // the observer is the inbox's memory.
    observerBesideGoneResponder?: boolean;
    // A watcher observes the inbox beside the responder, which stays the reader.
    observerBesideResponder?: boolean;
    // The stranded row is that watcher's.
    observersRow?: boolean;
    // The last run goes through the recovery job, whose result is the outcome.
    viaJob?: boolean;
    // What the receiver recorded about the update's arrival. Undefined: it arrived unread.
    lateMediaUnread?: boolean | null;
    // Words another delivery wrote back on the note since, which the REST rebuild carries.
    restTranscript?: string;
    // The creation's delivery settled by a turn that had the message.
    turnCovered?: boolean;
    // The same, settled only after the drain read the stored update live.
    turnCoveredLater?: boolean;
    // The process died before the claim: the row is PENDING with its body, and the drain processes it
    // first, with its reading failing this way (the file not served, the provider down, or the gate's
    // endpoint timing out). Undefined: the row is already DEAD, as the sweep leaves it.
    stored?: "404" | "503" | "gate-timeout" | "read";
    // The pairing the mirror holds (null: none). Undefined: the conversation's usual one.
    mirrorPairing?: number | null;
    // The DEAD row still holds the update's encrypted body, naming this pairing.
    bodyPairing?: number;
    // The stored body names the pairing as the flat `contact_inbox_id` scalar.
    bodyPairingFlat?: boolean;
    // What the provider transcribes. Undefined: real words.
    sttText?: string;
    // The mirror has no row for the conversation: the update was its first event.
    noConversation?: boolean;
    // The contact who sent the note. Undefined: the shared test contact.
    senderId?: number;
    // The process died after the claim: the row is PROCESSING with its body, and the stranded sweep
    // hands it to the recovery, as a restart finds it.
    strandedProcessing?: boolean;
    // The note's file has no url (in the body and on REST) until this recovery run, 1-based.
    // Undefined: it always has one.
    urlFromRun?: number;
    // The responder is switched off between the drain and the recovery.
    offAfterDrain?: boolean;
    // The watcher transcribes too, with the same provider.
    watcherStt?: boolean;
    // The update's own row was settled by a turn that had the message.
    ownTurnCovered?: boolean;
    // When the note was sent, epoch seconds. Undefined: an hour ago.
    sentAt?: number;
    // The row's first actual reading already decided it owes the note. Undefined: the row died
    // before its reading, so the recovery's replay is that reading.
    owedBefore?: boolean;
    // An earlier delivery of the same note already settled, the debt it recorded closed with it.
    closedSiblingOwed?: boolean;
    // The text the customer sent with the voice note.
    caption?: string;
    // Another delivery of the same note already owes it, with its recovery job still queued, or with
    // that job dead (a recovery that has ended).
    // that job dead (a recovery that has ended), with its job queued past the age ceiling, or in
    // flight with no job yet.
    owingSibling?: "job-queued" | "job-dead" | "job-stale" | "in-flight";
    // The inbox's binding moved after the row was received (a rebind since).
    bindingMoved?: boolean;
    // REST serves the message degraded: without its audio attachment, or without its message type.
    restDegraded?: "no-audio" | "no-type";
    // The row an older build wrote: it names neither the message nor how it arrived.
    preUpgrade?: boolean;
    // A refusal of this message this process holds but could not write on the conversation.
    refusedInMemory?: boolean;
    // Runs before each recovery run after the first, with its 1-based number.
    betweenRuns?: (run: number) => Promise<void>;
    // While the drain's provider call is in flight, the stranded sweep takes the row as a process
    // death would leave it.
    sweepDuringDrainRead?: boolean;
    // A second delivery of the same note (Chatwoot's second update), stored PENDING after this one.
    twin?: boolean;
    // REST serves the message degraded only on the first recovery run, whole from the second on.
    restDegradedOnce?: boolean;
  }) {
    const convId = over.convId;
    const messageId = over.convId + 500;
    if (over.timedOutBefore)
      stashMediaAnnotation(
        { tenantId, instanceId, messageId },
        { transcriptionTimedOut: true },
      );
    const mirrored = over.noConversation
      ? null
      : await suDb.conversation.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: convId,
            ...(over.activated
              ? { status: "pending", testActivatedAt: new Date() }
              : { status: "open", assigneeType: "User", assigneeId: 9 }),
            inboxId: over.observerOnly ? observedInboxDbId : inboxDbId,
            threadId: threadOf(convId),
            lastEventAt: new Date((SENT_AT - 600) * 1000),
            ...(over.mirrorPairing === null
              ? {}
              : { contactInboxId: over.mirrorPairing ?? 71_000 + convId }),
          },
          select: { id: true },
        });
    if (over.refusedInMemory && mirrored)
      rememberMediaRefusal(mediaRefusalKey(tenantId, mirrored.id), messageId);
    let rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      routeAgentBotId:
        over.observerOnly ||
        over.observerBesideGoneResponder ||
        over.observersRow
          ? OBSERVER_BOT_ID
          : AGENT_BOT_ID,
      ...(over.observerOnly ||
      over.observerBesideGoneResponder ||
      over.observersRow
        ? { routeObserved: true }
        : {}),
      receivedAgoMs: 20 * 60 * 1000,
      attempts: over.attempts ?? 0,
      lateMediaUnread:
        over.lateMediaUnread === undefined ? true : over.lateMediaUnread,
    });
    // The binding the receiver stamps at insert, which a recorded debt is read against.
    const stamped = await suDb.inbox.findUniqueOrThrow({
      where: { id: over.observerOnly ? observedInboxDbId : inboxDbId },
      select: { bindingGeneration: true },
    });
    await suDb.chatwootWebhookDelivery.update({
      where: { id: rowId },
      data: {
        bindingGeneration: over.bindingMoved
          ? stamped.bindingGeneration - 1
          : stamped.bindingGeneration,
        ...(over.owedBefore ? { lateMediaOwed: true } : {}),
        ...(over.preUpgrade
          ? {
              conversationId: null,
              inboundMessageId: null,
              lateMediaUnread: null,
            }
          : {}),
      },
    });
    if (over.closedSiblingOwed || over.owingSibling) {
      const closed = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        event: "message_updated",
        routeAgentBotId: AGENT_BOT_ID,
        status:
          over.owingSibling === "in-flight"
            ? "PROCESSING"
            : over.owingSibling
              ? "DEAD"
              : "PROCESSED",
        lateMediaUnread: true,
        ...(over.owingSibling === "job-stale"
          ? { receivedAgoMs: MAX_RECOVERY_AGE_MS + 60 * 1000 }
          : {}),
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: closed },
        data: { lateMediaOwed: true },
      });
      if (over.owingSibling && over.owingSibling !== "in-flight")
        await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(closed),
            status: over.owingSibling === "job-dead" ? "DEAD" : "PENDING",
            runAt: new Date(Date.now() + 60 * 60 * 1000),
            payload: { deliveryRowId: String(closed) },
          },
        });
    }
    if (over.ownTurnCovered)
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { turnCovered: true },
      });
    if (over.bodyPairing !== undefined)
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: {
          payload: encryptJson(
            JSON.stringify({
              event: "message_updated",
              id: messageId,
              message_type: "incoming",
              conversation: {
                id: convId,
                inbox_id: CHATWOOT_INBOX_ID,
                ...(over.bodyPairingFlat
                  ? { contact_inbox_id: over.bodyPairing }
                  : { contact_inbox: { id: over.bodyPairing } }),
              },
            }),
          ),
        },
      });
    const coverByTurn = async () => {
      const sibling = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeAgentBotId: AGENT_BOT_ID,
        status: "PROCESSED",
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: sibling },
        data: { turnCovered: true },
      });
    };
    if (over.turnCovered) await coverByTurn();
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: agentDbId },
      select: { settings: true, mode: true },
    });
    const observerRow =
      over.observerBesideGoneResponder || over.observerBesideResponder
        ? await suDb.inboxObserver.create({
            data: {
              tenantId,
              inboxId: inboxDbId,
              agentId: watcherAgentDbId,
              createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
            },
            select: { id: true },
          })
        : null;
    const responderBot = over.observerBesideGoneResponder
      ? await suDb.chatwootAgentBot.findFirstOrThrow({
          where: { tenantId, agentId: agentDbId },
        })
      : null;
    if (responderBot)
      await suDb.chatwootAgentBot.delete({ where: { id: responderBot.id } });
    const cred = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: `stt-${process.pid}-${convId}`,
        secret: encryptJson("stt-key"),
        kind: "generic",
      },
      select: { id: true },
    });
    await suDb.agent.update({
      where: { id: agentDbId },
      data: {
        ...(over.mode ? { mode: over.mode } : {}),
        settings: {
          ...(before.settings as Record<string, unknown>),
          ...(over.gate ?? {}),
          ...(over.stt === "off"
            ? { stt: { enabled: false } }
            : {
                stt: {
                  enabled: true,
                  provider: "openai",
                  credentialRef: `vault:${cred.id}`,
                },
              }),
        },
      },
    });
    const watcherBefore = over.watcherStt
      ? await suDb.agent.findUniqueOrThrow({
          where: { id: watcherAgentDbId },
          select: { settings: true },
        })
      : null;
    if (watcherBefore)
      await suDb.agent.update({
        where: { id: watcherAgentDbId },
        data: {
          settings: {
            ...(watcherBefore.settings as Record<string, unknown>),
            stt: {
              enabled: true,
              provider: "openai",
              credentialRef: `vault:${cred.id}`,
            },
          },
        },
      });
    let afterDrain: {
      status: string;
      recoveryArmed: boolean;
      refusedThrough: bigint | null;
      armed: number;
      sttCalls: number;
      noteJobs: number;
      noteRows: Array<{ status: string; owed: boolean | null }>;
    } | null = null;
    let twinId: bigint | null = null;
    const restAudio: Record<string, unknown> = {
      id: 5000 + messageId,
      file_type: "audio",
      ...(over.urlFromRun === undefined
        ? { data_url: "https://chat.recover.example/audio.ogg" }
        : {}),
      ...(over.restTranscript
        ? { meta: { transcribed_text: over.restTranscript } }
        : {}),
    };
    const restMessage: Record<string, unknown> = {
      id: messageId,
      content: over.caption ?? "",
      ...(over.restDegraded === "no-type" ? {} : { message_type: 0 }),
      private: false,
      inbox_id: over.observerOnly ? OBSERVED_INBOX : CHATWOOT_INBOX_ID,
      created_at: over.sentAt ?? SENT_AT,
      sender: {
        id: over.senderId ?? 77,
        name: "Cliente",
        type: "contact",
      },
      attachments: over.restDegraded === "no-audio" ? [] : [restAudio],
    };
    const urlBy = (run: number) => {
      if (over.restDegradedOnce && run >= 2) {
        restMessage.message_type = 0;
        restMessage.attachments = [restAudio];
      }
      if (over.urlFromRun !== undefined && run >= over.urlFromRun)
        restAudio.data_url = "https://chat.recover.example/audio.ogg";
    };
    try {
      const stub = stubChatwoot({
        conv: over.activated
          ? { status: "pending", assigneeType: null, assigneeId: null }
          : { status: "open", assigneeType: "User", assigneeId: 9 },
        page: {
          payload: [restMessage],
        },
      });
      const client = await stub.makeClient(tenantId as never);
      Object.assign(client, {
        downloadAttachment: async () => ({
          bytes: new ArrayBuffer(64),
          contentType: "audio/ogg",
        }),
        updateAttachmentMeta: async () => ({}),
      });
      let sttCalls = 0;
      let sweptDuringRead: {
        atClaim: {
          status: string;
          inboundMessageId: number | null;
          lateMediaUnread: boolean | null;
        };
        afterSweep: string;
      } | null = null;
      if (over.stored) {
        const body = JSON.stringify({
          event: "message_updated",
          id: messageId,
          content: "",
          message_type: "incoming",
          private: false,
          created_at: over.sentAt ?? SENT_AT,
          sender: { id: over.senderId ?? 77, name: "Cliente", type: "contact" },
          attachments: [
            {
              id: 5000 + messageId,
              file_type: "audio",
              ...(over.urlFromRun === undefined
                ? { data_url: "https://chat.recover.example/audio.ogg" }
                : {}),
            },
          ],
          conversation: {
            id: convId,
            inbox_id: CHATWOOT_INBOX_ID,
            contact_inbox: { id: 71_000 + convId },
            ...(over.activated
              ? { status: "pending", meta: {} }
              : {
                  status: "open",
                  meta: { assignee_type: "User", assignee: { id: 9 } },
                }),
          },
        });
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: {
            status: "PENDING",
            claimedAt: null,
            payload: encryptJson(body),
          },
        });
        if (over.twin) {
          const own = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: rowId },
          });
          deliverySeq += 1;
          twinId = (
            await suDb.chatwootWebhookDelivery.create({
              data: {
                tenantId,
                chatwootInstanceId: instanceId,
                deliveryId: `rec-${process.pid}-${deliverySeq}`,
                event: own.event,
                status: "PENDING",
                // NOTE: The same attempts, so whichever row comes to owe the note runs the same attempt.
                attempts: own.attempts,
                receivedAt: new Date(own.receivedAt.getTime() + 150),
                conversationId: own.conversationId,
                inboundMessageId: own.inboundMessageId,
                routeAgentBotId: own.routeAgentBotId,
                routeObserved: own.routeObserved,
                bindingGeneration: own.bindingGeneration,
                lateMediaUnread: own.lateMediaUnread,
                payload: encryptJson(body),
              },
              select: { id: true },
            })
          ).id;
        }
        const served = client.downloadAttachment;
        if (over.stored === "404")
          Object.assign(client, {
            downloadAttachment: async () => {
              throw new ChatwootApiError(404, "GET attachment");
            },
          });
        try {
          await drainStoredChatwootDeliveries({
            base: over.base ?? appDb,
            tenantId,
            minAgeMs: 0,
            deps: {
              ...depsWith(stub),
              sttFetch: (async () => {
                sttCalls += 1;
                if (over.sweepDuringDrainRead && sweptDuringRead === null) {
                  const mid =
                    await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
                      where: { id: rowId },
                      select: {
                        status: true,
                        inboundMessageId: true,
                        lateMediaUnread: true,
                      },
                    });
                  await deliverySweepModule.sweepStrandedDeliveries({
                    tenantId,
                    base: appDb,
                    now: new Date(Date.now() + 60 * 60 * 1000),
                  });
                  const after =
                    await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
                      where: { id: rowId },
                      select: { status: true },
                    });
                  sweptDuringRead = { atClaim: mid, afterSweep: after.status };
                }
                return over.stored === "503"
                  ? new Response("upstream down", { status: 503 })
                  : new Response(
                      JSON.stringify({
                        text: over.sttText ?? "quero trocar o horário",
                      }),
                      {
                        status: 200,
                        headers: { "content-type": "application/json" },
                      },
                    );
              }) as unknown as typeof fetch,
            },
          });
          let drained = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: rowId },
            select: { status: true },
          });
          const unsettled = async () =>
            (await suDb.chatwootWebhookDelivery.count({
              where: {
                id: { in: twinId === null ? [rowId] : [rowId, twinId] },
                status: { in: ["PENDING", "PROCESSING"] },
              },
            })) > 0;
          for (let i = 0; i < 200 && (await unsettled()); i++) {
            await Bun.sleep(25);
          }
          drained = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: rowId },
            select: { status: true },
          });
          const jobs = await suDb.schedulerJob.findMany({
            where: { tenantId, kind: "DELIVERY_RECOVERY" },
            select: { payload: true },
          });
          const mirrored = await suDb.conversation.findFirstOrThrow({
            where: { tenantId, chatwootConversationId: convId },
            select: { mediaRefusedThroughMessageId: true },
          });
          const appends = await suDb.schedulerJob.count({
            where: {
              tenantId,
              kind: { in: ["INGEST_MESSAGE", "INGEST_FALLBACK"] },
              payload: { path: ["messageId"], equals: messageId },
            },
          });
          afterDrain = {
            status: drained.status,
            recoveryArmed: jobs.some(
              (j) =>
                (j.payload as { deliveryRowId?: string }).deliveryRowId ===
                String(rowId),
            ),
            refusedThrough: mirrored.mediaRefusedThroughMessageId,
            armed: appends,
            sttCalls,
            noteJobs: jobs.filter((j) =>
              [String(rowId), String(twinId)].includes(
                (j.payload as { deliveryRowId?: string }).deliveryRowId ?? "",
              ),
            ).length,
            noteRows: (
              await suDb.chatwootWebhookDelivery.findMany({
                where: {
                  id: { in: twinId === null ? [rowId] : [rowId, twinId] },
                },
                select: { id: true, status: true, lateMediaOwed: true },
                orderBy: { id: "asc" },
              })
            ).map((r) => ({ status: r.status, owed: r.lateMediaOwed })),
          };
        } finally {
          Object.assign(client, { downloadAttachment: served });
        }
        // The recovery job the drain armed is the next attempt, run below; left queued, it would
        // run again in a later test's claim.
        // NOTE: Of two deliveries of the note, the recovery below runs the one that owes it.
        if (twinId !== null) {
          const owing = await suDb.chatwootWebhookDelivery.findFirst({
            where: { id: { in: [rowId, twinId] }, lateMediaOwed: true },
            select: { id: true },
          });
          if (owing && owing.id === twinId) [rowId, twinId] = [twinId, rowId];
        }
        for (const id of twinId === null ? [rowId] : [rowId, twinId])
          await suDb.schedulerJob.deleteMany({
            where: {
              tenantId,
              kind: "DELIVERY_RECOVERY",
              payload: { path: ["deliveryRowId"], equals: String(id) },
            },
          });
      }
      if (over.turnCoveredLater) await coverByTurn();
      if (over.offAfterDrain)
        await suDb.agent.update({
          where: { id: agentDbId },
          data: { enabled: false },
        });
      let swept: unknown = null;
      if (over.strandedProcessing) {
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { status: "PROCESSING", claimedAt: new Date() },
        });
        swept = await deliverySweepModule.sweepStrandedDeliveries({
          tenantId,
          base: appDb,
          now: new Date(Date.now() + 60 * 60 * 1000),
        });
        await suDb.schedulerJob.deleteMany({
          where: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            payload: { path: ["deliveryRowId"], equals: String(rowId) },
          },
        });
      }
      const sttFetch = (async () => {
        sttCalls += 1;
        return over.stt === "fails"
          ? new Response("upstream down", { status: 503 })
          : new Response(
              JSON.stringify({
                text: over.sttText ?? "quero trocar o horário",
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
      }) as unknown as typeof fetch;
      const outcomes: unknown[] = [];
      for (let i = 1; i < (over.runs ?? 1); i++) {
        if (i > 1) await over.betweenRuns?.(i);
        urlBy(i);
        outcomes.push(
          over.viaJob
            ? await runRecoveryJob(
                {
                  id: phantomJobId,
                  tenantId,
                  kind: "DELIVERY_RECOVERY",
                  payload: { deliveryRowId: String(rowId) },
                  attempts: 0,
                  claimSeq: 0,
                },
                over.base ?? appDb,
                { ...depsWith(stub), sttFetch },
              ).catch((e: unknown) => e)
            : await recoverStrandedDelivery({
                tenantId,
                deliveryRowId: rowId,
                base: over.base ?? appDb,
                deps: { ...depsWith(stub), sttFetch },
              }).catch((e: unknown) => e),
        );
      }
      if ((over.runs ?? 1) > 1) await over.betweenRuns?.(over.runs ?? 1);
      urlBy(over.runs ?? 1);
      const runOnce = (
        deps: Parameters<typeof recoverStrandedDelivery>[0]["deps"],
      ) =>
        over.viaJob
          ? runRecoveryJob(
              {
                id: phantomJobId,
                tenantId,
                kind: "DELIVERY_RECOVERY",
                payload: { deliveryRowId: String(rowId) },
                attempts: 0,
                claimSeq: 0,
              },
              over.base ?? appDb,
              deps,
            )
          : recoverStrandedDelivery({
              tenantId,
              deliveryRowId: rowId,
              base: over.base ?? appDb,
              deps,
            });
      const { result: outcome, seen } = await statusesOf(rowId, () =>
        runOnce({
          ...depsWith(stub),
          sttFetch: (async () => {
            sttCalls += 1;
            return over.stt === "fails"
              ? new Response("upstream down", { status: 503 })
              : new Response(
                  JSON.stringify({
                    text: over.sttText ?? "quero trocar o horário",
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
          }) as unknown as typeof fetch,
        }).catch((e: unknown) => e),
      );
      const armedJobs = (
        await suDb.schedulerJob.findMany({
          where: { tenantId, kind: "INGEST_MESSAGE" },
          select: { payload: true, payloadSecret: true },
        })
      ).filter((j) =>
        JSON.stringify(j.payload).includes(`"messageId":${messageId}`),
      );
      const armed = armedJobs.map((j) =>
        decryptJson<string>(j.payloadSecret as string),
      );
      const armedPairings = armedJobs.map(
        (j) => (j.payload as { contactInboxId?: number }).contactInboxId,
      );
      const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: rowId },
        select: {
          id: true,
          status: true,
          attempts: true,
          routeRemembers: true,
          lateMediaOwed: true,
          payload: true,
        },
      });
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { id: true, mediaRefusedThroughMessageId: true },
      });
      // One read of the conversation's lines, split by stage below.
      const convLines = await flowLogRows(suDb, {
        orderBy: { id: "asc" },
        where: {
          tenantId,
          conversationId: conv.id,
          stage: { in: ["memory", "delivery"] },
        },
        select: {
          stage: true,
          level: true,
          status: true,
          detail: true,
          agentId: true,
        },
      });
      const memoryLines = convLines.filter((l) => l.stage === "memory");
      const deliveryLines = convLines.filter((l) => l.stage === "delivery");
      const recoveryJobs = await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          payload: { path: ["deliveryRowId"], equals: String(rowId) },
        },
      });
      return {
        afterDrain,
        sweptDuringRead: sweptDuringRead as {
          atClaim: {
            status: string;
            inboundMessageId: number | null;
            lateMediaUnread: boolean | null;
          };
          afterSweep: string;
        } | null,
        swept,
        recoveryJobs,
        outcome,
        outcomes: [...outcomes, outcome],
        statuses: seen.map((x) => x.status),
        sttCalls,
        sent: stub.sent,
        armed,
        armedPairings,
        row,
        refusedThrough: conv.mediaRefusedThroughMessageId,
        messageId,
        memoryLines: memoryLines.map((l) => ({
          level: l.level,
          reason: (l.detail as { reason?: string } | null)?.reason ?? null,
        })),
        memoryLineAgents: memoryLines.map((l) => l.agentId),
        // Each delivery line's outcome and level, and whether it counts toward the recovery rate.
        deliveryLines: deliveryLines.map((l) => ({
          outcome: (l.detail as { outcome?: string } | null)?.outcome ?? null,
          level: l.level,
          counted: recoverySubjectOf(l as never),
        })),
        convDbId: conv.id,
      };
    } finally {
      if (observerRow)
        await suDb.inboxObserver.delete({ where: { id: observerRow.id } });
      if (responderBot)
        await suDb.chatwootAgentBot.create({
          data: {
            tenantId,
            chatwootInstanceId: responderBot.chatwootInstanceId,
            agentId: responderBot.agentId,
            chatwootAgentBotId: responderBot.chatwootAgentBotId,
            accessToken: responderBot.accessToken,
            webhookSecret: responderBot.webhookSecret,
            webhookRouteTokenHash: responderBot.webhookRouteTokenHash,
            name: responderBot.name,
          },
        });
      await suDb.agent.update({
        where: { id: agentDbId },
        data: {
          settings: before.settings as never,
          mode: before.mode,
          enabled: true,
        },
      });
      if (watcherBefore)
        await suDb.agent.update({
          where: { id: watcherAgentDbId },
          data: { settings: watcherBefore.settings as never },
        });
      await suDb.vaultEntry.delete({ where: { id: cred.id } });
    }
  }

  test("a stranded update whose voice note was never read is read and remembered", async () => {
    const r = await recoverUnreadNote({ convId: 7801 });
    expect(r.outcome).toBe("recovered");
    expect(r.sttCalls).toBe(1);
    expect(r.sent).toEqual([]);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.routeRemembers).toBe(true);
  });

  // The pairing a memory-only replay needs comes from the mirror, and where the mirror has none, from
  // the update's own body, which the row keeps while the note is owed. The mirror's wins wherever it
  // has one, and the body leaves the row when it settles.
  test("a stranded unread note whose mirror has no pairing is remembered under its body's", async () => {
    const r = await recoverUnreadNote({
      convId: 7841,
      mirrorPairing: null,
      bodyPairing: 88_841,
    });
    expect(r.outcome).toBe("recovered");
    expect(r.armedPairings).toEqual([88_841]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.payload).toBeNull();
  });

  test("a stranded unread note whose body names its pairing flat is remembered under it", async () => {
    const r = await recoverUnreadNote({
      convId: 7888,
      mirrorPairing: null,
      bodyPairing: 88_888,
      bodyPairingFlat: true,
    });
    expect(r.outcome).toBe("recovered");
    expect(r.armedPairings).toEqual([88_888]);
  });

  test("a stranded unread note keeps the mirror's pairing over its body's", async () => {
    const r = await recoverUnreadNote({ convId: 7842, bodyPairing: 88_842 });
    expect(r.outcome).toBe("recovered");
    expect(r.armedPairings).toEqual([71_000 + 7842]);
    expect(r.row.payload).toBeNull();
  });

  test("a stranded unread note with no pairing anywhere stays DEAD with its attempts", async () => {
    const r = await recoverUnreadNote({ convId: 7843, mirrorPairing: null });
    expect(r.outcome).toBe("unrecoverable");
    expect(r.row.status).toBe("DEAD");
    expect(r.sttCalls).toBe(0);
  });

  test("an unread note the recovery cannot read keeps its encrypted body on DEAD", async () => {
    const r = await recoverUnreadNote({
      convId: 7844,
      stt: "fails",
      bodyPairing: 88_844,
    });
    expect(r.outcome).toBe("media_undecided");
    expect(r.row.status).toBe("DEAD");
    expect(r.row.payload).not.toBeNull();
    expect(r.row.payload).not.toContain("contact_inbox");
    expect(decryptJson<string>(r.row.payload as string)).toContain("88844");
  });

  // Only an update the receiver recorded as arriving unread is replayed as an unread note. One that
  // arrived with its words, or a row that says neither, rebuilt without them is a degraded REST read:
  // nothing is sent to a provider and the row goes back for the next attempt, the last one included.
  test.each([
    ["arrived with its words", false, 0, 7821],
    ["says nothing of its arrival", null, 0, 7822],
    ["arrived with its words, on the last attempt", false, 2, 7823],
  ] as const)(
    "a stranded update that %s and rebuilds without them is not read raw",
    async (_label, lateMediaUnread, attempts, convId) => {
      const r = await recoverUnreadNote({ convId, lateMediaUnread, attempts });
      expect(r.outcome).toBe("unreachable");
      expect(r.sttCalls).toBe(0);
      expect(r.armed).toEqual([]);
      expect(r.row.status).toBe("DEAD");
      expect(r.memoryLines).toEqual([]);
    },
  );

  // The live reading timed out, which this process remembers: the recovery's attempt is a fresh
  // budget and sends the note again rather than taking the stashed timeout as its answer.
  test("a stranded update whose live reading timed out is read again", async () => {
    const r = await recoverUnreadNote({ convId: 7806, timedOutBefore: true });
    expect(r.outcome).toBe("recovered");
    expect(r.sttCalls).toBe(1);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
  });

  // As the live refusal of a late update: the mark, nothing in memory, and the row says the route
  // put nothing there.
  test("a stranded update whose voice note the gate refuses keeps only the refusal", async () => {
    const r = await recoverUnreadNote({
      convId: 7802,
      gate: {
        contactAuth: {
          enabled: true,
          rule: { kind: "conversation_type", type: "group" },
        },
      },
    });
    expect(r.outcome).toBe("decided");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.refusedThrough).toBe(BigInt(r.messageId));
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.routeRemembers).toBe(false);
  });

  test("a stranded update on an agent with no transcription closes as the live update does", async () => {
    const r = await recoverUnreadNote({ convId: 7803, stt: "off" });
    expect(r.outcome).toBe("decided");
    expect(r.deliveryLines).toEqual([]);
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.routeRemembers).toBe(false);
  });

  // A provider that cannot answer decides nothing: no provisional marker, and the row goes back for
  // the next attempt with the route's answer still open.
  // The job says what failed: the account was read, the voice note was not.
  test("a recovery job whose voice note cannot be read fails under the note's reason", async () => {
    const r = await recoverUnreadNote({
      convId: 7820,
      stt: "fails",
      viaJob: true,
    });
    expect(r.outcome).toEqual({
      outcome: "fail",
      error:
        "recovery: the voice note is still owed (it could not be read, or no route of this delivery could remember it)",
    });
    expect(r.row.status).toBe("DEAD");
    // A retrying end, not the one where the loss is decided: nobody is told the message went unanswered.
    expect(await deliveryLines(r.convDbId)).toEqual([]);
  });

  test("a reading that cannot finish goes back for another attempt with nothing in memory", async () => {
    const r = await recoverUnreadNote({ convId: 7804, stt: "fails" });
    expect(r.outcome).toBe("media_undecided");
    expect(r.sttCalls).toBeGreaterThan(0);
    expect(r.armed).toEqual([]);
    // Back to DEAD from the claim, never through PROCESSED, which nothing revisits.
    expect(r.statuses).toEqual(["PROCESSING", "DEAD"]);
    expect(r.row.status).toBe("DEAD");
    expect(r.row.attempts).toBe(1);
    expect(r.row.routeRemembers).toBeNull();
    expect(r.memoryLines).toEqual([]);
  });

  // The debt was fixed on the row's first actual reading: a replay reads the note on the row's own
  // route and does not ask the election again, so one that cannot be read changes nothing.
  test("a replay reads the note on its own route whatever the election says", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({ convId: 7807, owedBefore: true });
      expect(r.outcome).toBe("recovered");
      expect(r.sttCalls).toBe(1);
      expect(r.armed).toHaveLength(1);
      expect(r.armed[0]).toContain("quero trocar o horário");
      expect(r.row.status).toBe("PROCESSED");
    } finally {
      election.mockRestore();
    }
  });

  // The gate's endpoint that fails to answer (a timeout) gives a recovery no answer: no mark, the row
  // back to DEAD with nothing stated, and the next attempt asks again and reads on its allow. Only an
  // explicit refusal keeps the note out for good.
  const endpointSays = (outcome: "error" | "allowed" | "denied") => ({
    outcome,
    ...(outcome === "error" ? { reason: "timeout" } : {}),
    stage: "endpoint" as const,
    shared: false,
  });
  const endpointGate = {
    contactAuth: {
      enabled: true,
      url: "https://203.0.113.9:9443/check",
      credentialRef: "vault:1",
    },
  };
  test("a gate endpoint that times out on a recovery is asked again, and its allow reads the note", async () => {
    const answers = [endpointSays("error"), endpointSays("allowed")];
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockImplementation(async () => answers.shift() as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7809,
        gate: endpointGate,
        runs: 2,
      });
      expect(r.outcomes).toEqual(["media_undecided", "recovered"]);
      expect(r.sttCalls).toBe(1);
      expect(r.refusedThrough).toBeNull();
      expect(r.armed).toHaveLength(1);
      expect(r.armed[0]).toContain("quero trocar o horário");
      expect(r.row.status).toBe("PROCESSED");
      expect(r.row.attempts).toBe(2);
    } finally {
      gate.mockRestore();
    }
  });

  test("a gate endpoint that times out on a recovery writes no mark and leaves the row owed", async () => {
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("error") as never);
    try {
      const r = await recoverUnreadNote({ convId: 7810, gate: endpointGate });
      expect(r.outcome).toBe("media_undecided");
      expect(r.statuses).toEqual(["PROCESSING", "DEAD"]);
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBeNull();
      expect(r.row.routeRemembers).toBeNull();
    } finally {
      gate.mockRestore();
    }
  });

  test("a gate endpoint that refuses on a recovery keeps the refusal and closes", async () => {
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({ convId: 7811, gate: endpointGate });
      expect(r.outcome).toBe("decided");
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBe(BigInt(r.messageId));
      expect(r.row.status).toBe("PROCESSED");
      expect(r.row.routeRemembers).toBe(false);
    } finally {
      gate.mockRestore();
    }
  });

  // The recorded debt lets a replay skip the election only on the binding that decided it: after a
  // rebind the replay asks again, and an election that cannot be read leaves the note unread.
  test("a replay after a rebind asks the election again", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({
        convId: 7867,
        owedBefore: true,
        bindingMoved: true,
      });
      expect(r.outcome).toBe("media_undecided");
      expect(r.sttCalls).toBe(0);
      expect(r.armed).toEqual([]);
      expect(r.row.status).toBe("DEAD");
    } finally {
      election.mockRestore();
    }
  });

  // A REST read that lost the audio, or the message type, does not carry the note: refused before
  // the claim, so the row is never closed as an ordinary message and keeps its body and attempts.
  test.each([
    ["no-audio", 7868, false],
    ["no-type", 7871, false],
    ["no-audio", 7872, true],
    ["no-type", 7873, true],
  ] as const)(
    "a rebuild that lost the note (%s, conv %d, bot holds it: %s) is refused before the claim",
    async (restDegraded, convId, activated) => {
      const r = await recoverUnreadNote({
        convId,
        restDegraded,
        activated,
        attempts: 1,
        bodyPairing: 88_000 + convId,
      });
      expect(r.outcome).toBe("media_undecided");
      expect(r.sttCalls).toBe(0);
      expect(r.armed).toEqual([]);
      expect(r.row.status).toBe("DEAD");
      const now = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, conversationId: convId, event: "message_updated" },
        select: { attempts: true, payload: true },
      });
      expect(now.attempts).toBe(1);
      expect(now.payload).not.toBeNull();
    },
  );

  // A row an older build acknowledged, whose reading fails on the drain, is put back with what the
  // recovery needs to replay it, and its recovery reads the note.
  test("a row from before the upgrade whose reading fails on the drain is recovered", async () => {
    const r = await recoverUnreadNote({
      convId: 7869,
      preUpgrade: true,
      stored: "503",
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    expect(r.outcome).toBe("recovered");
    expect(r.sttCalls).toBe(2);
    expect(r.armed).toHaveLength(1);
    expect(r.row.status).toBe("PROCESSED");
  });

  // A refusal settles a late note only once its mark is written: one the conversation could not store
  // closes nothing, nothing goes to a provider, and the row is not put back without the mark.
  // A refusal this process holds but could not write is no recorded fact: the note is neither read
  // nor closed, and the row stays owed.
  test("a refusal held only in this process does not close the note", async () => {
    const r = await recoverUnreadNote({ convId: 7874, refusedInMemory: true });
    expect(r.outcome).toBe("media_undecided");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("DEAD");
  });

  // The gate allows, but meanwhile a newer message was refused with a mark this process could not
  // write: the re-read after the round trip leaves the note undecided rather than refused.
  test("a newer refusal held only in this process during the gate leaves the note owed", async () => {
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockImplementation(async (p) => {
      if (p.conversationDbId !== null)
        rememberMediaRefusal(
          mediaRefusalKey(p.tenantId, p.conversationDbId),
          7875 + 501,
        );
      return endpointSays("allowed") as never;
    });
    try {
      const r = await recoverUnreadNote({ convId: 7875, gate: endpointGate });
      expect(r.outcome).toBe("media_undecided");
      expect(r.sttCalls).toBe(0);
      expect(r.row.status).toBe("DEAD");
    } finally {
      gate.mockRestore();
    }
  });

  // A bound watcher's refusal settles the note only once the conversation's mark is written.
  test("a bound watcher's refusal whose mark could not be written does not close the note", async () => {
    await suDb.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION rd_watch_refusal_fails() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected'; END $$ LANGUAGE plpgsql`);
    await suDb.$executeRawUnsafe(`CREATE TRIGGER rd_watch_refusal_fails BEFORE UPDATE OF media_refused_through_message_id
      ON conversations FOR EACH ROW WHEN (NEW.chatwoot_conversation_id = 7876) EXECUTE FUNCTION rd_watch_refusal_fails()`);
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7876,
        gate: endpointGate,
        mode: "monitoring",
      });
      // NOTE: The put-back carries the mark, so it fails with it: the row stays claimed for the sweep.
      expect(r.outcome).toBeInstanceOf(Error);
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBeNull();
      expect(r.row.status).toBe("PROCESSING");
      // NOTE: Left claimed on purpose; settled here so a later test's sweep does not find it.
      await suDb.chatwootWebhookDelivery.update({
        where: { id: r.row.id },
        data: { status: "PROCESSED" },
      });
    } finally {
      gate.mockRestore();
      await suDb.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS rd_watch_refusal_fails ON conversations",
      );
      await suDb.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS rd_watch_refusal_fails()",
      );
    }
  });

  // r8 P1-1: the gate's denial whose mark the refusal write could not store goes with the put-back,
  // in its transaction, so a restart and a consent given since do not turn it into a reading.
  const refusalFailsFirst = async (convId: number, times: number) => {
    await suDb.$executeRawUnsafe(
      `CREATE SEQUENCE IF NOT EXISTS rd_r8_seq_${convId}`,
    );
    await suDb.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION rd_r8_fails_${convId}() RETURNS trigger AS $$
      BEGIN IF nextval('rd_r8_seq_${convId}') <= ${times} THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await suDb.$executeRawUnsafe(`CREATE TRIGGER rd_r8_fails_${convId} BEFORE UPDATE OF media_refused_through_message_id
      ON conversations FOR EACH ROW WHEN (NEW.chatwoot_conversation_id = ${convId}) EXECUTE FUNCTION rd_r8_fails_${convId}()`);
    return async () => {
      await suDb.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS rd_r8_fails_${convId} ON conversations`,
      );
      await suDb.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS rd_r8_fails_${convId}()`,
      );
      await suDb.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS rd_r8_seq_${convId}`,
      );
    };
  };
  test("a denial whose mark the refusal write could not store is written with the put-back", async () => {
    const drop = await refusalFailsFirst(7877, 4);
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7877,
        gate: endpointGate,
        runs: 2,
      });
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBe(BigInt(r.messageId));
      expect(r.outcomes).toEqual(["media_undecided", "decided"]);
      expect(r.row.status).toBe("PROCESSED");
    } finally {
      gate.mockRestore();
      await drop();
    }
  });
  test("a denial whose mark the refusal write could not store is not read after a restart and a later consent", async () => {
    const drop = await refusalFailsFirst(7878, 4);
    const answers = [endpointSays("denied"), endpointSays("allowed")];
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockImplementation(
      async () => (answers.length > 1 ? answers.shift() : answers[0]) as never,
    );
    try {
      const r = await recoverUnreadNote({
        convId: 7878,
        gate: endpointGate,
        runs: 2,
        betweenRuns: async () => {
          clearContactAuthState();
        },
      });
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBe(BigInt(r.messageId));
    } finally {
      gate.mockRestore();
      await drop();
    }
  });

  // A delivery whose sibling already owes the note closes on it, and a denial this process could not
  // write goes with that close: the sibling's recovery never reads a refused note.
  test("a denial whose mark could not be written is written when its row closes beside an owing sibling", async () => {
    const drop = await refusalFailsFirst(7884, 4);
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7884,
        stored: "read",
        owingSibling: "job-queued",
        gate: endpointGate,
      });
      expect(r.afterDrain).toMatchObject({
        status: "PROCESSED",
        refusedThrough: BigInt(r.messageId),
      });
      expect(r.sttCalls).toBe(0);
    } finally {
      gate.mockRestore();
      await drop();
      clearContactAuthState();
    }
  });

  // The replay creates the conversation's mirror, the denial's mark cannot be written by the refusal
  // nor by the put-back inside the delivery path, and the path throws: the recovery's own put-back
  // reads the mirror the replay created and writes the mark with it.
  test("a denial the replay held on a mirror it created is written by the put-back after a throw", async () => {
    const drop = await refusalFailsFirst(7885, 5);
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7885,
        noConversation: true,
        senderId: 7885,
        bodyPairing: 88_885,
        gate: endpointGate,
      });
      expect(r.outcome).toBeInstanceOf(Error);
      expect(r.sttCalls).toBe(0);
      expect(r.row.status).toBe("DEAD");
      expect(r.refusedThrough).toBe(BigInt(r.messageId));
    } finally {
      gate.mockRestore();
      await drop();
      clearContactAuthState();
    }
  });

  // A note REST keeps serving without its audio is never claimed, so it reaches no last attempt and no
  // marker: when its job dies, the dead letter announces it as a lost note, like the marker's loss.
  test("a note every rebuild lost is announced as a lost note when its job dies", async () => {
    const r = await recoverUnreadNote({
      convId: 7886,
      restDegraded: "no-audio",
      bodyPairing: 88_886,
    });
    expect(r.outcome).toBe("media_undecided");
    const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
      where: { tenantId, conversationId: 7886, event: "message_updated" },
      select: { id: true },
    });
    await suDb.schedulerJob.deleteMany({
      where: { tenantId, dedupeKey: deliveryRecoveryDedupeKey(row.id) },
    });
    const job = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(row.id),
        status: "DEAD",
        runAt: new Date(),
        payload: { deliveryRowId: String(row.id) },
      },
      select: { id: true, claimSeq: true, dedupeKey: true },
    });
    const hook = getDeadLetterHandler("DELIVERY_RECOVERY");
    if (!hook)
      throw new Error("the recovery's dead-letter hook is not registered");
    try {
      await hook(
        {
          id: job.id,
          tenantId,
          kind: "DELIVERY_RECOVERY",
          payload: { deliveryRowId: String(row.id) },
          dedupeKey: job.dedupeKey,
          attempts: 5,
          claimSeq: job.claimSeq,
        },
        "recovery: the voice note is still owed (it could not be read, or no route of this delivery could remember it)",
        appDb,
      );
      expect(
        (await deliveryLines(r.convDbId)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "media_unread"]]);
    } finally {
      await suDb.schedulerJob.deleteMany({ where: { id: job.id } });
    }
  });

  // r8 P1-2: an observer's row whose REST rebuild lost the note stays owed, and the next read, whole,
  // recovers it.
  test.each([
    ["no-audio", 7879],
    ["no-type", 7880],
  ] as const)(
    "an observer's rebuild that lost the note (%s) is retried and the next read recovers it",
    async (restDegraded, convId) => {
      const r = await recoverUnreadNote({
        convId,
        observerBesideGoneResponder: true,
        watcherStt: true,
        restDegraded,
        restDegradedOnce: true,
        runs: 2,
        viaJob: true,
      });
      // NOTE: The job names the note, not the account, which was read.
      expect(r.outcomes).toEqual([
        {
          outcome: "fail",
          error:
            "recovery: the voice note is still owed (it could not be read, or no route of this delivery could remember it)",
        },
        { outcome: "done" },
      ]);
      expect(r.sttCalls).toBe(1);
      expect(r.armed).toHaveLength(1);
      expect(r.row.status).toBe("PROCESSED");
    },
  );

  // r8 P2: Chatwoot's two updates of one voice note, both unread through a provider outage: one row
  // owes the note and holds the one recovery, the other closes on it. The last attempt writes one
  // loss line, with one provider call.
  test("two deliveries of one note through an outage share one recovery", async () => {
    const r = await recoverUnreadNote({
      convId: 7882,
      stored: "503",
      twin: true,
      stt: "fails",
      attempts: MAX_RECOVERY_ATTEMPTS - 1,
    });
    expect(
      [...(r.afterDrain?.noteRows ?? [])].sort((a, b) =>
        a.status.localeCompare(b.status),
      ),
    ).toEqual([
      { status: "DEAD", owed: true },
      { status: "PROCESSED", owed: null },
    ]);
    expect(r.afterDrain?.noteJobs).toBe(1);
    expect(r.sttCalls - (r.afterDrain?.sttCalls ?? 0)).toBe(1);
    expect(
      r.memoryLines.filter((l) => l.reason === "media_recovery_undecidable"),
    ).toHaveLength(1);
    // NOTE: The drain mirrored the stored body's contact, which a later test creates itself.
    await suDb.contact.deleteMany({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootContactId: 77,
      },
    });
  });

  // A sibling whose recovery job died owes nothing any more either: a new delivery whose reading fails
  // holds its own recovery instead of closing beside it.
  test.each([
    ["whose recovery job died", "job-dead", 7890],
    ["whose job is queued past the age ceiling", "job-stale", 7892],
  ] as const)(
    "a sibling %s does not take a new delivery's debt",
    async (_label, owingSibling, convId) => {
      const r = await recoverUnreadNote({
        convId,
        stored: "503",
        owingSibling,
      });
      expect(r.afterDrain).toMatchObject({
        status: "DEAD",
        recoveryArmed: true,
      });
      expect(r.outcome).toBe("recovered");
      await suDb.contact.deleteMany({
        where: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootContactId: 77,
        },
      });
    },
  );

  // A sibling still in flight holds the debt: its own reading arms the recovery when it fails.
  test("a sibling in flight takes a new delivery's debt", async () => {
    const r = await recoverUnreadNote({
      convId: 7893,
      stored: "503",
      owingSibling: "in-flight",
    });
    expect(r.afterDrain).toMatchObject({
      status: "PROCESSED",
      recoveryArmed: false,
    });
  });

  // A settled delivery of the same note owes nothing any more: a new one whose reading fails holds
  // its own recovery.
  test("a sibling that already settled does not take a new delivery's debt", async () => {
    const r = await recoverUnreadNote({
      convId: 7883,
      stored: "503",
      closedSiblingOwed: true,
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    expect(r.outcome).toBe("recovered");
    await suDb.contact.deleteMany({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootContactId: 77,
      },
    });
  });

  // r8 P1-3: a row an older build left PENDING, whose drain dies between the claim and the put-back,
  // is not closed by the sweep as naming nothing.
  test("an older build's row the drain claimed and died on is not closed as naming nothing", async () => {
    const r = await recoverUnreadNote({
      convId: 7881,
      preUpgrade: true,
      stored: "503",
      sweepDuringDrainRead: true,
    });
    expect(r.sweptDuringRead?.afterSweep).not.toBe("PROCESSED");
    expect(r.sweptDuringRead?.atClaim).toMatchObject({
      inboundMessageId: r.messageId,
      lateMediaUnread: true,
    });
  });

  test("a refusal whose mark could not be written does not close the note", async () => {
    await suDb.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION rd_refusal_fails() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected'; END $$ LANGUAGE plpgsql`);
    await suDb.$executeRawUnsafe(`CREATE TRIGGER rd_refusal_fails BEFORE UPDATE OF media_refused_through_message_id
      ON conversations FOR EACH ROW WHEN (NEW.chatwoot_conversation_id = 7870) EXECUTE FUNCTION rd_refusal_fails()`);
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({ convId: 7870, gate: endpointGate });
      // NOTE: The put-back carries the mark, so it fails with it: the row stays claimed for the sweep.
      expect(r.outcome).toBeInstanceOf(Error);
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBeNull();
      expect(r.row.status).toBe("PROCESSING");
      // NOTE: Left claimed on purpose; settled here so a later test's sweep does not find it.
      await suDb.chatwootWebhookDelivery.update({
        where: { id: r.row.id },
        data: { status: "PROCESSED" },
      });
    } finally {
      gate.mockRestore();
      await suDb.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS rd_refusal_fails ON conversations",
      );
      await suDb.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS rd_refusal_fails()",
      );
    }
  });

  test("a bound watcher's gate endpoint that times out on a recovery writes no mark either", async () => {
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("error") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7815,
        gate: endpointGate,
        mode: "monitoring",
      });
      expect(r.outcome).toBe("media_undecided");
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBeNull();
      expect(r.row.status).toBe("DEAD");
    } finally {
      gate.mockRestore();
    }
  });

  test("a bound watcher's gate endpoint that refuses on a recovery keeps the refusal and closes", async () => {
    const gate = spyOn(
      contactAuthService,
      "authorizeContact",
    ).mockResolvedValue(endpointSays("denied") as never);
    try {
      const r = await recoverUnreadNote({
        convId: 7816,
        gate: endpointGate,
        mode: "monitoring",
      });
      expect(r.outcome).toBe("decided");
      expect(r.sttCalls).toBe(0);
      expect(r.refusedThrough).toBe(BigInt(r.messageId));
      expect(r.row.status).toBe("PROCESSED");
    } finally {
      gate.mockRestore();
    }
  });

  // A test responder outside a /teste activation reads no late voice note, on purpose: the replay says
  // so, and the row closes instead of spending every attempt on work the route never does.
  // The words another delivery wrote back since change nothing of that decision: the replay rebuilt
  // with them says so too, instead of reporting nothing and spending the attempts.
  // The process died before the claim, so the row is PENDING with its body and the drain reads the
  // note first. A reading that decides nothing there (the file not served, the provider down, the
  // gate's endpoint silent) is no decision: the row goes to the recovery, armed with it, with no words,
  // no marker and no refusal mark, and the recovery's attempt reads the note.
  test.each([
    ["the file is not served", "404", 7826],
    ["the provider is down", "503", 7827],
    ["the gate's endpoint times out", "gate-timeout", 7828],
  ] as const)(
    "a stored unread update whose first reading fails because %s goes to the recovery, which reads it",
    async (_label, stored, convId) => {
      const answers =
        stored === "gate-timeout"
          ? [endpointSays("error"), endpointSays("allowed")]
          : [endpointSays("allowed"), endpointSays("allowed")];
      const gate = spyOn(
        contactAuthService,
        "authorizeContact",
      ).mockImplementation(async () => answers.shift() as never);
      try {
        const r = await recoverUnreadNote({
          convId,
          stored,
          gate: endpointGate,
        });
        expect(r.afterDrain).toMatchObject({
          status: "DEAD",
          recoveryArmed: true,
          refusedThrough: null,
          armed: 0,
        });
        expect(r.outcome).toBe("recovered");
        expect(r.armed).toHaveLength(1);
        expect(r.armed[0]).toContain("quero trocar o horário");
        expect(r.refusedThrough).toBeNull();
        expect(r.row.status).toBe("PROCESSED");
      } finally {
        gate.mockRestore();
      }
    },
  );

  // A provider timeout this process holds for the note from an earlier reading is no answer either:
  // the drain's reading sends the note again instead of taking the stashed timeout as the reading.
  test("a stored unread update whose provider timed out earlier in the process is read again by the drain", async () => {
    const r = await recoverUnreadNote({
      convId: 7829,
      stored: "read",
      timedOutBefore: true,
    });
    expect(r.afterDrain).toMatchObject({
      status: "PROCESSED",
      recoveryArmed: false,
      armed: 1,
    });
    expect(r.sttCalls).toBe(1);
  });

  // The recovery's own put-back arms nothing: the job that ran the attempt carries its count, and a
  // re-arm would reset it, so a note that never reads would be retried without end.
  test("a recovery's attempt that decides nothing arms no recovery of its own", async () => {
    const r = await recoverUnreadNote({
      convId: 7830,
      stt: "fails",
      viaJob: true,
    });
    expect(r.row.status).toBe("DEAD");
    expect(r.recoveryJobs).toBe(0);
  });

  test("a test responder outside an activation closes a stranded unread update rebuilt with its words", async () => {
    const r = await recoverUnreadNote({
      convId: 7824,
      mode: "test",
      restTranscript: "quero trocar o horário",
    });
    expect(r.outcome).toBe("decided");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
  });

  // The last attempt that cannot read a note whose words a turn already had queues no marker, and
  // nothing was lost: no loss line for an operator.
  test("the last attempt that cannot read a note a turn already had reports no loss", async () => {
    const r = await recoverUnreadNote({
      convId: 7825,
      stt: "fails",
      attempts: 2,
      turnCovered: true,
    });
    expect(r.armed).toEqual([]);
    expect(r.memoryLines).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
  });

  // A live note on a conversation the bot holds goes to the recovery, and a turn covers the message
  // before it runs: nothing was lost, so the recovery closes the row without the warn line that
  // counts toward its rate.
  test("a stranded note a turn covered after the live reading closes without counting as recovered", async () => {
    const r = await recoverUnreadNote({
      convId: 7858,
      stored: "read",
      activated: true,
      turnCoveredLater: true,
      viaJob: true,
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    expect(r.outcome).toEqual({ outcome: "done" });
    expect(r.row.status).toBe("PROCESSED");
    expect(r.armed).toEqual([]);
    expect(r.deliveryLines).toEqual([]);
  });

  // A replay of a note the first reading left unread is owed by the row, not by what the payload
  // says: with the words already written back on REST, the recovery appends them once without
  // asking the provider, and closes the row.
  test("a replay appends the words REST already carries without transcribing again", async () => {
    const r = await recoverUnreadNote({
      convId: 7859,
      stored: "read",
      activated: true,
      restTranscript: "quero trocar o horário",
      viaJob: true,
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    expect(r.outcome).toEqual({ outcome: "done" });
    expect(r.row.status).toBe("PROCESSED");
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    // The drain's own reading only.
    expect(r.sttCalls).toBe(1);
    expect(r.deliveryLines).toEqual([
      { outcome: "recovered", level: "warn", counted: true },
    ]);
  });

  // An attempt before the last whose reading decided nothing stays spent, even where a turn already
  // had the message: the hold keeps the row for the next attempt rather than closing on that proof.
  test("an attempt before the last that cannot read a note a turn had keeps the row owed", async () => {
    const r = await recoverUnreadNote({
      convId: 7847,
      stt: "fails",
      turnCovered: true,
    });
    expect(r.outcome).toBe("media_undecided");
    expect(r.row.status).toBe("DEAD");
  });

  // The proofs that close an update the ingestion folds nothing from, each on its own: a transcript
  // with nothing to remember, and no transcription configured on a conversation the bot holds (where
  // ownership alone would have said nothing).
  test("a stranded note whose transcript has nothing to remember closes on that decision", async () => {
    const r = await recoverUnreadNote({
      convId: 7848,
      sttText: "Legendas pela comunidade Amara.org",
    });
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
    // Nothing was appended: no recovery for the rate to count.
    expect(r.outcome).toBe("decided");
    expect(r.deliveryLines).toEqual([]);
  });

  // A note older than the ledger keeps is not taken up: nothing to append, and no recovery the rate
  // counts.
  test("a stranded note older than the ledger's window closes as decided", async () => {
    const r = await recoverUnreadNote({
      convId: 7863,
      sentAt: Math.floor((Date.now() - LEDGER_READ_HORIZON_MS) / 1000) - 3600,
    });
    expect(r.outcome).toBe("decided");
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.deliveryLines).toEqual([]);
  });

  test("a stranded note with no transcription on a conversation the bot holds closes", async () => {
    const r = await recoverUnreadNote({
      convId: 7849,
      stt: "off",
      activated: true,
    });
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
  });

  // A recovery replays a late voice note that no turn is coming for: with no turn on the ledger over
  // the message, the words are folded in whoever holds the conversation now.
  // A deploy runs appends the previous version queued, whose payload carries no late parts: the
  // append cannot tell what of the voice note its text holds, so it stamps nothing about it, and the
  // message is read by its text as one written before the stamp. The words such an append wrote
  // first, then the recovery of the sibling row that reads the note again, land once.
  test.each([
    ["a watcher's fallback", 7895, true],
    ["an append", 7896, false],
  ] as const)(
    "%s queued by the previous version keeps the recovery from writing the words again",
    async (_label, convId, fallback) => {
      const messageId = convId + 500;
      const contactInboxId = 71_000 + convId;
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const words =
        "<mensagem-de-audio>quero trocar o horário</mensagem-de-audio>";
      await armIngest({
        tenantId,
        instanceId,
        conversationId: convId,
        contactInboxId,
        graphThreadId,
        messageId,
        text: words,
        role: "customer",
        agentId: agentDbId,
        compactionEnabled: false,
        ...(fallback ? { fallbackAfterMs: 10 * 60_000 } : {}),
        base: appDb,
      });
      const saver = new MemorySaver();
      const queued = (
        await claimDueTrafficJobs(
          50,
          appDb,
          new Date(Date.now() + 11 * 60_000),
          tenantId,
        )
      ).find((j) =>
        fallback
          ? j.dedupeKey === ingestFallbackKey(graphThreadId, messageId)
          : j.kind === "INGEST_MESSAGE" &&
            (j.payload as Record<string, unknown>).messageId === messageId,
      );
      if (!queued)
        throw new Error("the previous version's job was not claimed");
      expect(
        (
          await (fallback ? fallbackHandler : ingestHandler)(
            queued,
            appDb,
            saver,
          )
        ).outcome,
      ).toBe("done");
      const r = await recoverUnreadNote({ convId, activated: true });
      expect(r.outcome).toBe("recovered");
      expect(r.armed).toHaveLength(1);
      for (const job of (
        await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
      ).filter(
        (j) =>
          j.kind === "INGEST_MESSAGE" &&
          (j.payload as Record<string, unknown>).messageId === messageId,
      ))
        expect((await ingestHandler(job, appDb, saver)).outcome).toBe("done");
      const thread = JSON.stringify(
        (await saver.get({ configurable: { thread_id: graphThreadId } }))
          ?.channel_values ?? null,
      );
      expect(thread.split("quero trocar o horário").length - 1).toBe(1);
    },
  );

  test("a stranded note read on a conversation the bot holds is remembered, not left to ownership", async () => {
    const r = await recoverUnreadNote({ convId: 7850, activated: true });
    expect(r.outcome).toBe("recovered");
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.deliveryLines).toEqual([
      { outcome: "recovered", level: "warn", counted: true },
    ]);
  });

  // The update was the conversation's first event and the process died after the claim, before the
  // mirror stored anything: the sweep hands the row to the recovery, which files the conversation
  // under the pairing the kept body names, reads the note, and remembers the words there.
  test("a first-event update stranded after its claim is remembered under its body's pairing", async () => {
    const r = await recoverUnreadNote({
      convId: 7853,
      noConversation: true,
      activated: true,
      senderId: 7853,
      bodyPairing: 88_853,
      strandedProcessing: true,
      viaJob: true,
    });
    expect(r.swept).toMatchObject({ owedTranscription: 1 });
    expect(r.sttCalls).toBe(1);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.armedPairings).toEqual([88_853]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.payload).toBeNull();
    // The contact the recovery created from the live conversation is the shared fixture's, which a
    // later test creates on its own.
    const created = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: 7853 },
      select: { contactId: true },
    });
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: 7853 },
      data: { contactId: null },
    });
    if (created.contactId !== null)
      await suDb.contact.delete({ where: { id: created.contactId } });
  });

  // An audio whose url has not landed yet is owed, and not reading it decides nothing anywhere: the
  // drain's first reading hands it to the recovery, a recovery run that still finds no url spends its
  // attempt and retries, and the run after the url lands reads the note and remembers it.
  test("an update whose audio has no url yet is retried by the recovery until the url lands", async () => {
    const r = await recoverUnreadNote({
      convId: 7854,
      stored: "read",
      urlFromRun: 2,
      runs: 2,
      viaJob: true,
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    expect(r.outcomes[0]).toMatchObject({ outcome: "fail" });
    expect(r.sttCalls).toBe(1);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.attempts).toBe(2);
  });

  // An audio whose url never lands is a reading that could not happen, not a route with nothing to
  // fold: the last attempt treats it as every unreadable note, with the marker and the loss line.
  test("the last attempt on an audio whose url never landed folds in the marker and says so", async () => {
    const r = await recoverUnreadNote({
      convId: 7857,
      urlFromRun: 99,
      attempts: 2,
    });
    expect(r.outcome).toBe("media_unread");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("mensagem de áudio não audível");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.memoryLines).toEqual([
      { level: "error", reason: "media_recovery_undecidable" },
    ]);
    // The words are lost: the closing line names that loss, and it is no recovery the rate counts.
    expect(r.deliveryLines).toEqual([
      { outcome: "media_unread", level: "warn", counted: false },
    ]);
  });

  // An agent with no transcription decides the note on its own, url or not: that is a decision, not
  // a reading that could not happen, so the row closes with nothing to append and no retry.
  test("an audio with no url on an agent with no transcription is decided, not retried", async () => {
    const r = await recoverUnreadNote({
      convId: 7860,
      stt: "off",
      urlFromRun: 99,
    });
    expect(r.outcome).toBe("decided");
    expect(r.sttCalls).toBe(0);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.attempts).toBe(1);
    expect(r.memoryLines).toEqual([]);
    expect(r.deliveryLines).toEqual([]);
  });

  // A row that died before its reading gets its first reading from the recovery, which asks the
  // election: one that cannot be read confirms no reader, so the row goes back owed but with no debt
  // recorded, and the next attempt asks again instead of reading on this route's word.
  test("a replay of a row never read asks the election, and an unreadable one leaves it owed unrecorded", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({ convId: 7864 });
      expect(r.outcome).toBe("media_undecided");
      expect(r.sttCalls).toBe(0);
      expect(r.armed).toEqual([]);
      expect(r.row.status).toBe("DEAD");
      expect(
        (
          await suDb.chatwootWebhookDelivery.findFirstOrThrow({
            where: { tenantId, conversationId: 7864, event: "message_updated" },
            select: { lateMediaOwed: true },
          })
        ).lateMediaOwed,
      ).toBeNull();
    } finally {
      election.mockRestore();
    }
  });

  // A watcher's row and the reader's of the same late note, each dying after its claim and before its
  // reading: the recovery gives each its first reading. The watcher is not the reader, so its row owes
  // nothing and closes without asking a provider, instead of being retried to the cap. The reader's
  // row is read and remembered.
  test("a watcher's row that died before its reading owes nothing on its recovery", async () => {
    const r = await recoverUnreadNote({
      convId: 7865,
      observerBesideResponder: true,
      observersRow: true,
      watcherStt: true,
      strandedProcessing: true,
      viaJob: true,
    });
    expect(r.outcome).toEqual({ outcome: "done" });
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.memoryLines).toEqual([]);
    expect(r.deliveryLines).toEqual([]);
  });

  test("the reader's row that died before its reading is read and remembered by its recovery", async () => {
    const r = await recoverUnreadNote({
      convId: 7866,
      observerBesideResponder: true,
      watcherStt: true,
      strandedProcessing: true,
      viaJob: true,
    });
    expect(r.outcome).toEqual({ outcome: "done" });
    expect(r.sttCalls).toBe(1);
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.row.status).toBe("PROCESSED");
  });

  // The coverage a turn recorded on the update's own row is the ledger's word as much as a sibling's.
  test("the last attempt on a note whose own row a turn covered closes as covered", async () => {
    const r = await recoverUnreadNote({
      convId: 7861,
      stt: "fails",
      attempts: 2,
      ownTurnCovered: true,
    });
    expect(r.outcome).toBe("covered");
    expect(r.armed).toEqual([]);
    expect(r.memoryLines).toEqual([]);
    expect(r.deliveryLines).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
  });

  // A responder switched off before the retry remembers nothing, and nobody else has the note: the
  // attempt is spent under the note's own reason (the account was read fine), retried to the cap, and
  // the row stays on the loss list.
  test("a stranded note whose responder was switched off is retried under the note's reason", async () => {
    const r = await recoverUnreadNote({
      convId: 7855,
      stored: "404",
      offAfterDrain: true,
      runs: 3,
      viaJob: true,
    });
    expect(r.afterDrain).toMatchObject({ status: "DEAD", recoveryArmed: true });
    for (const o of r.outcomes)
      expect(o).toEqual({
        outcome: "fail",
        error:
          "recovery: the voice note is still owed (it could not be read, or no route of this delivery could remember it)",
      });
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("DEAD");
    expect(r.row.attempts).toBe(3);
  });

  // The process died before the note's first reading, and the responder was switched off before the
  // recovery: the replay is that first reading, and a route switched off keeps the note owed.
  test("a note never read whose responder was switched off before the recovery stays owed", async () => {
    const r = await recoverUnreadNote({
      convId: 7889,
      offAfterDrain: true,
      bodyPairing: 88_889,
    });
    expect(r.outcome).toBe("media_undecided");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("DEAD");
    expect(r.row.payload).not.toBeNull();
    expect(r.row.lateMediaOwed).toBeNull();
  });

  // A caption sent with an unread note is the customer's text beside the marker, never its words.
  test("the last attempt that cannot read a captioned note keeps the caption apart", async () => {
    const r = await recoverUnreadNote({
      convId: 7887,
      stt: "fails",
      attempts: 2,
      caption: "ouve isso por favor",
    });
    expect(r.outcome).toBe("media_unread");
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("ouve isso por favor");
    expect(r.armed[0]).toContain("mensagem de áudio não audível");
    expect(r.armed[0]).not.toContain("<mensagem-de-audio>");
  });

  // The loss line belongs to the marker only: a last attempt that reads the words reports no loss.
  test("the last attempt that reads the note reports no loss", async () => {
    const r = await recoverUnreadNote({ convId: 7851, attempts: 2 });
    expect(r.outcome).toBe("recovered");
    expect(r.armed[0]).toContain("quero trocar o horário");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.memoryLines).toEqual([]);
  });

  test("a test responder outside an activation closes a stranded unread update", async () => {
    const r = await recoverUnreadNote({ convId: 7812, mode: "test" });
    expect(r.outcome).toBe("decided");
    expect(r.sttCalls).toBe(0);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.routeRemembers).toBe(false);
  });

  test("a test responder in an activated conversation reads a stranded unread update", async () => {
    const r = await recoverUnreadNote({
      convId: 7814,
      mode: "test",
      activated: true,
    });
    expect(r.outcome).toBe("decided");
    expect(r.sttCalls).toBe(1);
    expect(r.row.status).toBe("PROCESSED");
  });

  // A route that remembers nothing by design owes no late voice note, on its first reading or on a
  // replay: a test responder and a lone observer close the row whatever the election or the last
  // attempt, with no marker and no loss line, as before this debt existed.
  test("a test responder whose election cannot be read owes no note", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({
        convId: 7813,
        mode: "test",
        activated: true,
        attempts: 2,
      });
      expect(r.outcome).toBe("decided");
      expect(r.sttCalls).toBe(0);
      expect(r.statuses).toEqual(["PROCESSING", "PROCESSED"]);
      expect(r.memoryLines).toEqual([]);
    } finally {
      election.mockRestore();
    }
  });

  test("a test responder's first replay whose election cannot be read owes no note", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({
        convId: 7862,
        mode: "test",
        activated: true,
      });
      expect(r.outcome).toBe("decided");
      expect(r.sttCalls).toBe(0);
      expect(r.statuses).toEqual(["PROCESSING", "PROCESSED"]);
    } finally {
      election.mockRestore();
    }
  });

  test("an observer-only last attempt that cannot read the note owes nothing", async () => {
    const election = spyOn(
      mediaReaderModule,
      "mediaReaderFor",
    ).mockRejectedValue(new Error("injected: election unreadable"));
    try {
      const r = await recoverUnreadNote({
        convId: 7818,
        observerOnly: true,
        attempts: 2,
      });
      expect(r.outcome).toBe("decided");
      expect(r.armed).toEqual([]);
      expect(r.row.status).toBe("PROCESSED");
      expect(r.memoryLines).toEqual([]);
      expect(r.deliveryLines).toEqual([]);
    } finally {
      election.mockRestore();
    }
  });

  // The terminal line is filed under the agent whose route read the note, not the inbox's responder.
  test("an observer's last attempt files its unread-note error under the observer", async () => {
    const r = await recoverUnreadNote({
      convId: 7819,
      observerBesideGoneResponder: true,
      watcherStt: true,
      stt: "fails",
      attempts: 2,
    });
    expect(r.memoryLines).toEqual([
      { level: "error", reason: "media_recovery_undecidable" },
    ]);
    expect(r.memoryLineAgents).toEqual([watcherAgentDbId]);
  });

  // The marker of the last attempt that cannot be queued is not a recovery: the failure stays visible
  // and the row stays on the loss list, with no line saying the note was remembered as unread.
  test("the last attempt whose marker cannot be queued does not close the row", async () => {
    const r = await recoverUnreadNote({
      convId: 7808,
      stt: "fails",
      attempts: 2,
      base: appDb.$extends({
        query: {
          schedulerJob: {
            async $allOperations({ args, query }) {
              const shape = JSON.stringify(args, (_k, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (shape.includes("INGEST_MESSAGE"))
                throw new Error("injected: scheduler unavailable");
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient,
    });
    expect(r.outcome).toBeInstanceOf(Error);
    expect(r.armed).toEqual([]);
    expect(r.row.status).toBe("DEAD");
    expect(r.memoryLines).toEqual([]);
  });

  // The last attempt that still cannot read folds in the unread-audio marker, as a creation whose
  // transcription fails is, and says so where an operator reads.
  test("the last attempt that cannot read remembers the note as unread and says so", async () => {
    const r = await recoverUnreadNote({
      convId: 7805,
      stt: "fails",
      attempts: 2,
    });
    expect(r.outcome).toBe("media_unread");
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("mensagem de áudio não audível");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.row.routeRemembers).toBe(true);
    expect(r.memoryLines).toEqual([
      { level: "error", reason: "media_recovery_undecidable" },
    ]);
  });

  // With no turn recorded over the message, who holds the conversation now says nothing about whether
  // the words reached memory: the last attempt folds the marker in and reports the loss there too.
  test("the last attempt that cannot read a note on a conversation the bot holds still says so", async () => {
    const r = await recoverUnreadNote({
      convId: 7845,
      stt: "fails",
      attempts: 2,
      activated: true,
    });
    expect(r.outcome).toBe("media_unread");
    expect(r.armed).toHaveLength(1);
    expect(r.armed[0]).toContain("mensagem de áudio não audível");
    expect(r.row.status).toBe("PROCESSED");
    expect(r.memoryLines).toEqual([
      { level: "error", reason: "media_recovery_undecidable" },
    ]);
  });

  // The loss line is the proof the last attempt closes on: written before the settlement, and a line
  // that does not land keeps the row owed (DEAD, its body kept) instead of closing it with no notice.
  test("the last attempt whose loss line does not land keeps the row owed", async () => {
    const real = flowlogModule.writeFlowEvent;
    const write = spyOn(flowlogModule, "writeFlowEvent").mockImplementation(
      (async (ctx, ev, opts) =>
        (ev.detail as { reason?: string } | undefined)?.reason ===
        "media_recovery_undecidable"
          ? { delivered: false }
          : real(ctx, ev, opts)) as typeof real,
    );
    try {
      const r = await recoverUnreadNote({
        convId: 7846,
        stt: "fails",
        attempts: 2,
        bodyPairing: 88_846,
      });
      expect(r.outcome).toBe("media_undecided");
      expect(r.row.status).toBe("DEAD");
      expect(r.row.payload).not.toBeNull();
      expect(r.memoryLines).toEqual([]);
      write.mockRestore();
      // Out of attempts, the job's next run gives the row up and says so on the conversation, where
      // an operator reads: the loss does not stay in the table.
      const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, conversationId: 7846, event: "message_updated" },
        select: { id: true, attempts: true },
      });
      expect(row.attempts).toBe(MAX_RECOVERY_ATTEMPTS);
      await runRecoveryJob(
        {
          id: phantomJobId,
          tenantId,
          kind: "DELIVERY_RECOVERY",
          payload: { deliveryRowId: String(row.id) },
          attempts: 0,
          claimSeq: 0,
        },
        appDb,
      );
      expect(
        (await deliveryLines(r.convDbId)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "media_unread"]]);
    } finally {
      write.mockRestore();
    }
  });

  // A person resolving the conversation answers a customer, not the memory: the note still never
  // reached it, so the give-up says so at error, not as superseded.
  test("a note given up after the conversation was resolved is still announced as a lost note", async () => {
    const r = await recoverUnreadNote({
      convId: 7891,
      stt: "fails",
      attempts: MAX_RECOVERY_ATTEMPTS,
      bodyPairing: 88_891,
    });
    const row = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
      where: { tenantId, conversationId: 7891, event: "message_updated" },
      select: { id: true },
    });
    await runRecoveryJob(
      {
        id: phantomJobId,
        tenantId,
        kind: "DELIVERY_RECOVERY",
        payload: { deliveryRowId: String(row.id) },
        attempts: 0,
        claimSeq: 0,
      },
      appDb,
      { makeClient: stubChatwoot({ conv: { status: "resolved" } }).makeClient },
    );
    expect(
      (await deliveryLines(r.convDbId)).map((l) => [
        l.level,
        (l.detail as Record<string, unknown> | null)?.outcome,
      ]),
    ).toEqual([["error", "media_unread"]]);
  });

  // The sweep arms this replay for an observer's transcription on an inbox with no responder of
  // ours, because a stranded row cannot tell "owed nothing" from a failed arm. So the replay settles
  // it: the route reports it has no reader, and the row closes instead of retrying.
  test("an observer's transcription replay on an inbox with no responder closes without remembering", async () => {
    const convId = 8990;
    const messageId = 9490;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: true,
      receivedAgoMs: 20 * 60 * 1000,
    });
    const stub = stubChatwoot({
      conv: { status: "open", assigneeType: "User", assigneeId: 9 },
      page: audioPageWith(
        [{ id: messageId, transcript: "queria remarcar meu ingresso" }],
        OBSERVED_INBOX,
      ),
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(stub.sent).toEqual([]);
    const armed = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "INGEST_MESSAGE" },
      select: { payload: true },
    });
    expect(
      armed.filter((j) =>
        JSON.stringify(j.payload).includes(String(messageId)),
      ),
    ).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  // An inbox that still NAMES a responder while its bot is gone from Chatwoot — the state the console
  // shows as "missing". The watcher is then the only memory the inbox has, so its ingestion is what
  // strands the delivery, and the recorded route is the only thing that names it.
  test("an observer's stranded delivery is re-run on its route even where the inbox names a responder", async () => {
    const convId = 8976;
    const messageId = 9476;
    const observerRow = await suDb.inboxObserver.create({
      // Older than the delivery: the binding has to predate the message for the route to be its.
      data: {
        tenantId,
        inboxId: inboxDbId,
        agentId: watcherAgentDbId,
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      },
      select: { id: true },
    });
    const responderBot = await suDb.chatwootAgentBot.findFirstOrThrow({
      where: { tenantId, agentId: agentDbId },
    });
    await suDb.chatwootAgentBot.delete({ where: { id: responderBot.id } });
    try {
      await seedConversation(convId, {
        assigneeType: "User",
        assigneeId: 9,
        status: "open",
        lastEventAt: new Date((SENT_AT - 600) * 1000),
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeAgentBotId: OBSERVER_BOT_ID,
        routeObserved: true,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });

      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });

      expect(stub.sent).toEqual([]);
      const armed = await suDb.schedulerJob.findMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
        select: { payload: true },
      });
      expect(
        armed.some(
          (j) =>
            JSON.stringify(j.payload).includes(String(messageId)) &&
            JSON.stringify(j.payload).includes(String(watcherAgentDbId)),
        ),
      ).toBe(true);
    } finally {
      await suDb.inboxObserver.delete({ where: { id: observerRow.id } });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: responderBot.chatwootInstanceId,
          agentId: responderBot.agentId,
          chatwootAgentBotId: responderBot.chatwootAgentBotId,
          accessToken: responderBot.accessToken,
          webhookSecret: responderBot.webhookSecret,
          webhookRouteTokenHash: responderBot.webhookRouteTokenHash,
          name: responderBot.name,
        },
      });
    }
  });

  // The observer's replay beside a responder that ALREADY has the message: the receiver stands its
  // ingestion down on purpose, so nothing is enqueued and nothing is lost. Read as "no route looked",
  // the row would go back on the worklist and retry until its attempts ran out, for no loss.
  test("an observer's replay that stood down for the responder is still closed", async () => {
    const convId = 8894;
    const messageId = 9494;
    const observerRow = await suDb.inboxObserver.create({
      // Older than the delivery: the binding has to predate the message for the route to be its.
      data: {
        tenantId,
        inboxId: inboxDbId,
        agentId: watcherAgentDbId,
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      },
      select: { id: true },
    });
    try {
      await seedConversation(convId, {
        assigneeType: "User",
        assigneeId: 9,
        status: "open",
        lastEventAt: new Date((SENT_AT - 600) * 1000),
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeAgentBotId: OBSERVER_BOT_ID,
        routeObserved: true,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }]),
      });

      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });

      // Settled, not put back: the responder of this inbox has the message, which is a decision and
      // not a silence.
      expect((await ledger(rowId)).status).toBe("PROCESSED");
      expect(stub.sent).toEqual([]);
    } finally {
      await suDb.inboxObserver.delete({ where: { id: observerRow.id } });
    }
  });

  // The role travels with the replay: unbinding the observer and promoting its agent between the
  // strand and the recovery must not turn a watcher's delivery into an answering one.
  test("a stranded observer delivery stays an observer's, even after its binding is gone", async () => {
    const convId = 8977;
    const messageId = 9477;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: true,
    });
    // The binding is gone and the agent answers now: everything a role inference would read
    // has changed.
    const rows = await suDb.inboxObserver.findMany({
      where: { tenantId, agentId: watcherAgentDbId },
      select: { id: true, inboxId: true, agentId: true, createdAt: true },
    });
    await suDb.inboxObserver.deleteMany({
      where: { tenantId, agentId: watcherAgentDbId },
    });
    await suDb.agent.update({
      where: { id: watcherAgentDbId },
      data: { mode: "production" },
    });
    try {
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
      });

      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });

      // Nothing said, and the row closed on the watcher's path: taken for the responder's, the
      // agent now in production would have been asked to answer.
      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).toBe("PROCESSED");
    } finally {
      await suDb.agent.update({
        where: { id: watcherAgentDbId },
        data: { mode: "monitoring" },
      });
      for (const r of rows) {
        await suDb.inboxObserver.create({
          data: {
            tenantId,
            inboxId: r.inboxId,
            agentId: r.agentId,
            createdAt: r.createdAt,
          },
        });
      }
    }
  });

  // A Chatwoot bot id is mutable: re-provisioning after an out-of-band deletion gives the persona a
  // new one, and the row still names the old. Replayed anyway, the route would resolve nothing and
  // the message would be consumed by the recovery that exists to save it.
  test("a stranded observer delivery whose bot id no longer exists is not replayed", async () => {
    const convId = 8975;
    const messageId = 9475;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID + 90,
      routeObserved: true,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("DEAD");
  });

  // NULL IS "NOBODY DECIDED", and guessing "the responder's" is the outcome the recorded role exists
  // to prevent: on an inbox nobody of ours answers the observation is lost without a trace, and on a
  // shared one the responder answers a message its own route already carried. The OBSERVER's role is
  // not a guess where the bot's agent observed the inbox before the delivery arrived (one agent cannot
  // both answer and watch an inbox), the rule the human-reply recovery already follows; without that,
  // the row stays dead.
  test("a stranded delivery that names its bot and no role, received before that bot's agent observed the inbox, is not replayed", async () => {
    const convId = 8978;
    const messageId = 9478;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
      // Older than the observer row (three hours back): the binding says nothing about this route.
      receivedAgoMs: 4 * 60 * 60 * 1000,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("DEAD");
  });

  test("a stranded delivery that names its bot and no role, whose agent already observed the inbox, is replayed as that observer's", async () => {
    const convId = 8999;
    const messageId = 9599;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    // Replayed on the watcher's path: nothing said to the customer, the row settled.
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  // A responder's doubtful send decides every row of the message, a row that never stated its role
  // included. Its replay posts nothing when the evidence says observer, so the decision does not stop
  // the ingestion it owes.
  test("a decided row that names its bot and no role, whose agent already observed the inbox, is still replayed as that observer's", async () => {
    const convId = 9048;
    const messageId = 9548;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    await suDb.chatwootWebhookDelivery.update({
      where: { id: rowId },
      data: { sendUnconfirmedAt: new Date() },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  test("a stranded delivery that names its bot and no role, whose agent already observed the inbox, is replayed as that observer's on WhatsApp past ninety minutes", async () => {
    // An append owes no reply, so it keeps six hours, not the reply's ninety minutes.
    const channelBefore = await suDb.inbox.findUniqueOrThrow({
      where: { id: observedInboxDbId },
      select: { channelType: true },
    });
    await suDb.inbox.update({
      where: { id: observedInboxDbId },
      data: { channelType: "Channel::Whatsapp" },
    });
    try {
      const convId = 8984;
      const messageId = 9598;
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          status: "open",
          assigneeType: "User",
          assigneeId: 9,
          inboxId: observedInboxDbId,
          threadId: threadOf(convId),
          lastEventAt: new Date((SENT_AT - 600) * 1000),
          contactInboxId: 71_000 + convId,
        },
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeAgentBotId: OBSERVER_BOT_ID,
        routeObserved: null,
        receivedAgoMs: 2 * 60 * 60 * 1000,
      });
      const stub = stubChatwoot({
        page: pageWith(
          [
            {
              id: messageId,
              content: "oi",
              createdAt: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
            },
          ],
          OBSERVED_INBOX,
        ),
      });

      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      // Replayed on the watcher's path: nothing said to the customer, the row settled.
      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).toBe("PROCESSED");
    } finally {
      await suDb.inbox.update({
        where: { id: observedInboxDbId },
        data: channelBefore,
      });
    }
  });

  test("a stranded delivery that names its bot and no role, whose agent already observed the inbox, is replayed as that observer's even after a newer message", async () => {
    const convId = 8985;
    const messageId = 9899;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      // The customer wrote again before the recovery: a reply would be stale, an append is not.
      page: pageWith(
        [
          { id: messageId, content: "oi" },
          { id: messageId + 1, content: "alguém aí?" },
        ],
        OBSERVED_INBOX,
      ),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    // Replayed on the watcher's path: nothing said to the customer, the row settled.
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  test("a stranded delivery that names its bot and no role, on a conversation the mirror knows without an inbox, settles only on its append", async () => {
    // The mirror names no inbox, so the role is derived late, off the message's own inbox; the
    // watcher is switched off, so nothing is appended, and that must not read as recovered.
    const convId = 8983;
    const messageId = 9597;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: null,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });
    await suDb.agent.update({
      where: { id: watcherAgentDbId },
      data: { enabled: false },
    });
    try {
      const outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
      expect(outcome).not.toBe("recovered");
      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).not.toBe("PROCESSED");
    } finally {
      await suDb.agent.update({
        where: { id: watcherAgentDbId },
        data: { enabled: true },
      });
    }
  });

  test("a stranded delivery that names its bot and no role, on a conversation the mirror knows without an inbox, is replayed as the observer's after a newer message", async () => {
    // The role comes off the LIVE conversation's inbox, read before the checks only a reply owes.
    const convId = 8982;
    const messageId = 9596;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: null,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith(
        [
          { id: messageId, content: "oi" },
          { id: messageId + 1, content: "alguém aí?" },
        ],
        OBSERVED_INBOX,
      ),
      conv: { inboxId: OBSERVED_INBOX },
    });
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  // With no mirror row, a snapshot that names the observed inbox but not who holds the conversation
  // proves nothing about the route's bot: the recovery retries, and no role is written for a retry or
  // the announcer to trust.
  test("a stranded delivery with no role and no mirror row, whose live read does not say who holds it, writes no role", async () => {
    const convId = 9071;
    const messageId = 9571;
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });
    const ownerless: Stub["makeClient"] = async (...args) =>
      Object.assign(await stub.makeClient(...args), {
        getConversation: async (id: number) => ({
          id,
          status: "pending",
          inbox_id: OBSERVED_INBOX,
        }),
      });
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: { ...depsWith(stub), makeClient: ownerless },
      }),
    ).toBe("unreachable");
    expect(stub.sent).toEqual([]);
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: rowId },
          select: { routeObserved: true },
        })
      ).routeObserved,
    ).toBeNull();
  });

  test("a stranded delivery that names its bot and no role, on a conversation the live read says that bot holds, is not replayed as an observer's", async () => {
    // The mirror says a person holds it; the live snapshot, which the recovery reconciles, says the
    // route's own bot does. Either reading is enough to refuse the observer's role.
    const convId = 8973;
    const messageId = 9595;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
      conv: {
        assigneeType: "AgentBot",
        assigneeId: OBSERVER_BOT_ID,
        inboxId: OBSERVED_INBOX,
        updatedAt: SENT_AT + 60,
      },
    });
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("DEAD");
    // NOTE: nor is the observer's role written on the row for a later reader to trust.
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: rowId },
          select: { routeObserved: true },
        })
      ).routeObserved,
    ).toBeNull();
  });

  test("a stranded delivery that names its bot and no role, on a conversation that bot holds, is not replayed as an observer's", async () => {
    const convId = 8986;
    const messageId = 9799;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        // Held by the route's own bot: live, that delivery takes the responder's path.
        assigneeType: "AgentBot",
        assigneeId: OBSERVER_BOT_ID,
        inboxId: observedInboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: OBSERVER_BOT_ID,
      routeObserved: null,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }], OBSERVED_INBOX),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("DEAD");
  });

  // ONE BOT SERVES EVERY ROLE ITS AGENT HOLDS, so an observer unobserved and then bound as the
  // responder carries the same Chatwoot id it had as the watcher. Bot equality then reads "the route
  // is the responder's" off a binding that did not exist when the message arrived, and a delivery
  // whose role was never stated would be replayed as an answering one — a late reply to a customer.
  test("a stranded delivery with no role, against a responder binding made after it, is not replayed", async () => {
    const convId = 8979;
    const messageId = 9479;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      // The inbox's OWN responder bot: the equality test above passes, and only the binding's age
      // says the role is unknowable.
      routeAgentBotId: AGENT_BOT_ID,
      routeObserved: null,
      receivedAgoMs: 60 * 60 * 1000,
    });
    await suDb.inbox.update({
      where: { id: inboxDbId },
      data: { responderBoundAt: new Date(Date.now() - 30 * 60 * 1000) },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).toBe("DEAD");
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { responderBoundAt: null },
      });
    }
  });

  // The same decided row that never stated its role, on the responder's own route: nothing says it
  // was an observer's, so the recovery ends on the decision instead of replaying a possible answer.
  test("a decided row that names the responder's bot and no role ends on the decision", async () => {
    const convId = 9051;
    const messageId = 9551;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: AGENT_BOT_ID,
      routeObserved: null,
    });
    await suDb.chatwootWebhookDelivery.update({
      where: { id: rowId },
      data: { sendUnconfirmedAt: new Date() },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("superseded");
    // Ended before Chatwoot is asked anything.
    expect(stub.asked).toEqual([]);
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  // ...AND THE SAME ROW, WITH THE GENERATION SAYING NO BINDING MOVED, IS REPLAYED. The stamp alone
  // refuses too much: an inbox bound while its own traffic was in flight produces this pair. The
  // generation moves on every binding write and nothing else, so when it has not moved since
  // receipt, the stamp is an artifact rather than a rebind.
  test("a stranded delivery with no role, against a binding stamp the generation contradicts, is replayed", async () => {
    const convId = 8987;
    const messageId = 9487;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const inboxNow = await suDb.inbox.findUniqueOrThrow({
      where: { id: inboxDbId },
      select: { bindingGeneration: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: AGENT_BOT_ID,
      routeObserved: null,
      receivedAgoMs: 60 * 60 * 1000,
      // Received under the world the inbox is still in: nothing about who routes it has moved
      // since, whatever the stamp below says.
      bindingGeneration: inboxNow.bindingGeneration,
    });
    await suDb.inbox.update({
      where: { id: inboxDbId },
      data: { responderBoundAt: new Date(Date.now() - 30 * 60 * 1000) },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      expect(stub.sent).toEqual([[convId, REPLY]]);
      expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { responderBoundAt: null },
      });
    }
  });

  // ...and where BOTH facts say so, the refusal stands: the generation moved since receipt AND the
  // responder binding is younger than the delivery.
  test("a stranded delivery with no role, against a binding both facts call younger than it, is not replayed", async () => {
    const convId = 8989;
    const messageId = 9489;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const inboxNow = await suDb.inbox.findUniqueOrThrow({
      where: { id: inboxDbId },
      select: { bindingGeneration: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: AGENT_BOT_ID,
      routeObserved: null,
      receivedAgoMs: 60 * 60 * 1000,
      bindingGeneration: inboxNow.bindingGeneration - 1,
    });
    await suDb.inbox.update({
      where: { id: inboxDbId },
      data: { responderBoundAt: new Date(Date.now() - 30 * 60 * 1000) },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unrecoverable");
      expect(stub.sent).toEqual([]);
      expect((await ledger(rowId)).status).toBe("DEAD");
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { responderBoundAt: null },
      });
    }
  });

  // ...and the same row against a binding OLDER than it recovers as it always did: the age is only
  // ever a refusal, never a new reason to replay.
  test("a stranded delivery with no role, against a responder binding older than it, is replayed", async () => {
    const convId = 8980;
    const messageId = 9480;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      routeAgentBotId: AGENT_BOT_ID,
      routeObserved: null,
      receivedAgoMs: 60 * 60 * 1000,
    });
    await suDb.inbox.update({
      where: { id: inboxDbId },
      data: { responderBoundAt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      expect(stub.sent).toEqual([[convId, REPLY]]);
      expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { responderBoundAt: null },
      });
    }
  });

  test("a newest page that does not reach the stranded message refuses", async () => {
    // One unanchored page is the newest twenty. Twenty outgoing or activity messages since the
    // strand push a newer CUSTOMER message off it, and `maxIncomingId` would then find nothing and
    // replay a message the customer passed hours ago. The page answers the question only when it
    // holds something at or below the stranded id.
    const convId = 8953;
    const messageId = 9453;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }]),
      // A page of OUTGOING messages, every id above the stranded one. `maxIncomingId` finds nothing
      // in it — which is exactly the trap: the page says "no newer customer message" while never
      // reaching back far enough to have seen one.
      recent: {
        payload: Array.from({ length: 20 }, (_, i) => ({
          id: messageId + 10 + i,
          content: `nota ${i}`,
          message_type: 1,
          private: false,
          inbox_id: CHATWOOT_INBOX_ID,
          created_at: SENT_AT,
          sender: { id: 5, name: "Atendente" },
          attachments: [],
        })),
      },
    });
    const turns = { built: 0 };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("unrecoverable");
    expect(turns.built).toBe(0);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("an empty newest page is a degraded read, not a busy conversation", async () => {
    // The account rendered nothing where the anchored read just found this message. That is the
    // account answering with something unusable, which the next attempt may not — so it keeps its
    // budget instead of being written off.
    const convId = 8954;
    const messageId = 9454;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }]),
      recent: { payload: [] },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unreachable");
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a customer who wrote again is not answered about the older message", async () => {
    // `shouldPost` withholds a reply to a message a newer one passed, yet the path settles the
    // row, so without this check the recovery would spend a model call and close the loss unanswered
    // (the newer turn only read its own trigger text). `unrecoverable`, asked before the claim: a
    // newer message never un-arrives, and the row stays DEAD where an operator can read it.
    const convId = 8940;
    const messageId = 9443;
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }]),
      // The customer wrote again while the row sat stranded.
      recent: pageWith([
        { id: messageId, content: "tem alguém?" },
        { id: messageId + 4, content: "esqueça, já resolvi" },
      ]),
    });
    const turns = { built: 0 };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    // NOTE: no turn is built: the refusal is asked before the claim, so it spends neither an attempt
    // nor a model call.
    expect(turns.built).toBe(0);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    // And no closing line: the loss is still open.
    const lines = await deliveryLines(conv.id);
    expect(
      lines.filter(
        (l) => (l.detail as Record<string, unknown>).outcome === "recovered",
      ),
    ).toEqual([]);
  });

  test("a newer OUTGOING message does not block the recovery", async () => {
    // The predicate is the delivery path's own (`maxIncomingId`), so only what the CUSTOMER said
    // counts. An away message, an operator's note or our own reply posted after the strand moves the
    // conversation forward without answering the stranded message, and refusing there would leave a
    // recoverable customer message sitting in the worklist forever.
    const convId = 8941;
    const messageId = 9444;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const page = pageWith([{ id: messageId, content: "tem alguém?" }]);
    const stub = stubChatwoot({
      page,
      recent: {
        payload: [
          ...page.payload,
          {
            id: messageId + 4,
            content: "Estamos fora do horário de atendimento.",
            // OUTGOING, in the integer spelling the REST read uses.
            message_type: 1,
            private: false,
            inbox_id: CHATWOOT_INBOX_ID,
            created_at: SENT_AT,
            sender: { id: 5, name: "Atendente" },
            attachments: [],
          },
        ],
      },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  test("the recovered message advances the inbound watermark, even past the conversation's own state", async () => {
    // `lastInboundAt` anchors the follow-up "new episode" gate and the WhatsApp 24h window, so
    // the recovered customer message must move it. The hard case: an away message after the strand
    // puts live activity AHEAD of the message, and the rebuilt body (stamped with its `created_at`)
    // lands in the mirror's stale branch, where the watermark would otherwise stay NULL.
    const convId = 8956;
    const messageId = 9456;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const page = pageWith([{ id: messageId, content: "tem alguém?" }]);
    const stub = stubChatwoot({
      page,
      // Five minutes past the stranded message: the away message's own time, which is what the
      // account reports as the conversation's last activity.
      conv: { lastActivityAt: SENT_AT + 300 },
      recent: {
        payload: [
          ...page.payload,
          {
            id: messageId + 4,
            content: "Estamos fora do horário de atendimento.",
            message_type: 1,
            private: false,
            inbox_id: CHATWOOT_INBOX_ID,
            created_at: SENT_AT + 300,
            sender: { id: 5, name: "Atendente" },
            attachments: [],
          },
        ],
      },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);

    const after = await suDb.conversation.findFirst({
      where: { tenantId, chatwootConversationId: convId },
      select: { lastInboundAt: true, lastEventAt: true },
    });
    // The customer's message, not the away message and not `now`.
    expect(after?.lastInboundAt).toEqual(new Date(SENT_AT * 1000));
    // And the conversation's own state still holds the LATER time, so the watermark moved without
    // dragging the state backwards with it.
    expect(after?.lastEventAt).toEqual(new Date((SENT_AT + 300) * 1000));
  });

  test("the fence reads the contact inbox the conversation is on NOW, not the one it loaded", async () => {
    // src/modules/chatwoot/mirror.ts writes `contactInboxId` on an unversioned event, so a
    // webhook during the REST reads can move the conversation to another graph thread; the fence must
    // ask about the NEW one. The move happens inside the anchored read, and the claim sits on the new
    // thread with this process's registry emptied: a live turn on another replica.
    const convId = 8957;
    const messageId = 9457;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const movedContactInboxId = 71_000 + convId + 1;
    const owner = {
      tenantId,
      instanceId,
      contactInboxId: movedContactInboxId,
      graphThreadId: contactInboxThreadId(
        tenantId,
        instanceId,
        movedContactInboxId,
      ),
    };
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      onAnchoredRead: async () => {
        await suDb.conversation.update({
          where: { id: conv.id },
          data: { contactInboxId: movedContactInboxId },
        });
      },
    });
    const hold = await markTurnOwning(owner, appDb);
    clearTurnInFlight(owner.graphThreadId);

    let outcome: string;
    try {
      outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
    } finally {
      markTurnInFlight(owner.graphThreadId);
      await clearTurnOwning(owner, appDb, hold);
    }

    expect(outcome).toBe("deferred");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a turn that THREW does not close the loss, and the row goes back to DEAD", async () => {
    // `processChatwootDelivery` catches its own turn failure and settles the row, which is right
    // for a live delivery but not for a recovery, which exists to ANSWER. The attempt stays SPENT
    // (the claim stamped it): the budget bounds the retrying, or it would run to the age ceiling.
    const convId = 8958;
    const messageId = 9458;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: {
          ...depsWith(stub),
          makeModel: () => {
            throw new Error("provider 500");
          },
        },
      }),
    ).toBe("unreachable");

    expect(stub.sent).toEqual([]);
    // Back in the worklist, with the attempt counted.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    // NOTE: no closing line: the operator's page stays open. Keyed by the mirror's ROW id, which the
    // writer files against; the Chatwoot number would match nothing and pass vacuously.
    expect(await deliveryLines(conv.id)).toEqual([]);
  });

  // The row left on PROCESSED with nobody answered, because putting it back failed: the state nothing
  // revisits, so the recovery says the loss itself instead of leaving it to a DEAD row that is not.
  test("a row that cannot be put back says the message went unanswered", async () => {
    const convId = 18935;
    const messageId = 19445;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const fn = `refuse_put_back_${rowId}`;
    await suDb.$executeRawUnsafe(
      `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id = ${rowId} AND OLD.status = 'PROCESSED' AND NEW.status = 'DEAD' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`,
    );
    await suDb.$executeRawUnsafe(
      `CREATE TRIGGER ${fn} BEFORE UPDATE ON chatwoot_webhook_deliveries FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: {
          ...depsWith(stub),
          sleep: async () => {},
          makeModel: () => {
            throw new Error("provider 500");
          },
        },
      });
    } finally {
      await suDb.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS ${fn} ON chatwoot_webhook_deliveries`,
      );
      await suDb.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
    expect((await ledger(rowId)).status).toBe("PROCESSED");
    const lines = await deliveryLines(conv.id);
    expect(
      lines.map((l) => [
        l.level,
        (l.detail as Record<string, unknown> | null)?.outcome,
      ]),
    ).toEqual([["error", "unanswered"]]);
  });

  test("a BURST stranded together is answered once, and the older row stays on the page", async () => {
    // One process death can strand two messages, two DEAD rows. The newest row's recovery sends
    // ONE reply; the older row stays DEAD with no attempt spent and its page open. The older TEXT is
    // not read (a direct turn carries only its own trigger), a bound of the delivery path: gathering a
    // burst is the flush's job, not reimplemented here.
    const convId = 8959;
    const older = 9459;
    const newer = 9460;
    const conv = await seedConversation(convId);
    const rowOlder = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: older,
    });
    const rowNewer = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: newer,
    });
    const stub = stubChatwoot({
      page: pageWith([
        { id: older, content: "quanto custa?" },
        { id: newer, content: "e vocês atendem no sábado?" },
      ]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowOlder,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowNewer,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");

    // ONE reply. Two would be the harm the newest-message check exists for.
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowOlder)).toEqual({ status: "DEAD", attempts: 0 });
    expect(await ledger(rowNewer)).toEqual({
      status: "PROCESSED",
      attempts: 1,
    });
    // Exactly one closing line, for the row that actually closed.
    const lines = await deliveryLines(conv.id);
    expect(lines.length).toBe(1);
  });

  test("a reply WITHHELD to a message that landed mid-turn does not close the loss", async () => {
    // A message sent after the freshness read can be delivered while this turn builds;
    // `shouldPost` then stands down, which a recovery cannot lean on because that delivery may have
    // finished before the stranded text was ingested. The newer message appears only on the SECOND
    // unanchored read (`shouldPost`'s), or the earlier freshness check would refuse instead.
    const convId = 8960;
    const messageId = 9461;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      recentAfterFirst: pageWith([
        { id: messageId, content: "oi" },
        { id: messageId + 5, content: "ainda estou aqui?" },
      ]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("superseded");

    // NOTE: the turn really reached `shouldPost` (two unanchored reads), or the refusal proves nothing
    // about the turn.
    expect(stub.asked.filter(([, before]) => before === undefined).length).toBe(
      2,
    );
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    expect(await deliveryLines(conv.id)).toEqual([]);
  });

  test("the rebuilt BODY carries the moved contact inbox, not the one loaded", async () => {
    // The fence and the body come from the same reading: the body's mirror write assigns
    // `contactInboxId` on an unversioned event, so a body with the pre-read pairing would put it BACK
    // and the turn would run on an unfenced thread. Nobody holds the new thread, so it runs through.
    const convId = 8961;
    const messageId = 9462;
    // Behind the message, so the rebuilt body reaches the branch that ASSIGNS the pairing; the
    // stale branch writes no `contactInboxId`, and the assertion would hold vacuously.
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const moved = 71_000 + convId + 1;
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      onAnchoredRead: async () => {
        await suDb.conversation.update({
          where: { id: conv.id },
          data: { contactInboxId: moved },
        });
      },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");

    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { contactInboxId: true },
        })
      ).contactInboxId,
    ).toBe(moved);
  });

  test("an inbox REBOUND mid-recovery answers as the persona it is bound to now", async () => {
    // The route id stays the same; what moves is the AGENT the inbox points at, and with it the
    // persona's bot. Handing the path the old bot while it resolves the new one makes the ownership
    // gate read the new bot as another party and consume the message. Asserted on the closing line's
    // agent and on the reply going out.
    const convId = 8963;
    const messageId = 9464;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      onAnchoredRead: async () => {
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { agentId: secondAgentDbId },
        });
      },
    });

    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      expect(stub.sent).toEqual([[convId, REPLY]]);
      const closing = await deliveryLines(conv.id);
      expect(closing.length).toBe(1);
      expect(closing[0]?.agentId).toBe(secondAgentDbId);
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { agentId: agentDbId },
      });
    }
  });

  test("the conversation key is HELD across the handoff, not just probed before it", async () => {
    // A follow-up NUDGE needs no customer message and can start between the fence and
    // `runAgentTurn`'s own claim; `followUpHandler` reads the CONVERSATION key, so holding it from the
    // fence to the handoff makes it reschedule. Observed at `deps.makeClient`, which the path calls
    // BEFORE the turn.
    const convId = 8966;
    const messageId = 9467;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const held: boolean[] = [];
    const deps: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (...a: Parameters<Stub["makeClient"]>) => {
        held.push(isTurnInFlight(threadOf(convId)));
        return stub.makeClient(...a);
      },
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps,
      }),
    ).toBe("recovered");

    // NOTE: [0] is the recovery's own build, before the hold. [1] is the path's, inside the hold and
    // before the turn: the one that is `false` without the mark. [2] and [3] are inside the turn (the
    // post gate, then again after the first balloon's typing pause), `true` either way, so asserting
    // "some of them" would prove nothing.
    expect(held).toEqual([false, true, true, true]);
    // Balanced: a mark left behind would make every reader defer on this conversation forever.
    expect(isTurnInFlight(threadOf(convId))).toBe(false);
  });

  test("a message with NO created_at is a degraded read, not a message to replay", async () => {
    // The body's `last_activity_at` is the REST `created_at`, which keeps `lastInboundAt` (the
    // follow-up gate and 24h window anchor) on the customer's clock. The mirror APPLIES an undated
    // event (nothing to order it by) and moves the watermark to now, so the guard sits here.
    const convId = 8967;
    const messageId = 9468;
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const before = await suDb.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      select: { lastInboundAt: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const page = pageWith([{ id: messageId, content: "oi" }]) as {
      payload: Record<string, unknown>[];
    };
    for (const m of page.payload) delete m.created_at;
    const stub = stubChatwoot({ page });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unreachable");
    expect(stub.sent).toEqual([]);
    // NOTE: the attempt is not spent: a degraded read is the account's, and the next may answer.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    // And the anchor did not move.
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { lastInboundAt: true },
        })
      ).lastInboundAt,
    ).toEqual(before.lastInboundAt);
  });

  test("a conversation RESOLVED mid-rescue is seen, though the live snapshot never was", async () => {
    // The live snapshot is read FIRST, so the body states the MIRROR ROW, not the snapshot;
    // `shouldBotHandle` reads status off the body with no fallback. Status isolates this (the assignee
    // falls back to the mirror, so it would pass either way). The resolve's version is AHEAD of the
    // snapshot, as its webhook's would be, or the reconcile drops it as stale. Which reading of the
    // row (`mirrorNow` or `reconciled.state`) has no seam to test; only "not the snapshot" is pinned.
    const convId = 8968;
    const messageId = 9469;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      onAnchoredRead: async () => {
        await suDb.conversation.update({
          where: { id: conv.id },
          data: {
            status: "resolved",
            chatwootStatusAt: SENT_AT + 3600,
          },
        });
      },
    });
    const turns = { built: 0 };

    // The path ran, which is what "recovered" says; it does not say anybody was spoken to.
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([]);
    // NOTE: no turn was built: a reply after the operator's resolve would reopen the conversation in
    // Chatwoot over a message they already dealt with.
    expect(turns.built).toBe(0);
  });

  test("a route the mirror never learned reaches the GATES, not just the turn", async () => {
    // `runAgentTurn` resolves the agent from the EVENT's inbox, but `maybeConsumeCommandOrGate`
    // reads `Conversation.inboxId`; with it null, no gate runs (test mode, availability, contact auth)
    // while the turn does, so an unactivated TEST agent would answer a customer. The event is STALE
    // on purpose: the mirror writes that column only when an event wins the ordering.
    const convId = 8969;
    const messageId = 9470;
    const conv = await seedConversation(convId, {
      inboxId: null,
      lastEventAt: new Date((SENT_AT + 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      conv: { lastActivityAt: SENT_AT + 600 },
    });
    const turns = { built: 0 };

    await asTestModeAgent(() =>
      recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    );

    // The customer heard nothing from a test-mode agent they never activated.
    expect(stub.sent).toEqual([]);
    expect(turns.built).toBe(0);
    // NOTE: and the mirror learned its route, which is what let the gate find the agent: repaired
    // rather than bypassed, the same way the conversation's state is.
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { inboxId: true },
        })
      ).inboxId,
    ).toBe(inboxDbId);
  });

  test("the contact's identity is left where the mirror holds it, not restated at the message's clock", async () => {
    // Carrying the live `meta.sender` looks right (`authorizeContact` fails closed on the STORED
    // identity), but the body's clock is the stranded message's; with the contact positioned at that
    // same second and the live phone different, the mirror's tie rule drops BOTH readings and the
    // contact reads `no_identity`. Why: src/modules/chatwoot/recover-payload.ts, `RecoveryConversation`.
    const convId = 8981;
    const messageId = 9481;
    const CONTACT_CW = 77;
    const contact = await suDb.contact.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootContactId: CONTACT_CW,
        phone: "+5511900000000",
        // Positioned at the stranded message's own second, as a sibling of its burst would leave it.
        phoneAt: new Date(SENT_AT * 1000),
      },
      select: { id: true },
    });
    const conv = await seedConversation(convId);
    await suDb.conversation.update({
      where: { id: conv.id },
      data: { contactId: contact.id },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    // The customer changed number AFTER that burst, so the live read disagrees with the stored
    // value at the same position: the one shape that empties the field.
    const inner = stub.makeClient;
    const deps: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (...a: Parameters<Stub["makeClient"]>) => {
        const c = (await inner(...a)) as unknown as Record<string, unknown>;
        const orig = c.getConversation as (
          id: number,
        ) => Promise<Record<string, unknown>>;
        c.getConversation = async (id: number) => {
          const r = await orig(id);
          (r.meta as Record<string, unknown>).sender = {
            id: CONTACT_CW,
            name: "Cliente",
            phone_number: "+5511911111111",
          };
          return r;
        };
        return c as never;
      },
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps,
      }),
    ).toBe("recovered");

    const after = await suDb.contact.findUniqueOrThrow({
      where: { id: contact.id },
      select: { phone: true, phoneAt: true },
    });
    // Untouched in BOTH directions: not emptied, and not overwritten with a value read an hour
    // later under a position from an hour before.
    expect(after.phone).toBe("+5511900000000");
    expect(after.phoneAt?.getTime()).toBe(SENT_AT * 1000);
  });

  test("a human who takes over DURING the turn is a legitimate close", async () => {
    // The gate let this through and the human arrived while the model worked; the runtime's
    // ownership re-check withholds the reply as `taken-over`. That is a CLOSE (`consumed_late`): the
    // human will answer, and a DEAD row would page an operator about it.
    const convId = 8992;
    const messageId = 9492;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    // AWAITED from the model's own `invoke`. `makeModel` is synchronous, so a write there races
    // the re-check; the context reads (`listLabels`...) are CACHED per instance and never fire in a
    // full-suite run. Proxied through `bindTools`, whose returned object would drop a bare patch.
    let taken = false;
    const takeOver = async () => {
      if (taken) return;
      taken = true;
      await suDb.conversation.update({
        where: { id: conv.id },
        data: { assigneeType: "User", assigneeId: 4242 },
      });
    };
    const patch = (target: Record<string, unknown>): Record<string, unknown> =>
      new Proxy(target, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r);
          if (k === "bindTools" && typeof v === "function")
            return (...a: unknown[]) =>
              patch(
                (v as (...x: unknown[]) => Record<string, unknown>).apply(t, a),
              );
          if (k === "invoke" && typeof v === "function")
            return async (...a: unknown[]) => {
              await takeOver();
              return (v as (...x: unknown[]) => unknown).apply(t, a);
            };
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    const deps: RuntimeDeps = {
      ...depsWith(stub),
      makeModel: () =>
        patch(
          new FakeListChatModel({
            responses: [REPLY],
          }) as unknown as Record<string, unknown>,
        ) as never,
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps,
      }),
    ).toBe("recovered");

    // The takeover really landed inside the turn, or this measures nothing.
    expect(taken).toBe(true);
    // Nothing posted over the human, and the row left the worklist all the same.
    expect(stub.sent).toEqual([]);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  test("a guardrail that deliberately silences the message DOES close the loss", async () => {
    // `blocked` (a guardrail with `action: "silent"`) differs from `empty` by WHO decided: the
    // operator's policy, which a rerun reproduces, so it closes the loss. Driven through the real
    // guardrail: its model comes from `deps.makeModel`, and `deepseek` asks for a PROSE verdict, so
    // a fake answering `{"violated": true}` is a real trip.
    const convId = 8994;
    const messageId = 9494;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: agentDbId },
      select: { settings: true },
    });
    // A resolvable credential, because a guardrail whose key does not resolve FAILS OPEN by
    // design (`credential_not_found`); without it this measures the fail-open path.
    const cred = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: `guard-${process.pid}`,
        secret: encryptJson("guard-key"),
        kind: "generic",
      },
      select: { id: true },
    });
    await suDb.agent.update({
      where: { id: agentDbId },
      data: {
        settings: {
          ...(before.settings as Record<string, unknown>),
          guardrails: {
            enabled: true,
            provider: "deepseek",
            model: "guard-1",
            credentialRef: `vault:${cred.id}`,
            input: {
              enabled: true,
              action: "silent",
              checks: { toxicity: true },
            },
          },
        },
      },
    });
    const turns = { built: 0 };
    try {
      const deps: RuntimeDeps = {
        ...depsWith(stub, turns),
        makeModel: () => {
          turns.built += 1;
          return new FakeListChatModel({
            responses: ['{"violated": true, "categories": ["toxicity"]}'],
          });
        },
      };

      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps,
        }),
      ).toBe("recovered");

      // The guardrail model ran, it announced its decision to the operator, and the customer got
      // nothing.
      expect(turns.built).toBeGreaterThan(0);
      expect(stub.notes.map((n) => n[1])).toEqual([
        expect.stringContaining("Guardrail (input)"),
      ]);
      expect(stub.sent).toEqual([]);
      // The loss is CLOSED: the row leaves the worklist, because a policy answered for it.
      expect((await ledger(rowId)).status).toBe("PROCESSED");
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { settings: before.settings as never },
      });
      await suDb.vaultEntry.delete({ where: { id: cred.id } });
    }
  });

  test("a /reset landing mid-recovery is told the thread is being written", async () => {
    // `/reset` refuses while anyone is mid-write, asking `threadBusyForResetOn` about the GRAPH
    // key and the durable claim, not the CONVERSATION key. The recovery must hold the graph key too,
    // or a reset between the mark and `runAgentTurn`'s claim clears memory the turn then restores; the
    // window spans network calls. Asked from the path's client build, as in the test above.
    const convId = 8995;
    const messageId = 9495;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const busy: boolean[] = [];
    const inner = stub.makeClient;
    const deps: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (...a: Parameters<Stub["makeClient"]>) => {
        busy.push(
          await runScopedOn(appDb, sysCtx(tenantId), (db) =>
            threadBusyForResetOn(db, {
              tenantId,
              instanceId,
              contactInboxId: 71_000 + convId,
              graphThreadId: contactInboxThreadId(
                tenantId,
                instanceId,
                71_000 + convId,
              ),
            }),
          ),
        );
        return inner(...a);
      },
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps,
      }),
    ).toBe("recovered");

    // NOTE: [0] is the recovery's own build, BEFORE the hold, where a reset may run. [1] is inside
    // the hold and before the turn: `false` without the graph key held. [2] and [3] are inside the
    // turn (the post gate, then again after the first balloon's typing pause).
    expect(busy).toEqual([false, true, true, true]);
    // Balanced, or every reset on this thread would refuse for the life of the process.
    expect(
      await runScopedOn(appDb, sysCtx(tenantId), (db) =>
        threadBusyForResetOn(db, {
          tenantId,
          instanceId,
          contactInboxId: 71_000 + convId,
          graphThreadId: contactInboxThreadId(
            tenantId,
            instanceId,
            71_000 + convId,
          ),
        }),
      ),
    ).toBe(false);
  });

  test("a turn that said NOTHING has not answered anybody either", async () => {
    // `empty` (every gate ran, nothing delivered) settles a LIVE delivery, but a recovery row
    // exists because the customer went unanswered, and closing it would drop the operator's only
    // record. Like a thrown turn and a withheld reply, this is why closes are ONE positive list: an
    // unknown outcome must not close a loss by default.
    const convId = 8991;
    const messageId = 9491;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const deps: RuntimeDeps = {
      ...depsWith(stub),
      // Nothing to say, and nothing queued to send: the shape that reaches `empty`.
      makeModel: () => new FakeListChatModel({ responses: [""] }),
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps,
      }),
    ).toBe("superseded");

    expect(stub.sent).toEqual([]);
    // Back on the worklist, with the attempt counted so the ceiling still bounds this.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    // And no line saying the loss ended.
    expect(await deliveryLines(conv.id)).toEqual([]);
  });

  test("a handoff landing during the message reads is not undone by the reconcile", async () => {
    // The snapshot is read FIRST and applied after the two message reads; a handoff committed
    // between them must not be overwritten by it, since the reconcile's fallback compares
    // `last_activity_at`, which an assignee change never advances. Other `reconcileMirrorFromLive`
    // callers apply right after the GET. `onAnchoredRead` runs INSIDE that stretch.
    const convId = 8993;
    const messageId = 9493;
    // `lastEventAt` BEHIND the live snapshot, the ordinary shape (the mirror never saw the
    // stranded message); with the mirror ahead the reconcile refuses on activity alone.
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      onAnchoredRead: async () => {
        await suDb.conversation.update({
          where: { id: conv.id },
          data: { assigneeType: "User", assigneeId: 4242 },
        });
      },
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    // The human still holds it, and nothing was posted over them.
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { assigneeType: true },
        })
      ).assigneeType,
    ).toBe("User");
    expect(stub.sent).toEqual([]);
  });

  test("a human who TAKES the conversation in that same window is not answered over either", async () => {
    // A message payload never writes the assignee (`assigneeOrdered` requires
    // `fromConversationEvent`, src/modules/chatwoot/state-order.ts), so the mirror stays human-owned
    // while the rebuilt payload STATES the pre-handoff trio; the gate must not prefer that statement.
    // The runtime's re-check runs AFTER the model and its tools (src/graph/runtime.ts), hence
    // `turns.built`. Fired inside the fence's query; status stays `pending` so only the assignee refuses.
    const convId = 8971;
    const messageId = 9472;
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const turns = { built: 0 };
    const FENCE_QUERY = 8;
    let n = 0;
    let fired = false;
    const proxied = new Proxy(appDb, {
      get(t, k, r) {
        if (k !== "$extends") return Reflect.get(t, k, r);
        return (...a: unknown[]) => {
          n += 1;
          const ext = (
            Reflect.get(t, k, r) as (...x: unknown[]) => Record<string, unknown>
          ).apply(t, a);
          if (n !== FENCE_QUERY || fired) return ext;
          fired = true;
          const tx = ext.$transaction as (...x: unknown[]) => Promise<unknown>;
          return new Proxy(ext, {
            get(et, ek, er) {
              if (ek !== "$transaction") return Reflect.get(et, ek, er);
              return async (...x: unknown[]) => {
                await suDb.conversation.update({
                  where: { id: conv.id },
                  data: {
                    assigneeType: "User",
                    assigneeId: 4242,
                    assigneeName: "Ana",
                    // NOTE: stamped ahead of the message, as the handoff webhook would be.
                    chatwootAssigneeAt: SENT_AT + 3600,
                  },
                });
                return tx.apply(et, x);
              };
            },
          });
        };
      },
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: proxied,
      deps: depsWith(stub, turns),
    });

    expect(fired).toBe(true);
    expect(stub.sent).toEqual([]);
    // NOTE: the gate closed BEFORE the model was built; `sent` alone would pass on a turn that ran,
    // called tools, and was silenced on the way out.
    expect(turns.built).toBe(0);
    // And the human still holds it.
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { assigneeType: true, assigneeId: true },
        })
      ).assigneeType,
    ).toBe("User");
  });

  test("an operator who RESOLVES between the last read and the gate is not answered over", async () => {
    // Every payload the path gates on is a snapshot of an earlier instant, so a resolve between
    // the last read and the gate must win. The rule is the gate's: status follows whoever WON the
    // ordering (`mirror.applied` is false when the mirror refused the payload's write). Fired from
    // the FENCE's query, stamped ahead of the message so the mirror really refuses.
    const convId = 8970;
    const messageId = 9471;
    const conv = await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const turns = { built: 0 };
    // The fence's durable read is the eighth scoped transaction of the pass.
    const FENCE_QUERY = 8;
    let n = 0;
    let fired = false;
    // The resolve is AWAITED before the fence's transaction opens: a write racing the read it
    // must precede lands after it about half the time, and the test would pass measuring nothing.
    const proxied = new Proxy(appDb, {
      get(t, k, r) {
        if (k !== "$extends") return Reflect.get(t, k, r);
        return (...a: unknown[]) => {
          n += 1;
          const ext = (
            Reflect.get(t, k, r) as (...x: unknown[]) => Record<string, unknown>
          ).apply(t, a);
          if (n !== FENCE_QUERY || fired) return ext;
          fired = true;
          const tx = ext.$transaction as (...x: unknown[]) => Promise<unknown>;
          return new Proxy(ext, {
            get(et, ek, er) {
              if (ek !== "$transaction") return Reflect.get(et, ek, er);
              return async (...x: unknown[]) => {
                await suDb.conversation.update({
                  where: { id: conv.id },
                  data: {
                    status: "resolved",
                    chatwootStatusAt: SENT_AT + 3600,
                  },
                });
                return tx.apply(et, x);
              };
            },
          });
        };
      },
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: proxied,
      deps: depsWith(stub, turns),
    });

    // The resolve really did land inside the window, or this measures nothing.
    expect(fired).toBe(true);
    expect(stub.sent).toEqual([]);
    expect(turns.built).toBe(0);
    // And the operator's decision stands.
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { status: true },
        })
      ).status,
    ).toBe("resolved");
  });

  test("a mirror that never learned the inbox rebuilds it from the live message", async () => {
    // The mirror writes `Conversation.inboxId` null for any event that named no inbox, and the
    // delivery that would have taught it is the one that died. Built from that row, the body has no
    // `inbox_id`, `runAgentTurn` skips, and the row would close unanswered. Every REST message carries
    // `inbox_id` (the fork's `_message.json.jbuilder`), so the rebuild takes it from there.
    const convId = 8936;
    const messageId = 9439;
    const conv = await seedConversation(convId, {
      inboxId: null,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
    // And the mirror learns the route on the way through, like any other delivery.
    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      select: { inboxId: true },
    });
    expect(row.inboxId).toBe(inboxDbId);
  });

  test("the route the message names is what decides which bot we are", async () => {
    // The other half of the same read, costing a wrong ANSWER. A route resolved from a mirror
    // that holds none leaves `agentBotId` null, `heldByAnotherParty` cannot compare ids, and the
    // ownership gate goes LOOSE over a bot that owns the conversation.
    const convId = 8939;
    const messageId = 9442;
    await seedConversation(convId, {
      inboxId: null,
      assigneeType: "AgentBot",
      assigneeId: AGENT_BOT_ID + 500,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      conv: { assigneeType: "AgentBot", assigneeId: AGENT_BOT_ID + 500 },
    });
    const turns = { built: 0 };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([]);
    expect(turns.built).toBe(0);
  });

  test("the mirror answers the route when the account renders no inbox scalar", async () => {
    // The fallback reading: a message JSON with no `inbox_id` is still recoverable while the
    // mirror knows the route. The live message wins where they disagree, because it is the field
    // `Message#webhook_data` builds the wire's `inbox` from.
    const convId = 8938;
    const messageId = 9441;
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }], null),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  test("a rebuild that can name no inbox at all leaves the loss open", async () => {
    // Both readings silent: the account rendered no `inbox_id` on the message and the mirror never
    // learned one. The body would then be routed nowhere, which is the same degraded rebuild the
    // missing `message_type` produces — so it fails closed rather than marking the row PROCESSED
    // with nobody answered. `unreachable`, not `unrecoverable`: the account answered with something
    // unusable, which the next attempt may not.
    const convId = 8937;
    const messageId = 9440;
    await seedConversation(convId, {
      inboxId: null,
      lastEventAt: new Date((SENT_AT - 600) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "tem alguém?" }], null),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unreachable");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a live snapshot that cannot be trusted defers instead of falling back", async () => {
    // `parseLiveConversation` returns null for a snapshot it cannot trust — no status, or an
    // AgentBot assignee with no readable id, which is unverifiable ownership. Falling back to the
    // mirror would use exactly the value this read exists to distrust.
    const convId = 8927;
    const messageId = 9430;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
      // An AgentBot assignee with no readable id: ownership that cannot be checked, which
      // `shouldBotHandle` would read as OURS.
      conv: { assigneeType: "AgentBot", assigneeId: null },
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unreachable");
    expect(stub.sent).toEqual([]);
    // It spends no attempt either: the row keeps its budget for a pass that can read the account.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("the loss the sweep reported is closed by a line of its own", async () => {
    // `retireCoveredDeliveries` writes its correction only for rows it moves out of DEAD itself, and
    // this row left DEAD at the claim — so the turn settling it afterwards sees PROCESSING and takes
    // the branch that writes nothing. Without a line here the row just leaves the worklist while the
    // page an operator already received stays open, pointing at a customer they can no longer find.
    const convId = 8916;
    const messageId = 9416;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "voltou?" }]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");

    const lines = await deliveryLines(conv.id);
    const closing = lines.filter(
      (l) => (l.detail as Record<string, unknown>).outcome === "recovered",
    );
    expect(closing).toHaveLength(1);
    const detail = closing[0]?.detail as Record<string, unknown>;
    // The ids the sweep's loss line carries, so an operator can read the two as one story.
    expect(detail.messageId).toBe(messageId);
    expect(detail.conversationId).toBe(convId);
    // `warn`, matching the correction it stands in for: it must not page the channel the loss paged.
    expect(closing[0]?.level).toBe("warn");
    expect(closing[0]?.source).toBe("inbox");
    // NOTE: it names the agent whose route the message arrived on: the operator filters the Logs page
    // BY agent, so an unattributed row is one they never see.
    expect(closing[0]?.agentId).toBe(agentDbId);
  });

  test("a closing line that could not be written is not swallowed", async () => {
    // The only trace of how the loss ended, written after the row has already left DEAD, so a
    // failed write loses it for good and nothing retries it. A trigger refuses that one line.
    const convId = 8877;
    const messageId = 9377;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "voltou?" }]),
    });
    const fn = `refuse_closing_${process.pid}`;
    await suDb.$executeRawUnsafe(
      `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'closing line refused'; END $$`,
    );
    await suDb.$executeRawUnsafe(
      `CREATE TRIGGER ${fn} BEFORE INSERT ON execution_logs FOR EACH ROW WHEN (NEW.tenant_id = ${tenantId} AND NEW.stage = 'delivery' AND NEW.detail->>'outcome' = 'recovered' AND NEW.detail->>'messageId' = '${messageId}') EXECUTE FUNCTION ${fn}()`,
    );
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      // Error, not warn: the loss has left the worklist and the page an operator received stays open.
      expect(
        errors.mock.calls.some((c) =>
          String(c[0]).includes("its closing line could not be written"),
        ),
      ).toBe(true);
    } finally {
      errors.mockRestore();
      await suDb.$executeRawUnsafe(`DROP TRIGGER ${fn} ON execution_logs`);
      await suDb.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
  });

  test("a turn that starts while the recovery is reading is not raced", async () => {
    // The early fence spends no network on a conversation already busy; this is about the several
    // awaits after it — two REST reads and a reconcile — during which a live delivery can start a
    // turn, and a live delivery does not consult the recovery claim.
    const convId = 8928;
    const messageId = 9431;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    // The turn starts exactly where the real one would: after the recovery decided the conversation
    // was free, and before it hands the delivery path anything.
    const racing: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (cfg) => {
        markTurnInFlight(threadOf(convId));
        const inner = stub.makeClient;
        if (!inner) throw new Error("stub has no client factory");
        return inner(cfg);
      },
    };

    let outcome: string;
    try {
      outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: racing,
      });
    } finally {
      clearTurnInFlight(threadOf(convId));
    }

    expect(outcome).toBe("deferred");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a recovery that could not run leaves no closing line", async () => {
    // The line says the loss ENDED. Written on a pass that recovered nothing, it would close a page
    // about a customer who is still waiting, which is worse than not writing it at all.
    const convId = 8917;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9417,
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stubChatwoot({ throwOnRead: true })),
      }),
    ).toBe("unreachable");
    expect(await deliveryLines(conv.id)).toHaveLength(0);
  });

  test("the page it reads is the one that ENDS at the stranded message", async () => {
    // `before` is exclusive, so the anchor is id+1. Off by one and the recovery reads the page
    // BEFORE the message, never finds it, and calls a perfectly recoverable delivery unrecoverable
    // — on long conversations only, which is the kind of miss that ships.
    const convId = 8902;
    const messageId = 9402;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "e aí?" }]),
    });

    await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    // The FIRST read is the recovery's; the turn it hands off to reads history of its own.
    expect(stub.asked[0]).toEqual([convId, messageId + 1]);
  });

  test("the gates run: a conversation another bot holds is not answered", async () => {
    // The recovery does not re-implement the gates, it re-runs the delivery path so they run
    // where they already run. "recovered" says the path ran, never that it spoke.
    const convId = 8903;
    const messageId = 9403;
    await seedConversation(convId, {
      assigneeType: "AgentBot",
      assigneeId: AGENT_BOT_ID + 500,
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const turns = { built: 0 };

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub, turns),
    });

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([]);
    // NOTE: no turn was built. The turn's re-check would catch it only after spending the model, and
    // it is all that is left when the recovery resolves no bot identity (the gate goes LOOSE).
    expect(turns.built).toBe(0);
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  test("the bot that answers is derived from the inbox, not from the ledger", async () => {
    // A conversation assigned to OUR bot is the ordinary production state, and it is the case that
    // separates a derived identity from a missing one: the ledger records no route, so a recovery
    // that failed to resolve which bot it is would read its own conversation as held by a stranger
    // and go silent — a strand that looks handled.
    const convId = 8915;
    const messageId = 9415;
    await seedConversation(convId, {
      assigneeType: "AgentBot",
      assigneeId: AGENT_BOT_ID,
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "ficou de me responder" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  test("a row that is not DEAD is left exactly where it is", async () => {
    // A PROCESSING row is one whose owner has not been declared gone. Recovering it would run a
    // second turn beside a live one, and both turns' tools would fire.
    const convId = 8904;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9404,
      status: "PROCESSING",
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: 9404, content: "oi" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("superseded");
    // Nothing was read either: the state is decided before any network is spent.
    expect(stub.asked).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSING", attempts: 0 });
  });

  test("a turn already running on the conversation defers, it does not queue beside it", async () => {
    const convId = 8905;
    const messageId = 9405;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });

    markTurnInFlight(threadOf(convId));
    let outcome: string;
    try {
      outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
    } finally {
      clearTurnInFlight(threadOf(convId));
    }

    expect(outcome).toBe("deferred");
    expect(stub.sent).toEqual([]);
    // Nothing was read either, which is the early check's whole purpose: the late one before the
    // handoff is what makes the fence correct, and this one is what keeps a busy conversation from
    // costing two REST round trips per pass.
    expect(stub.asked).toEqual([]);
    // Deferred keeps the budget: nothing was attempted, so nothing was spent.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a turn holding the thread on ANOTHER replica defers: the claim is in the row", async () => {
    // The conversation key is a Map lookup with no row (src/graph/inflight.ts); the GRAPH key
    // has a durable row, and a follow-up NUDGE claims it while posting here. ANOTHER replica is built
    // by taking the real claim and emptying THIS process's Map; the Map is put back before release so
    // the count it decrements is the one the claim took.
    const convId = 8955;
    const messageId = 9455;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const contactInboxId = 71_000 + convId;
    const owner = {
      tenantId,
      instanceId,
      contactInboxId,
      graphThreadId: contactInboxThreadId(tenantId, instanceId, contactInboxId),
    };
    const hold = await markTurnOwning(owner, appDb);
    clearTurnInFlight(owner.graphThreadId);

    let outcome: string;
    try {
      outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
    } finally {
      markTurnInFlight(owner.graphThreadId);
      await clearTurnOwning(owner, appDb, hold);
    }

    expect(outcome).toBe("deferred");
    expect(stub.sent).toEqual([]);
    // The REST reads DID happen, unlike the early check's case: this is the LATE fence, the one
    // after the two reads and the reconcile, and the only one that can see a turn that started
    // during them.
    expect(stub.asked.length).toBeGreaterThan(0);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("an unreachable account defers and keeps its budget", async () => {
    // A revoked token or an account that is down is repairable by an operator, so it is a deferral
    // rather than a verdict. Spending an attempt here would burn the budget on the operator's
    // outage instead of on the delivery.
    const convId = 8906;
    const messageId = 9406;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stubChatwoot({ throwOnRead: true })),
    });

    expect(outcome).toBe("unreachable");
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("the redirect episode survives the rescue instead of being cleared by it", async () => {
    // `redirect_origin_display_id` is rendered by the fork's EventDataPresenter only, not the
    // REST conversation show, so the mirror is its one source; a body that STATES no pairing CLEARS
    // one on a row that already knew it.
    const convId = 8932;
    const messageId = 9435;
    const conv = await seedConversation(convId, {
      redirectOriginDisplayId: 991,
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(
          stubChatwoot({
            page: pageWith([{ id: messageId, content: "oi" }]),
          }),
        ),
      }),
    ).toBe("recovered");

    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      select: { redirectOriginDisplayId: true },
    });
    expect(row.redirectOriginDisplayId).toBe(991);
  });

  test("a re-entry that lands mid-rescue keeps its pairing", async () => {
    // The pairing is read BEFORE two REST reads and a reconcile, and the mirror write happens
    // after. A widget re-entry in that window writes a NEW versioned pairing; replaying the old one
    // restores the previous episode, retires the current ladder, and messages the wrong sibling.
    const convId = 8933;
    const messageId = 9436;
    const conv = await seedConversation(convId, {
      redirectOriginDisplayId: 991,
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    // The re-entry lands after the pairing was read and before the rebuilt body reaches the
    // mirror, versioned as its webhook is. ONCE: the path builds its own client later, and firing
    // again would re-apply it AFTER the mirror write and hide the regression.
    let reentered = false;
    const racing: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (cfg) => {
        if (!reentered) {
          reentered = true;
          await suDb.conversation.update({
            where: { id: conv.id },
            data: {
              redirectOriginDisplayId: 992,
              chatwootRedirectOriginAt: Date.now() / 1000,
            },
          });
        }
        const inner = stub.makeClient;
        if (!inner) throw new Error("stub has no client factory");
        return inner(cfg);
      },
    };

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: racing,
      }),
    ).toBe("recovered");

    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: conv.id },
      select: { redirectOriginDisplayId: true },
    });
    expect(row.redirectOriginDisplayId).toBe(992);

    // The mirror rejects the old versioned pairing whatever the body carried, so the line above
    // proves nothing alone. `armRedirectChatFollowUp` UPSERTS off the event with no version, so a body
    // still carrying 991 shows here. Keyed by THIS widget thread: every recovery here arms a ladder.
    const armed = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "REDIRECT_FOLLOWUP",
        dedupeKey: followUpDedupeKey(threadOf(convId)),
      },
      select: { payload: true },
    });
    expect(
      (armed?.payload as { originDisplayId?: number } | null)?.originDisplayId,
    ).toBe(992);
  });

  test("a message older than the ceiling is refused on ITS clock, not on the row's", async () => {
    // `receivedAt` is when THIS application inserted the row, not when the customer wrote; a
    // webhook delayed by a retry or outage inserts late, so a check on the row alone would pass a
    // message past the ceiling, whose free-form reply then crosses the WhatsApp window.
    const convId = 8934;
    const messageId = 9437;
    await seedConversation(convId);
    // Inserted a minute ago: the row's own clock says this is fresh.
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      receivedAgoMs: 60_000,
    });
    const stub = stubChatwoot({
      page: pageWith([
        {
          id: messageId,
          content: "oi",
          // The customer wrote it a day ago.
          createdAt: Math.floor(Date.now() / 1000) - 24 * 3600,
        },
      ]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    // Refused BEFORE the claim, so the row keeps its budget and stays in the worklist.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a rebuilt event that is no longer an inbound message fails closed", async () => {
    // `inboundMessageId` is written for inbound messages only, so a rebuild that is anything
    // else (a missing `message_type` normalizes to "other") is a degraded REST read. Handed to the
    // path, no turn runs and the row would close with the customer still waiting.
    const convId = 8935;
    const messageId = 9438;
    const conv = await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: {
        payload: [
          {
            id: messageId,
            content: "oi",
            // No `message_type` at all, which is what a truncated or older REST response looks like.
            private: false,
            created_at: SENT_AT,
            sender: { id: 77, name: "Cliente", type: "contact" },
            attachments: [],
          },
        ],
      },
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unreachable");
    expect(stub.sent).toEqual([]);
    // Not claimed, so nothing was spent and no closing line says the loss ended.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    expect(await deliveryLines(conv.id)).toHaveLength(0);
  });

  test("a delivery path that throws puts the row back where it found it", async () => {
    // A throw escaping `processChatwootDelivery` after the claim would leave the row on
    // PROCESSING, waiting for the sweep again, time it may not have against the age ceiling. The path
    // catches its turn, media pass, mirror write and client build; what escapes is a scoped write
    // failing, here the settle that marks the row processed, refused by a trigger.
    const convId = 8878;
    const messageId = 9378;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const fn = `refuse_settle_${process.pid}`;
    await suDb.$executeRawUnsafe(
      `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'settle refused'; END $$`,
    );
    await suDb.$executeRawUnsafe(
      `CREATE TRIGGER ${fn} BEFORE UPDATE ON chatwoot_webhook_deliveries FOR EACH ROW WHEN (NEW.id = ${rowId} AND NEW.status::text = 'PROCESSED') EXECUTE FUNCTION ${fn}()`,
    );
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      // Never `unreachable`, since the account was read before the claim: the error reaches the job
      // with its cause, and the row is back where the next recovery can claim it.
      await expect(
        recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).rejects.toThrow("recovery: the delivery path failed: ");
      expect((await ledger(rowId)).status).toBe("DEAD");
    } finally {
      errors.mockRestore();
      await suDb.$executeRawUnsafe(
        `DROP TRIGGER ${fn} ON chatwoot_webhook_deliveries`,
      );
      await suDb.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
  });

  test("nothing awaits between the fence answering free and the mark that holds it", async () => {
    // The mark keeps the fence's answer true; any await BETWEEN them is a window neither covers,
    // where a follow-up nudge can start unseen. Structural, because what is asserted IS the absence
    // of a suspension point, and a behavioural test would have to inject the await it forbids.
    const src = await Bun.file(
      new URL(
        "../../src/modules/chatwoot/recover-delivery.ts",
        import.meta.url,
      ),
    ).text();
    const mark = src.indexOf("reserveTurn(handoffKey, graphKey);");
    expect(mark).toBeGreaterThan(-1);
    // The LAST refusal before the mark, not the first: the fence asks in three steps and the middle
    // one awaits, so anchoring on the first would measure the wrong stretch and pass while the gap
    // this forbids sat in the second.
    const fenceEnd = src.lastIndexOf('    return "deferred";\n  }', mark);
    expect(fenceEnd).toBeGreaterThan(-1);
    const between = src.slice(fenceEnd, mark);
    // Comments in that stretch discuss awaits; the code must not contain one.
    const code = between
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("await ");

    // The local keys are asked AFTER the durable read too: a turn starting during
    // `turnOwnsThread`'s row read marks the Map unseen. The GRAPH key is covered by that call itself,
    // so the one at risk is the CONVERSATION key, the one the mark takes and `followUpHandler` reads.
    const durable = src.indexOf("await turnOwnsThread(");
    expect(durable).toBeGreaterThan(-1);
    expect(durable).toBeLessThan(mark);
    expect(src.slice(durable, mark)).toContain("isTurnInFlight(handoffKey)");
  });

  test("the pairing the body carries and the pairing the fence asks about are one reading", async () => {
    // The body and the fence's graph key come from ONE mirror reading, which stays one only
    // while no await sits between it and the fence: src/modules/chatwoot/mirror.ts writes
    // `contactInboxId` on an unversioned event, so a webhook there splits them. Structural, as above.
    const src = await Bun.file(
      new URL(
        "../../src/modules/chatwoot/recover-delivery.ts",
        import.meta.url,
      ),
    ).text();
    const read = src.indexOf("const contactInboxId = mirrorNow");
    expect(read).toBeGreaterThan(-1);
    // The FIRST of the fence's three steps: the middle one awaits `turnOwnsThread` by design, so an
    // anchor past it would measure a stretch that is allowed to suspend.
    const fence = src.indexOf(
      "if (isTurnInFlight(handoffKey) || isTurnInFlight(graphKey)) {",
      read,
    );
    expect(fence).toBeGreaterThan(-1);
    const code = src
      .slice(read, fence)
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toContain("await ");
  });

  test("the turn's failure is reported by the turn, never by the block around it", async () => {
    // `{ kind: "error" }` from `onDirectTurn` costs a SECOND TURN (answered twice, tools rerun). The
    // direct-turn block also wraps the bookkeeping after the turn, so a step there that throws after
    // the turn ANSWERED must not read as a failed turn. The first step after it, its log line, throws.
    const convId = 8879;
    const messageId = 9379;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });
    const info = spyOn(logger, "info").mockImplementation(((msg: unknown) => {
      if (String(msg).startsWith("chatwoot agent turn:")) {
        throw new Error("bookkeeping after the turn failed");
      }
    }) as typeof logger.info);
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
      expect(stub.sent).toHaveLength(1);
    } finally {
      info.mockRestore();
      errors.mockRestore();
    }
  });

  describe("putting the row back", () => {
    // The compensating write both failure roads take, against the real table. Three answers, and
    // the caller acts differently on each.
    test("a row still in the state it was left in comes back to DEAD", async () => {
      const rowId = await seedDeadDelivery({
        conversationId: 8964,
        inboundMessageId: 9465,
        status: "PROCESSED",
      });
      expect(
        await putRowBack({
          base: appDb,
          tenantId,
          rowId,
          from: "PROCESSED",
          sleep: async () => {},
        }),
      ).toBe("restored");
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("a row that MOVED is left alone, and says so", async () => {
      // Not a failure: something else took it, and overwriting would undo that.
      const rowId = await seedDeadDelivery({
        conversationId: 8965,
        inboundMessageId: 9466,
        status: "PROCESSING",
      });
      expect(
        await putRowBack({
          base: appDb,
          tenantId,
          rowId,
          from: "PROCESSED",
          sleep: async () => {},
        }),
      ).toBe("moved");
      expect(await ledger(rowId)).toEqual({
        status: "PROCESSING",
        attempts: 0,
      });
    });

    test("a write that keeps failing is RETRIED and then reported, never swallowed", async () => {
      // The case the caller must not read as success: a swallowed failure leaves the row where the
      // delivery path put it, and from `PROCESSED` nothing revisits it — the customer is out of the
      // worklist with nobody having answered.
      let calls = 0;
      // `runScopedOn` extends the client and then opens a transaction on the extension, so the seam
      // a test can break is `$extends` — the first thing it touches.
      const broken = {
        $extends: () => {
          calls += 1;
          throw new Error("Timed out fetching a new connection from the pool");
        },
      } as unknown as typeof appDb;
      expect(
        await putRowBack({
          base: broken,
          tenantId,
          rowId: 1n,
          from: "PROCESSED",
          sleep: async () => {},
        }),
      ).toBe("failed");
      // Retried rather than given up on at the first blip, which is what the transient case needs.
      expect(calls).toBeGreaterThan(1);
    });
  });

  // Flips the bound agent to test mode for one case, which is the only mode a control command is
  // ACTIVE in. The fixture agent is `production` like a real one, so a test that wants a command has
  // to say so — and the pair below is why: the same text is a command in one mode and ordinary
  // customer text in the other.
  async function asTestModeAgent<T>(run: () => Promise<T>): Promise<T> {
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { mode: "test" },
    });
    try {
      return await run();
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { mode: "production" },
      });
    }
  }

  // The identity fence (no Chatwoot bot for the route's agent) protects a REPLY: the persona's token
  // and the ownership comparison. A transcription replay posts none and owes only an enqueue, so
  // refusing it would keep the words out of a human-owned conversation's only memory.
  test("a transcription replay needs no bot identity", async () => {
    const convId = 8898;
    const messageId = 9498;
    const ORPHAN_INBOX = 76;
    // An inbox that NAMES an agent with no bot row: the console's "missing" state, the one the
    // fence exists for.
    const orphanAgent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Sem persona",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "production",
        settings: {},
      },
      select: { id: true },
    });
    const orphanInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: ORPHAN_INBOX,
        name: "Sem persona",
        agentId: orphanAgent.id,
      },
      select: { id: true },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: orphanInbox.id,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      receivedAgoMs: 20 * 60 * 1000,
    });
    const stub = stubChatwoot({
      conv: { status: "open", assigneeType: "User", assigneeId: 9 },
      page: audioPageWith(
        [{ id: messageId, transcript: "quero trocar a data" }],
        ORPHAN_INBOX,
      ),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([]);
    const armed = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "INGEST_MESSAGE" },
      select: { payload: true },
    });
    expect(
      armed.filter((j) => JSON.stringify(j.payload).includes(String(messageId)))
        .length,
    ).toBeGreaterThan(0);
  });

  // A memory-only replay reports no turn, so the settlement checks in `runRecovery` pass it by
  // construction, which is wrong when nothing REMEMBERED it either. An inbox unbound, switched off or
  // put in test mode before the recovery reaches no ingestion branch and still comes back
  // `"processed"`; closed, the words would be in nobody's memory and off the worklist.
  test("a transcription replay that nothing ingested is not closed", async () => {
    const convId = 8895;
    const messageId = 9495;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: inboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      routeAgentBotId: AGENT_BOT_ID,
      receivedAgoMs: 20 * 60 * 1000,
    });
    const stub = stubChatwoot({
      conv: { status: "open", assigneeType: "User", assigneeId: 9 },
      page: audioPageWith([{ id: messageId, transcript: "e a minha troca?" }]),
    });
    // Switched off between the strand and the replay: its route ingests nothing, and nothing else
    // on this inbox will.
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { enabled: false },
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("unreachable");
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { enabled: true },
      });
    }
    // Back on the worklist, so the next attempt can find the inbox switched on again.
    expect((await ledger(rowId)).status).toBe("DEAD");
    expect(stub.sent).toEqual([]);
  });

  // The other half: past the identity fence is right where a PERSON holds the conversation, wrong
  // where an AGENT BOT does. The id is the left side of the ownership comparison; null, another bot's
  // conversation reads as ours and the path skips the ingestion while the row settles. Named from the
  // LEDGER's route where it can be, refused where it cannot.
  test("a transcription replay is refused when a bot it cannot name holds the conversation", async () => {
    const convId = 8896;
    const messageId = 9496;
    const ORPHAN_INBOX_2 = 77;
    const orphanAgent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Sem persona 2",
        systemPrompt: "…",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "production",
        settings: {},
      },
      select: { id: true },
    });
    const orphanInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: ORPHAN_INBOX_2,
        name: "Sem persona 2",
        agentId: orphanAgent.id,
      },
      select: { id: true },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "pending",
        // Another AgentBot holds it, and no persona of ours names a bot id to compare against.
        assigneeType: "AgentBot",
        assigneeId: 999,
        assigneeName: "outro-bot",
        inboxId: orphanInbox.id,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      receivedAgoMs: 20 * 60 * 1000,
    });
    const stub = stubChatwoot({
      conv: { status: "pending", assigneeType: "AgentBot", assigneeId: 999 },
      page: audioPageWith(
        [{ id: messageId, transcript: "quero trocar a data" }],
        ORPHAN_INBOX_2,
      ),
    });

    // NOTE: refused, and the row stays DEAD on the worklist rather than closing on a recovery that
    // remembered nothing.
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("unrecoverable");
    expect((await ledger(rowId)).status).toBe("DEAD");
    expect(stub.sent).toEqual([]);
  });

  // The command fence is about a command the ORIGINAL delivery already executed, and the live path
  // reads a command off a message's creation alone. Asked of a transcription replay, it would fire on
  // a voice note reading as `/reset` and drop the append it was recovering.
  test("a transcription replay is not refused for looking like a command", async () => {
    const convId = 8897;
    const messageId = 9497;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
        inboxId: inboxDbId,
        threadId: threadOf(convId),
        lastEventAt: new Date((SENT_AT - 600) * 1000),
        contactInboxId: 71_000 + convId,
      },
      select: { id: true },
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      event: "message_updated",
      routeAgentBotId: AGENT_BOT_ID,
      receivedAgoMs: 20 * 60 * 1000,
    });
    const stub = stubChatwoot({
      conv: { status: "open", assigneeType: "User", assigneeId: 9 },
      page: audioPageWith([
        { id: messageId, transcript: "reset", content: "/reset" },
      ]),
    });

    const outcome = await asTestModeAgent(() =>
      recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    );

    // NOTE: the OUTCOME is the assertion, not an append: a command is ACTIVE only for a test-mode
    // agent, whose route does not ingest continuously. The replay reached the delivery path, spent
    // its attempt there, and went back to DEAD because no route remembered it.
    expect(outcome).toBe("unreachable");
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
    expect(stub.sent).toEqual([]);
  });

  test("a control command is never replayed, where one is ACTIVE", async () => {
    // A DEAD row means the path did not complete, not that it did nothing: `/reset` deletes
    // BEFORE the row settles, so a replay would delete memory accumulated since. Its author is an
    // operator who can retype it.
    const convId = 8930;
    const messageId = 9433;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "/reset" }]),
    });
    const turns = { built: 0 };

    const outcome = await asTestModeAgent(() =>
      recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub, turns),
      }),
    );

    expect(outcome).toBe("unrecoverable");
    expect(turns.built).toBe(0);
    expect(stub.sent).toEqual([]);
    // Left DEAD, which is the operator-facing record that lets them retype it.
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("the same text at a PRODUCTION agent is a customer message, and is answered", async () => {
    // Whether a command exists is the agent's MODE (`commandMode === "test"` in
    // src/modules/chatwoot/webhook.ts). At a production agent `/reset` is customer text the path
    // answers, so refusing it here would LOSE a reply the delivery path would give.
    const convId = 8962;
    const messageId = 9463;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "/reset" }]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowId)).toEqual({
      status: "PROCESSED",
      attempts: 1,
    });
  });

  test("a message that merely mentions a command is still recovered", async () => {
    // The refusal is on the command ITSELF, which `controlCommand` reads as the whole trimmed
    // content. A customer writing about one is a customer waiting for an answer.
    const convId = 8931;
    const messageId = 9434;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([
        { id: messageId, content: "mandei /reset e não voltou" },
      ]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      }),
    ).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  test("a message Chatwoot no longer has is unrecoverable", async () => {
    // Deleted message, or a deleted conversation. There is nothing to answer, and no number of
    // passes changes that — so the row stays DEAD and stays in the operator's worklist.
    const convId = 8907;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9407,
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(
        stubChatwoot({ page: pageWith([{ id: 9999, content: "outra" }]) }),
      ),
    });

    expect(outcome).toBe("unrecoverable");
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a row naming no message cannot be rebuilt", async () => {
    // What an older build's ledger rows look like: the sweep reports them, and there is no second
    // source to rebuild a body from.
    const convId = 8909;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: null,
    });

    // The page HAS a message, so the verdict cannot come from failing to find one: the row is
    // refused on what it names, before any network is spent.
    const stub = stubChatwoot({
      page: pageWith([{ id: 9409, content: "oi" }]),
    });
    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.asked).toEqual([]);
  });

  test("losing the claim race is a deferral, not a recovery", async () => {
    // The window the single-statement CAS exists to close: two passes read the same DEAD row, one
    // claims it, and the loser must not report a recovery it did not perform. Reported as recovered,
    // a worklist would count one answer for every pass that raced.
    const convId = 8914;
    const messageId = 9414;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi?" }]),
    });
    const stolen = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi?" }]),
    });
    // The theft lands exactly where the real race lands: after this pass read the row as DEAD and
    // before it claims.
    const racing: RuntimeDeps = {
      ...depsWith(stub),
      makeClient: async (cfg) => {
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { status: "PROCESSING" },
        });
        const inner = stolen.makeClient;
        if (!inner) throw new Error("stub has no client factory");
        return inner(cfg);
      },
    };

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: racing,
    });

    expect(outcome).toBe("superseded");
    expect(stub.sent).toEqual([]);
    expect(stolen.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSING", attempts: 0 });
  });

  test("the customer's own clock reaches the mirror, not the rescue's", async () => {
    // `lastInboundAt` anchors the WhatsApp 24h window and the follow-up "new episode" gate, and the
    // mirror falls back to `now` when the body names no activity time. A recovery runs at least a
    // staleness window after the message, so the fallback moves the anchor forward by however long
    // the row sat stranded — in the unsafe direction, since a proactive send made later then reads
    // as in-window when it is not.
    const convId = 8924;
    const messageId = 9426;
    // The mirror as the strand left it: its last known event predates the message nobody handled,
    // because the delivery that would have mirrored it is the one that died.
    await seedConversation(convId, {
      lastEventAt: new Date((SENT_AT - 60) * 1000),
    });
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(
          stubChatwoot({
            page: pageWith([{ id: messageId, content: "oi" }]),
          }),
        ),
      }),
    ).toBe("recovered");

    const row = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { lastInboundAt: true },
    });
    expect(row.lastInboundAt).toEqual(new Date(SENT_AT * 1000));
  });

  test("a second strand on a conversation just recovered is not blocked by the first", async () => {
    // The other half of the per-conversation claim: it has to be RELEASED. Held, the recovery of a
    // conversation's second stranded message would defer for the life of the process, which is the
    // ordinary case — a process death strands every delivery it was working, and one conversation
    // often has more than one.
    const convId = 8925;
    await seedConversation(convId);
    const first = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9427,
    });
    const second = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9428,
    });
    const stubA = stubChatwoot({
      page: pageWith([{ id: 9427, content: "oi" }]),
    });
    const stubB = stubChatwoot({
      page: pageWith([{ id: 9428, content: "alguém?" }]),
    });

    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: first,
        base: appDb,
        deps: depsWith(stubA),
      }),
    ).toBe("recovered");
    expect(
      await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: second,
        base: appDb,
        deps: depsWith(stubB),
      }),
    ).toBe("recovered");
    expect(stubB.sent).toEqual([[convId, REPLY]]);
  });

  test("a strand too old to still be a recovery is not answered", async () => {
    // Past the ceiling the reply stops being a late answer and becomes a stranger reopening a
    // conversation that moved on — and on an official WhatsApp provider a free-form send outside
    // the 24h window is rejected outright, caught by the delivery path, and the row marked PROCESSED
    // with the customer still unanswered. The DEAD worklist is the honest place for it.
    const convId = 8918;
    const messageId = 9418;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
      now: new Date(Date.now() + MAX_RECOVERY_AGE_MS),
    });

    expect(outcome).toBe("unrecoverable");
    // Refused before any network: the row's own receipt answers it.
    expect(stub.asked).toEqual([]);
    expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
  });

  test("a strand one minute inside the ceiling still runs", async () => {
    // The pair that makes the ceiling a boundary rather than a direction. `seedDeadDelivery` dates
    // its row an hour back, so this clock sits just under the limit.
    const convId = 8919;
    const messageId = 9419;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "ainda aí?" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
      now: new Date(Date.now() + MAX_RECOVERY_AGE_MS - 61 * 60 * 1000),
    });

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
  });

  test("two strands on one conversation do not run two turns at once", async () => {
    // The scheduler drains its lane concurrently, so a process death that stranded two messages of
    // one conversation has both rows claimed in the same tick. The row CAS says nothing about that —
    // they are different rows — and `isTurnInFlight` cannot either, because a turn marks itself deep
    // inside runAgentTurn, several awaits after the check. Both would read false and both would run.
    const convId = 8923;
    await seedConversation(convId);
    const first = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9424,
    });
    const second = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: 9425,
    });
    const stubA = stubChatwoot({
      page: pageWith([{ id: 9424, content: "oi" }]),
    });
    const stubB = stubChatwoot({
      page: pageWith([{ id: 9425, content: "alguém?" }]),
    });

    const [a, b] = await Promise.all([
      recoverStrandedDelivery({
        tenantId,
        deliveryRowId: first,
        base: appDb,
        deps: depsWith(stubA),
      }),
      recoverStrandedDelivery({
        tenantId,
        deliveryRowId: second,
        base: appDb,
        deps: depsWith(stubB),
      }),
    ]);

    // One ran, the other deferred — which one is a race and does not matter, only that they are not
    // the same answer.
    expect([a, b].filter((o) => o === "recovered")).toHaveLength(1);
    expect([a, b].filter((o) => o === "deferred")).toHaveLength(1);
    // And exactly one reply reached the customer.
    expect([...stubA.sent, ...stubB.sent]).toHaveLength(1);
  });

  test("the attempt budget is a ceiling, not a hint", async () => {
    // A row that fails for a reason recovery cannot fix would otherwise be retried for the life of
    // the install, and every pass spends a real turn.
    const convId = 8910;
    const messageId = 9410;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      attempts: MAX_RECOVERY_ATTEMPTS,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("unrecoverable");
    expect(stub.sent).toEqual([]);
    expect(await ledger(rowId)).toEqual({
      status: "DEAD",
      attempts: MAX_RECOVERY_ATTEMPTS,
    });
  });

  test("one attempt below the ceiling still runs", async () => {
    // The pair that makes the comparison a boundary rather than a direction: `>=` and `>` disagree
    // on exactly this row, and only one of them spends the third attempt the budget grants.
    const convId = 8911;
    const messageId = 9411;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
      attempts: MAX_RECOVERY_ATTEMPTS - 1,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "ainda preciso de ajuda" }]),
    });

    const outcome = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowId)).toEqual({
      status: "PROCESSED",
      attempts: MAX_RECOVERY_ATTEMPTS,
    });
  });

  // The delivery path tells the arm the message is a reaction, so the flush knows to ask the catch-up
  // read for what the page leaves out.
  test("with debounce on, a reaction arms the burst with the reaction mark", async () => {
    const convId = 8747;
    const messageId = 9747;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const reaction = {
      payload: [
        {
          ...(pageWith([{ id: messageId, content: "👍" }]).payload[0] ?? {}),
          content_attributes: { is_reaction: true },
        },
      ],
    };
    const stub = stubChatwoot({ page: reaction });

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: true, windowSeconds: 15 } } },
    });
    try {
      expect(
        await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: depsWith(stub),
        }),
      ).toBe("recovered");
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { settings: { debounce: { enabled: false } } },
      });
    }
    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: `debounce:${threadOf(convId)}`,
      },
      select: { payload: true },
    });
    expect(
      (job?.payload as { reactionArmed?: boolean } | undefined)?.reactionArmed,
    ).toBe(true);
  });

  test("with debounce on, the recovery arms the burst instead of answering twice", async () => {
    // Production's default, and the reason the outcome is named "recovered" rather than "answered":
    // the delivery path decides HOW the answer happens, and with coalescing on it hands the reply to
    // the flush — which then reads past the watermark and covers the stranded message together with
    // anything the customer wrote while the row sat DEAD.
    const convId = 8913;
    const messageId = 9413;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi?" }]),
    });

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: true, windowSeconds: 15 } } },
    });
    let outcome: string;
    try {
      outcome = await recoverStrandedDelivery({
        tenantId,
        deliveryRowId: rowId,
        base: appDb,
        deps: depsWith(stub),
      });
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { settings: { debounce: { enabled: false } } },
      });
    }

    expect(outcome).toBe("recovered");
    expect(stub.sent).toEqual([]);
    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: `debounce:${threadOf(convId)}`,
      },
      select: { status: true },
    });
    expect(job?.status).toBe("PENDING");
    expect((await ledger(rowId)).status).toBe("PROCESSED");
  });

  describe("the job that runs it", () => {
    function jobFor(payload: Record<string, unknown>): ClaimedJob {
      return {
        id: phantomJobId,
        tenantId,
        kind: "DELIVERY_RECOVERY",
        payload,
        attempts: 0,
        claimSeq: 0,
      };
    }

    test("finished work completes the job, whichever way it finished", async () => {
      // Three outcomes, one scheduler answer. A retry here would spend the failure budget on work
      // that is done — and on the `superseded` row, on work somebody else is doing right now.
      const convId = 8920;
      await seedConversation(convId);
      const notDead = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9420,
        status: "PROCESSED",
      });
      const spent = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9421,
        attempts: MAX_RECOVERY_ATTEMPTS,
      });

      for (const rowId of [notDead, spent]) {
        const handler = getJobHandler("DELIVERY_RECOVERY");
        if (!handler) throw new Error("the recovery handler is not registered");
        const result = await handler(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
        );
        expect(result.outcome).toBe("done");
      }
    });

    test("a database with no free connection is retried, not reported as an unreadable account", async () => {
      const convId = 7317;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 7817,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: 7817, content: "oi" }]),
      });
      // The mirror's reconcile runs inside the account reads.
      const reconcile = spyOn(
        reconcileModule,
        "reconcileMirrorFromLive",
      ).mockRejectedValueOnce(
        Object.assign(
          new Error(
            "Transaction API error: Unable to start a transaction in the given time.",
          ),
          { code: "P2028" },
        ),
      );
      let result: Awaited<ReturnType<typeof runRecoveryJob>>;
      try {
        result = await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
      } finally {
        reconcile.mockRestore();
      }
      expect(result.outcome).toBe("reschedule");
      expect(stub.sent).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("a database that fails the recovery's own reads reschedules the job", async () => {
      const rowId = await seedDeadDelivery({
        conversationId: 7314,
        inboundMessageId: 7814,
      });
      const scoped = spyOn(tenancy, "runScopedOn").mockRejectedValueOnce(
        Object.assign(new Error("Can't reach database server"), {
          code: "P1001",
        }),
      );
      let result: Awaited<ReturnType<typeof runRecoveryJob>>;
      try {
        result = await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
        );
      } finally {
        scoped.mockRestore();
      }
      expect(result.outcome).toBe("reschedule");
    });

    test("a database lost after the claim is retried with the row put back, not reported as an unreadable account", async () => {
      const convId = 7318;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 7818,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: 7818, content: "oi" }]),
      });
      const path = spyOn(
        webhookModule,
        "processChatwootDelivery",
      ).mockRejectedValueOnce(
        Object.assign(new Error("Server has closed the connection."), {
          code: "P1017",
        }),
      );
      let calls = 0;
      let result: Awaited<ReturnType<typeof runRecoveryJob>>;
      try {
        result = await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
      } finally {
        calls = path.mock.calls.length;
        path.mockRestore();
      }
      expect(calls).toBe(1);
      expect(result.outcome).toBe("reschedule");
      expect((await ledger(rowId)).status).toBe("DEAD");
    });

    test("any other failure after the claim fails the job with its own error", async () => {
      const convId = 7319;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 7819,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: 7819, content: "oi" }]),
      });
      const path = spyOn(
        webhookModule,
        "processChatwootDelivery",
      ).mockRejectedValueOnce(new Error("trigger refused the insert"));
      let calls = 0;
      let thrown: unknown;
      try {
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
      } catch (e) {
        thrown = e;
      } finally {
        calls = path.mock.calls.length;
        path.mockRestore();
      }
      expect(calls).toBe(1);
      const message = thrown instanceof Error ? thrown.message : "";
      expect(message).toContain("trigger refused the insert");
      expect(message).not.toContain("could not be read");
      expect((await ledger(rowId)).status).toBe("DEAD");
    });

    test("a BUSY conversation reschedules, so the ladder is not spent waiting on a turn", async () => {
      // `fail` would be the intuitive answer and it is the wrong one here. A turn is deliberately
      // unbounded — the sweep waits thirty minutes before calling one abandoned — while the
      // scheduler's five backoffs are spent in about a minute. Failing, a conversation's SECOND
      // stranded message would burn its whole ladder while the first message's turn was still
      // legitimately running, and lose its recovery for good.
      const convId = 8921;
      const messageId = 9422;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });

      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      markTurnInFlight(threadOf(convId));
      let result: Awaited<ReturnType<typeof handler>>;
      try {
        result = await handler(jobFor({ deliveryRowId: String(rowId) }), appDb);
      } finally {
        clearTurnInFlight(threadOf(convId));
      }

      expect(result.outcome).toBe("reschedule");
      // Soon, not on the shared tick's own cadence: the customer's second message is waiting behind
      // the first one's turn, not behind a sweep.
      if (result.outcome !== "reschedule") throw new Error("not rescheduled");
      expect(result.runAt.getTime() - Date.now()).toBeLessThanOrEqual(120_000);
      // Untouched: nothing was attempted, so the budget survives.
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("an unreadable account FAILS the job, so it ends somewhere and says so", async () => {
      // The other road, and the reason the two are not one outcome: an account that stays unreadable
      // is a durable condition an operator has to fix. Rescheduling it CLEARS the failure budget, so
      // it would be retried for the life of the install with nothing ever announcing it. `fail`
      // backs off, dies at the scheduler's cap, and reaches the dead-letter line.
      const convId = 8929;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9432,
      });

      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      // No `deps` reaches the handler, so it builds a real client against the seeded account's base
      // URL — which does not resolve. That is the unreachable case, on the shipped path.
      const result = await handler(
        jobFor({ deliveryRowId: String(rowId) }),
        appDb,
      );

      expect(result.outcome).toBe("fail");
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    // THE LOSS IS DECIDED WHERE THE RECOVERY ENDS. The sweep's line for an armed row is `info`, so a
    // recovery that ends with the row still DEAD writes the one `error` that says nobody answered,
    // once: the same job run again finds that line and writes nothing.
    test("a recovery that ends with the row still DEAD says the message went unanswered, once", async () => {
      const convId = 18931;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 19441,
        attempts: MAX_RECOVERY_ATTEMPTS,
      });
      const { deliveryId } =
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: rowId },
          select: { deliveryId: true },
        });
      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      for (let run = 0; run < 2; run++) {
        const result = await handler(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
        );
        expect(result.outcome).toBe("done");
      }
      // flowlog-scope: tenant-wide. The line has no turn of its own to read by; it names its delivery,
      // whose id is this test's alone, and the subject is how many lines that delivery got.
      const lines = await flowLogRows(suDb, {
        orderBy: { id: "asc" },
        where: {
          tenantId,
          stage: "delivery",
          detail: { path: ["deliveryId"], equals: deliveryId },
        },
        select: {
          level: true,
          detail: true,
          errorMessage: true,
          conversationId: true,
        },
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]?.level).toBe("error");
      expect(
        (lines[0]?.detail as Record<string, unknown> | undefined)?.outcome,
      ).toBe("unanswered");
      expect(lines[0]?.errorMessage).toContain("unanswered");
      expect(lines[0]?.conversationId).not.toBeNull();
    });

    // The job ends there too: the loss is not decided, so it does not retry a send that may have
    // landed, and its line asks the operator to check rather than saying the customer went
    // unanswered, with no hand-over to the team for a second answer. A transfer's closing line
    // stamps no badge of its own, so this line is the only place that doubt is said. The last case
    // is a turn whose tail threw after it reported the doubt: the throw is not retried either.
    test.each([
      ["reply", 9020, "reply"],
      ["transfer line before a throw", 9021, "transfer"],
      ["transfer line before a throw and a failed tail", 9022, "tail"],
      // The delivery path's own writes of the row back to DEAD fail, and the recovery puts it back.
      [
        "reply whose delivery path cannot write the row back",
        9023,
        "final-write",
      ],
      // The row was closed by id meanwhile. Only an answer that reached the customer closes a marked
      // row, so the recovery leaves it closed, and every write from PROCESSED would fail if tried.
      ["reply on a row closed meanwhile by an answer", 9024, "left-processed"],
      // Every write back to DEAD fails: the row stays PROCESSING, which the sweep revisits, and the
      // line written before those writes is what its next recovery finds.
      ["reply whose every write back fails", 9025, "final-write-first-restore"],
    ] as const)(
      "a recovery job whose %s cannot be confirmed asks for a check instead of saying the message went unanswered",
      async (_label, convId, variant) => {
        const messageId = convId + 500;
        await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
        });
        const { deliveryId } =
          await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
            where: { id: rowId },
            select: { deliveryId: true },
          });
        const stub = stubChatwoot({
          page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
          failSendFrom: 1,
          failReadAfterRefusedSend: true,
        });
        const client = await stub.makeClient({} as never);
        const withTransfer = {
          ...(client as unknown as Record<string, unknown>),
          toggleStatus: async () => ({}),
        } as unknown as ChatwootClient;
        // After the turn reported its doubt, whether the agent observes cannot be read, which throws
        // out of the delivery path.
        const observes =
          variant === "tail"
            ? spyOn(speaksModule, "agentObservesNow").mockResolvedValue(
                "unreadable",
              )
            : null;
        // Ledger writes of the row fail. `final-write`: the delivery path's two writes back to DEAD
        // (its settlement and tx2). `final-write-first-restore`: those and the recovery's three.
        // `left-processed`: the row is closed by id as the delivery path writes it back, and every
        // write from PROCESSED fails.
        type LedgerWrite = {
          where: { id?: unknown; status?: unknown };
          data: { status?: unknown };
        };
        let backFromProcessing = 0;
        const fails = async (
          method: PropertyKey,
          args: LedgerWrite,
        ): Promise<boolean> => {
          if (args.where.id !== rowId || method !== "updateMany") return false;
          if (args.data.status !== "DEAD") return false;
          if (args.where.status === "PROCESSING") {
            backFromProcessing += 1;
            if (variant === "left-processed" && backFromProcessing === 1)
              await suDb.chatwootWebhookDelivery.update({
                where: { id: rowId },
                data: { status: "PROCESSED", processedAt: new Date() },
              });
            return (
              variant === "final-write-first-restore" ||
              (variant === "final-write" && backFromProcessing <= 2)
            );
          }
          return (
            variant === "left-processed" && args.where.status === "PROCESSED"
          );
        };
        let failedWrites = 0;
        const original = tenancy.runScopedOn;
        const bound = <T extends object>(o: T, k: PropertyKey) => {
          const v = Reflect.get(o, k);
          return typeof v === "function" ? v.bind(o) : v;
        };
        const ledgerFault =
          variant === "final-write" ||
          variant === "final-write-first-restore" ||
          variant === "left-processed"
            ? spyOn(tenancy, "runScopedOn").mockImplementation(((
                b: never,
                ctx: never,
                fn: (db: unknown) => Promise<unknown>,
              ) =>
                original(b, ctx, (db) =>
                  fn(
                    new Proxy(db, {
                      get: (t, k) =>
                        k !== "chatwootWebhookDelivery"
                          ? bound(t, k)
                          : new Proxy(t.chatwootWebhookDelivery, {
                              get: (d, m) =>
                                m !== "update" && m !== "updateMany"
                                  ? bound(d, m)
                                  : async (args: LedgerWrite) => {
                                      if (await fails(m, args)) {
                                        failedWrites += 1;
                                        throw new Error("ledger write failed");
                                      }
                                      return (
                                        bound(d, m) as (
                                          a: LedgerWrite,
                                        ) => Promise<unknown>
                                      )(args);
                                    },
                            }),
                    }),
                  ),
                )) as never)
            : null;
        let result: Awaited<ReturnType<typeof runRecoveryJob>>;
        let observeReads = 0;
        try {
          result = await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            {
              makeClient: async () =>
                variant === "transfer" || variant === "tail"
                  ? withTransfer
                  : client,
              makeModel: () =>
                variant !== "transfer" && variant !== "tail"
                  ? new FakeListChatModel({ responses: ["Olá!"] })
                  : (new HandoffThenThrowModel(
                      "Vou te encaminhar para o time.",
                    ) as unknown as BaseChatModel),
              checkpointer: new MemorySaver(),
              sleep: async () => {},
            },
          );
          observeReads = observes?.mock.calls.length ?? 0;
        } finally {
          observes?.mockRestore();
          ledgerFault?.mockRestore();
        }
        // NOTE: the tail really threw; without this each case is an earlier one again.
        if (variant === "tail") expect(observeReads).toBeGreaterThan(0);
        if (variant === "final-write") expect(failedWrites).toBe(2);
        // NOTE: the delivery path's two, then the recovery's three from PROCESSING.
        if (variant === "final-write-first-restore")
          expect(failedWrites).toBe(5);
        // NOTE: nothing tries to put it back.
        if (variant === "left-processed") expect(failedWrites).toBe(0);

        expect(result.outcome).toBe("done");
        expect(stub.sent).toEqual([]);
        expect(await ledger(rowId)).toEqual({
          status:
            variant === "left-processed"
              ? "PROCESSED"
              : variant === "final-write-first-restore"
                ? "PROCESSING"
                : "DEAD",
          attempts: 1,
        });
        // NOTE: no hand-over note.
        expect(stub.notes).toEqual([]);
        // flowlog-scope: tenant-wide. The line names its delivery, whose id is this test's alone.
        const lines = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: {
            tenantId,
            stage: "delivery",
            detail: { path: ["deliveryId"], equals: deliveryId },
          },
          select: { level: true, detail: true, errorMessage: true },
        });
        expect(
          lines.map((l) => [
            l.level,
            (l.detail as Record<string, unknown> | null)?.outcome,
          ]),
        ).toEqual([["error", "unconfirmed"]]);
        expect(lines.at(-1)?.errorMessage ?? "").toContain(
          "Check the conversation",
        );
        // The line decides the row: the dead-letter hook, which reads no account, finds it and adds
        // no "unanswered" line after it.
        await announceUnanswered(tenantId, rowId, appDb, {
          readConversation: false,
          leftProcessed: variant === "left-processed",
        });
        // flowlog-scope: tenant-wide. The line names its delivery, whose id is this test's alone.
        const after = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: {
            tenantId,
            stage: "delivery",
            detail: { path: ["deliveryId"], equals: deliveryId },
          },
          select: { id: true },
        });
        expect(after).toHaveLength(1);
      },
    );

    // A live turn whose send could not be confirmed decided this row while its recovery was queued.
    // Replayed, the recovery could answer twice if that send landed, so it does not replay at all.
    test("a queued recovery of a row an unconfirmed send decided does not replay it", async () => {
      const convId = 9026;
      const messageId = 9526;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      await retireCoveredDeliveries({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        settlement: "unconfirmed",
        messageIds: [messageId],
        covered: true,
        base: appDb,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const turns = { built: 0 };

      // Counted, because ending on the decision spares the Chatwoot reads too: the claim alone
      // would refuse the replay only after them.
      let clients = 0;
      const result = await runRecoveryJob(
        jobFor({ deliveryRowId: String(rowId) }),
        appDb,
        {
          ...depsWith(stub, turns),
          makeClient: async (o) => {
            clients += 1;
            return stub.makeClient(o);
          },
        },
      );

      expect(result.outcome).toBe("done");
      expect(turns.built).toBe(0);
      expect(clients).toBe(0);
      expect(stub.sent).toEqual([]);
      expect(stub.notes).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
      expect(
        (await deliveryLines(conv.id)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "unconfirmed"]]);
    });

    // The same decision landing while an announcer is already past its first look: the announcer
    // reads the conversation, the settlement writes its line meanwhile, and the hand-over, which
    // would ask the team for a second answer, is not made.
    test("an announcer that reads the conversation while an unconfirmed send decides the row hands nothing over", async () => {
      const convId = 9027;
      const messageId = 9527;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        attempts: MAX_RECOVERY_ATTEMPTS,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const client = await stub.makeClient({} as never);
      let decided = false;
      const racing = {
        ...(client as unknown as Record<string, unknown>),
        getConversation: async (id: number) => {
          if (!decided) {
            decided = true;
            await retireCoveredDeliveries({
              tenantId,
              instanceId,
              conversationId: convId,
              conversationRowId: conv.id,
              settlement: "unconfirmed",
              messageIds: [messageId],
              covered: true,
              base: appDb,
            });
          }
          return (
            client as unknown as {
              getConversation: (i: number) => Promise<unknown>;
            }
          ).getConversation(id);
        },
      } as unknown as ChatwootClient;

      await announceUnanswered(tenantId, rowId, appDb, {
        makeClient: async () => racing,
      });

      expect(decided).toBe(true);
      expect(stub.notes).toEqual([]);
      expect(
        (await deliveryLines(conv.id)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "unconfirmed"]]);
    });

    // The decision lands while the recovery reads Chatwoot, after its first look: the claim takes the
    // lock the decision is written under and asks again, so nothing is replayed.
    test("a recovery whose row an unconfirmed send decides during its Chatwoot reads does not claim it", async () => {
      const convId = 9030;
      const messageId = 9530;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const client = await stub.makeClient({} as never);
      let decided = false;
      const racing = {
        ...(client as unknown as Record<string, unknown>),
        getConversation: async (id: number) => {
          if (!decided) {
            decided = true;
            await retireCoveredDeliveries({
              tenantId,
              instanceId,
              conversationId: convId,
              conversationRowId: conv.id,
              settlement: "unconfirmed",
              messageIds: [messageId],
              covered: true,
              base: appDb,
            });
          }
          return (
            client as unknown as {
              getConversation: (i: number) => Promise<unknown>;
            }
          ).getConversation(id);
        },
      } as unknown as ChatwootClient;
      const turns = { built: 0 };

      const result = await runRecoveryJob(
        jobFor({ deliveryRowId: String(rowId) }),
        appDb,
        { ...depsWith(stub, turns), makeClient: async () => racing },
      );

      expect(decided).toBe(true);
      expect(result.outcome).toBe("done");
      expect(turns.built).toBe(0);
      expect(stub.sent).toEqual([]);
      expect(stub.notes).toEqual([]);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
      expect(
        (await deliveryLines(conv.id)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
        ]),
      ).toEqual([["error", "unconfirmed"]]);
    });

    // The delivery path could not mark the row (its hook and its return both failed), so it left the
    // row PROCESSING and threw. The recovery's own put-back makes the row claimable again only after
    // marking it.
    test("a replay the delivery path could not mark is marked before the recovery puts it back", async () => {
      const convId = 9034;
      const messageId = 9534;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const realMark = deliverySweepModule.decideUnconfirmedRow;
      let marks = 0;
      const marking = spyOn(
        deliverySweepModule,
        "decideUnconfirmedRow",
      ).mockImplementation(async (...args) => {
        marks += 1;
        return realMark(...args);
      });
      let hooked = 0;
      const hooking = spyOn(
        deliverySweepModule,
        "decideDoubtfulRows",
      ).mockImplementation(async () => {
        hooked += 1;
        throw new Error("ledger write failed");
      });
      const returning = spyOn(
        deliverySweepModule,
        "returnUnconfirmedReplay",
      ).mockImplementation(async () => {
        throw new Error("ledger write failed");
      });
      let audited: Awaited<ReturnType<typeof statusesOf>>;
      try {
        audited = await statusesOf(rowId, () =>
          runRecoveryJob(jobFor({ deliveryRowId: String(rowId) }), appDb, {
            makeClient: stub.makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          }),
        );
      } finally {
        marking.mockRestore();
        hooking.mockRestore();
        returning.mockRestore();
      }
      const result = audited.result as Awaited<
        ReturnType<typeof runRecoveryJob>
      >;

      // NOTE: the turn's hook failed, so the recovery's own mark is the one.
      expect(hooked).toBeGreaterThan(0);
      expect(marks).toBe(1);
      expect(result.outcome).toBe("done");
      expect(audited.seen).toEqual([
        { status: "PROCESSING", decided: false },
        { status: "DEAD", decided: true },
      ]);
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
    });

    // No mark could be written anywhere: the row is not made claimable without one, so it stays where
    // the delivery path left it rather than going back to DEAD unmarked.
    test("a replay that cannot be marked at all is not put back", async () => {
      const convId = 9036;
      const messageId = 9536;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      let marks = 0;
      const marking = spyOn(
        deliverySweepModule,
        "decideUnconfirmedRow",
      ).mockImplementation(async () => {
        marks += 1;
        throw new Error("ledger write failed");
      });
      let hooked = 0;
      const hooking = spyOn(
        deliverySweepModule,
        "decideDoubtfulRows",
      ).mockImplementation(async () => {
        hooked += 1;
        throw new Error("ledger write failed");
      });
      const returning = spyOn(
        deliverySweepModule,
        "returnUnconfirmedReplay",
      ).mockImplementation(async () => {
        throw new Error("ledger write failed");
      });
      let result: Awaited<ReturnType<typeof runRecoveryJob>>;
      try {
        result = await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          {
            makeClient: stub.makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        );
      } finally {
        marking.mockRestore();
        hooking.mockRestore();
        returning.mockRestore();
      }

      // NOTE: the turn's hook, then the recovery's own. The failure is said at `error` and the job
      // ends: the row stays where the delivery path left it, for the sweep.
      expect(hooked).toBeGreaterThan(0);
      expect(marks).toBe(1);
      expect(await ledger(rowId)).toEqual({
        status: "PROCESSING",
        attempts: 1,
      });
      expect(result).toMatchObject({ outcome: "done" });
    });

    // The sweep returned the row to DEAD while no mark could be written: the job still ends on the
    // doubtful send and announces nothing, since a hand-over would ask for a second answer.
    test("an unconfirmed recovery whose row is back on DEAD unmarked announces no loss", async () => {
      const convId = 9086;
      const messageId = 9586;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const marking = spyOn(
        deliverySweepModule,
        "decideUnconfirmedRow",
      ).mockImplementation(async () => {
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { status: "DEAD" },
        });
        throw new Error("ledger write failed");
      });
      const hooking = spyOn(
        deliverySweepModule,
        "decideDoubtfulRows",
      ).mockRejectedValue(new Error("ledger write failed"));
      const returning = spyOn(
        deliverySweepModule,
        "returnUnconfirmedReplay",
      ).mockRejectedValue(new Error("ledger write failed"));
      let result: Awaited<ReturnType<typeof runRecoveryJob>>;
      try {
        result = await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          {
            makeClient: stub.makeClient,
            makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        );
      } finally {
        marking.mockRestore();
        hooking.mockRestore();
        returning.mockRestore();
      }
      expect(result).toMatchObject({ outcome: "done" });
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 1 });
      expect(await marked(rowId)).toBe(false);
      expect(await deliveryLines(conv.id)).toEqual([]);
    });

    // A handler stalled past the sweep closed the row by id before the replay's send was in doubt, so
    // the row is no longer the replay's. The recovery marks it for the operator and leaves that close
    // alone: it puts a row back only from its own PROCESSING.
    test("a replay whose row a stalled handler closed before the doubt is marked and left closed", async () => {
      const convId = 9037;
      const messageId = 9537;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const client = await stub.makeClient({} as never);
      const stalled = {
        ...(client as unknown as Record<string, unknown>),
        sendMessage: async (...args: unknown[]) => {
          await suDb.chatwootWebhookDelivery.update({
            where: { id: rowId },
            data: { status: "PROCESSED", processedAt: new Date() },
          });
          return (
            client as unknown as {
              sendMessage: (...a: unknown[]) => Promise<unknown>;
            }
          ).sendMessage(...args);
        },
      } as unknown as ChatwootClient;

      const { result, seen } = await statusesOf(rowId, () =>
        runRecoveryJob(jobFor({ deliveryRowId: String(rowId) }), appDb, {
          makeClient: async () => stalled,
          makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
          checkpointer: new MemorySaver(),
          sleep: async () => {},
        }),
      );

      expect(result.outcome).toBe("done");
      expect(seen).toEqual([
        { status: "PROCESSING", decided: false },
        { status: "PROCESSED", decided: false },
      ]);
      expect(await marked(rowId)).toBe(true);
    });

    // Once the delivery path has put the replay's row back to DEAD, it is the loss list's again, and a
    // later turn that answers the message corrects it. The recovery does not put it back over that.
    // Both ways out: a turn that came back unsettled, and one that threw, with the handler's tail
    // throwing after the settlement returned the row.
    test.each([
      ["came back", 9038, "reply"],
      ["threw", 9039, "tail"],
    ] as const)(
      "a replay's row a later turn corrects after the delivery path returned it stays corrected when the turn %s",
      async (_how, convId, variant) => {
        const messageId = convId + 500;
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          routeObserved: false,
        });
        const stub = stubChatwoot({
          page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
          failSendFrom: 1,
          failReadAfterRefusedSend: true,
        });
        const original = deliverySweepModule.returnUnconfirmedReplay;
        let corrected = false;
        const later = spyOn(
          deliverySweepModule,
          "returnUnconfirmedReplay",
        ).mockImplementation(async (args) => {
          const returned = await original(args);
          if (returned && !corrected) {
            corrected = true;
            await retireCoveredDeliveries({
              tenantId,
              instanceId,
              conversationId: convId,
              conversationRowId: conv.id,
              settlement: "answered",
              messageIds: [messageId],
              covered: true,
              base: appDb,
            });
          }
          return returned;
        });
        const client = await stub.makeClient({} as never);
        const withTransfer = {
          ...(client as unknown as Record<string, unknown>),
          toggleStatus: async () => ({}),
        } as unknown as ChatwootClient;
        const observes =
          variant === "tail"
            ? spyOn(speaksModule, "agentObservesNow").mockResolvedValue(
                "unreadable",
              )
            : null;
        let outcome: string;
        try {
          outcome = await recoverStrandedDelivery({
            tenantId,
            deliveryRowId: rowId,
            base: appDb,
            deps: {
              makeClient:
                variant === "tail" ? async () => withTransfer : stub.makeClient,
              makeModel: () =>
                variant === "tail"
                  ? (new HandoffThenThrowModel(
                      "Vou te encaminhar para o time.",
                    ) as unknown as BaseChatModel)
                  : new FakeListChatModel({ responses: ["Olá!"] }),
              checkpointer: new MemorySaver(),
              sleep: async () => {},
            },
          });
        } finally {
          later.mockRestore();
          observes?.mockRestore();
        }

        expect(corrected).toBe(true);
        expect(outcome).toBe("unconfirmed");
        expect((await ledger(rowId)).status).toBe("PROCESSED");
        expect(
          (await deliveryLines(conv.id)).map(
            (l) => (l.detail as Record<string, unknown> | null)?.outcome,
          ),
        ).toEqual(["unconfirmed", "answered_late"]);
      },
    );

    // The same stalled handler, and no mark can be written at all: the row keeps the close it has, and
    // the failure is said at `error`.
    test("a replay's row a stalled handler closed stays closed when no mark can be written", async () => {
      const convId = 9040;
      const messageId = 9540;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const client = await stub.makeClient({} as never);
      const stalled = {
        ...(client as unknown as Record<string, unknown>),
        sendMessage: async (...args: unknown[]) => {
          await suDb.chatwootWebhookDelivery.update({
            where: { id: rowId },
            data: { status: "PROCESSED", processedAt: new Date() },
          });
          return (
            client as unknown as {
              sendMessage: (...a: unknown[]) => Promise<unknown>;
            }
          ).sendMessage(...args);
        },
      } as unknown as ChatwootClient;
      const marking = spyOn(
        deliverySweepModule,
        "decideUnconfirmedRow",
      ).mockImplementation(async () => {
        throw new Error("ledger write failed");
      });
      const hooking = spyOn(
        deliverySweepModule,
        "decideDoubtfulRows",
      ).mockImplementation(async () => {
        throw new Error("ledger write failed");
      });
      let outcome: string;
      try {
        outcome = await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: {
            makeClient: async () => stalled,
            makeModel: () => new FakeListChatModel({ responses: ["Olá!"] }),
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        });
      } finally {
        marking.mockRestore();
        hooking.mockRestore();
      }

      expect(outcome).toBe("unconfirmed");
      expect((await ledger(rowId)).status).toBe("PROCESSED");
      expect(await marked(rowId)).toBe(false);
    });

    // A replay whose turn threw after a doubtful transfer line, on an agent that now observes: the
    // observer's tail settles the message as consumed, and that does not correct the row the doubt put
    // back, since remembering the message says nothing about whether the send landed.
    test("a replay in doubt whose agent observes is not corrected by its own observer tail", async () => {
      const convId = 9041;
      const messageId = 9541;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
      });
      // Another route's delivery of the same message, already reported lost.
      const sibling = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "quero falar com alguém" }]),
        failSendFrom: 1,
        failReadAfterRefusedSend: true,
      });
      const client = await stub.makeClient({} as never);
      const withTransfer = {
        ...(client as unknown as Record<string, unknown>),
        toggleStatus: async () => ({}),
      } as unknown as ChatwootClient;
      const observes = spyOn(
        speaksModule,
        "agentObservesNow",
      ).mockResolvedValue("yes");
      let outcome: string;
      let observeReads = 0;
      try {
        outcome = await recoverStrandedDelivery({
          tenantId,
          deliveryRowId: rowId,
          base: appDb,
          deps: {
            makeClient: async () => withTransfer,
            makeModel: () =>
              new HandoffThenThrowModel(
                "Vou te encaminhar para o time.",
              ) as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
            sleep: async () => {},
          },
        });
        observeReads = observes.mock.calls.length;
      } finally {
        observes.mockRestore();
      }

      expect(observeReads).toBeGreaterThan(0);
      expect(outcome).toBe("unconfirmed");
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect((await ledger(sibling)).status).toBe("DEAD");
      expect(
        (await deliveryLines(conv.id))
          .map((l) => l.detail as Record<string, unknown> | null)
          .map((d) => `${d?.outcome}:${d?.deliveryRowId}`)
          .sort(),
      ).toEqual([`unconfirmed:${rowId}`, `unconfirmed:${sibling}`].sort());
    });

    // A row that owes memory only replays nothing a customer sees, so a doubtful send does not decide
    // it: the decision would stop the ingestion it still owes.
    test("an unconfirmed settlement leaves a row that owes memory only undecided", async () => {
      const convId = 9043;
      const messageId = 9543;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { owesMemoryOnly: true },
      });
      await retireCoveredDeliveries({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        settlement: "unconfirmed",
        messageIds: [messageId],
        covered: true,
        base: appDb,
      });
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect(await deliveryLines(conv.id)).toEqual([]);
    });

    // A deliberate silence (a memory-only replay settling the message as consumed, a gate) is no
    // evidence about a send that may have landed: a row a doubtful send decided is not corrected by it.
    test("a consumed settlement does not correct a row an unconfirmed send decided", async () => {
      const convId = 9044;
      const messageId = 9544;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      const settle = (settlement: "unconfirmed" | "consumed") =>
        retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement,
          messageIds: [messageId],
          covered: false,
          base: appDb,
        });
      await settle("unconfirmed");
      await settle("consumed");
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
    });

    // A live row a doubtful send decided (its handler decides it right after the turn) is not closed
    // by a deliberate silence either: its own handler closes it, on its own claim.
    test("a consumed settlement does not close a live row an unconfirmed send decided", async () => {
      const convId = 9052;
      const messageId = 9552;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        status: "PROCESSING",
        routeObserved: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { sendUnconfirmedAt: new Date() },
      });
      await retireCoveredDeliveries({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        settlement: "consumed",
        messageIds: [messageId],
        covered: false,
        base: appDb,
      });
      expect((await ledger(rowId)).status).toBe("PROCESSING");
    });

    // A row an announcer already decided (`unanswered`) still records a doubtful send of its own, so a
    // later deliberate silence does not correct it.
    test("an unconfirmed send on a row an announcer already decided is kept, and a consumed settlement does not correct it", async () => {
      const convId = 9056;
      const messageId = 9556;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      });
      await suDb.executionLog.create({
        data: {
          tenantId,
          turnId: crypto.randomUUID(),
          conversationId: conv.id,
          stage: "delivery",
          level: "error",
          status: "error",
          source: "inbox",
          detail: { outcome: "unanswered", deliveryRowId: String(rowId) },
        },
      });
      const settle = (settlement: "unconfirmed" | "consumed") =>
        retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement,
          messageIds: [messageId],
          covered: false,
          base: appDb,
        });
      await settle("unconfirmed");
      await settle("consumed");
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unanswered", "unconfirmed"]);
    });

    // A doubtful send closes the live rows like the turn's own, but not one that owes memory only:
    // its ingestion may still be armed, and closed it would leave nothing for the sweep to recover.
    test("an unconfirmed settlement leaves open a live row that owes memory only", async () => {
      const convId = 9050;
      const messageId = 9550;
      const conv = await seedConversation(convId);
      const memory = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        status: "PROCESSING",
        routeObserved: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: memory },
        data: { owesMemoryOnly: true },
      });
      const reply = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        status: "PROCESSING",
        routeObserved: false,
      });
      await retireCoveredDeliveries({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        settlement: "unconfirmed",
        messageIds: [messageId],
        covered: true,
        base: appDb,
      });
      expect((await ledger(memory)).status).toBe("PROCESSING");
      expect((await ledger(reply)).status).toBe("PROCESSED");
      // NOTE: the row it closes carries the doubt, marked by the close itself, with its line.
      expect(await marked(reply)).toBe(true);
      expect(await marked(memory)).toBe(false);
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.deliveryRowId,
        ),
      ).toEqual([String(reply)]);
    });

    // A row that enters PROCESSING between the settlement's marking close and its second close is not
    // closed unmarked: the second close takes only rows already marked, and the newcomer is left to its
    // own handler.
    test("an unconfirmed settlement leaves a row that started meanwhile to its own handler", async () => {
      const convId = 9076;
      const messageId = 9576;
      const conv = await seedConversation(convId);
      const first = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        status: "PROCESSING",
        routeObserved: false,
      });
      let late: bigint | null = null;
      const original = tenancy.runScopedOn;
      const racing = spyOn(tenancy, "runScopedOn").mockImplementation(((
        b: never,
        ctx: never,
        fn: (db: unknown) => Promise<unknown>,
      ) =>
        original(b, ctx, (db) =>
          fn(
            new Proxy(db as object, {
              get: (t, k) => {
                const v = Reflect.get(t, k);
                if (k !== "chatwootWebhookDelivery") return v;
                return new Proxy(v as object, {
                  get: (d, m) => {
                    const f = Reflect.get(d, m) as (...a: unknown[]) => unknown;
                    if (m !== "updateManyAndReturn") return f.bind(d);
                    return async (...a: unknown[]) => {
                      const out = await f.apply(d, a);
                      if (late === null)
                        late = await seedDeadDelivery({
                          conversationId: convId,
                          inboundMessageId: messageId,
                          status: "PROCESSING",
                          routeObserved: false,
                        });
                      return out;
                    };
                  },
                });
              },
            }),
          ),
        )) as typeof tenancy.runScopedOn);
      try {
        await retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement: "unconfirmed",
          messageIds: [messageId],
          covered: true,
          base: appDb,
        });
      } finally {
        racing.mockRestore();
      }
      expect(late).not.toBeNull();
      expect((await ledger(first)).status).toBe("PROCESSED");
      expect(await marked(first)).toBe(true);
      expect((await ledger(late as unknown as bigint)).status).toBe(
        "PROCESSING",
      );
    });

    // A live row a concurrent settlement already closed still takes its own doubt, without reopening.
    test("a doubtful send marks its own row even when it is already closed", async () => {
      const convId = 9074;
      const conv = await seedConversation(convId);
      const own = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9574,
        status: "PROCESSED",
        routeObserved: false,
      });
      await decideDoubtfulRows({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        messageIds: [9574],
        ownRowId: own,
        base: appDb,
      });
      expect((await ledger(own)).status).toBe("PROCESSED");
      expect(await marked(own)).toBe(true);
    });

    // A row another line already decided (an announcer's) needs no second one: the replay's row goes
    // back to DEAD on that decision, and no later recovery replays it.
    test("a replay's row already decided by another line goes back to DEAD and is not replayed again", async () => {
      const convId = 9035;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9535,
        status: "PROCESSING",
        routeObserved: false,
      });
      await suDb.executionLog.create({
        data: {
          tenantId,
          turnId: crypto.randomUUID(),
          conversationId: conv.id,
          stage: "delivery",
          level: "error",
          status: "error",
          source: "inbox",
          detail: { outcome: "unanswered", deliveryRowId: String(rowId) },
        },
      });
      await returnUnconfirmedReplay({
        tenantId,
        conversationRowId: conv.id,
        deliveryRowId: rowId,
        base: appDb,
      });
      expect((await ledger(rowId)).status).toBe("DEAD");
      const stub = stubChatwoot({
        page: pageWith([{ id: 9535, content: "oi, alguém aí?" }]),
      });
      const turns = { built: 0 };
      await runRecoveryJob(
        jobFor({ deliveryRowId: String(rowId) }),
        appDb,
        depsWith(stub, turns),
      );
      expect(turns.built).toBe(0);
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    // The same decision landing during the hand-over's last fence read, the last Chatwoot read before
    // the toggle (the first one is asked before the ownership reads): the announcer asks again after it.
    // Also when the marker's line for the operator is lost: the mark alone keeps the announcer from
    // saying the customer went unanswered.
    test.each([
      ["", 9031, false],
      [" whose line is lost", 9062, true],
    ] as const)(
      "an announcer whose fence read races an unconfirmed send%s hands nothing over",
      async (_label, convId, lineLost) => {
        const messageId = convId + 500;
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          attempts: MAX_RECOVERY_ATTEMPTS,
          routeObserved: false,
        });
        const stub = stubChatwoot({
          page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        });
        const original = failureNoteModule.readDirectFence;
        let reads = 0;
        let decided = false;
        const fence = spyOn(
          failureNoteModule,
          "readDirectFence",
        ).mockImplementation(async (args) => {
          const read = await original(args);
          reads += 1;
          if (reads < 2) return read;
          decided = true;
          await retireCoveredDeliveries({
            tenantId,
            instanceId,
            conversationId: convId,
            conversationRowId: conv.id,
            settlement: "unconfirmed",
            messageIds: [messageId],
            covered: true,
            base: appDb,
          });
          return read;
        });
        const realWrite = flowlogModule.writeFlowEvent;
        const losing = lineLost
          ? spyOn(flowlogModule, "writeFlowEvent").mockImplementation(
              async (ctx, ev, o) =>
                (ev.detail as Record<string, unknown> | undefined)?.outcome ===
                "unconfirmed"
                  ? { delivered: false }
                  : realWrite(ctx, ev, o),
            )
          : null;
        try {
          await announceUnanswered(tenantId, rowId, appDb, {
            makeClient: stub.makeClient,
          });
        } finally {
          fence.mockRestore();
          losing?.mockRestore();
        }

        expect(decided).toBe(true);
        expect(stub.notes).toEqual([]);
        expect(await marked(rowId)).toBe(true);
        expect(
          (await deliveryLines(conv.id)).map((l) => [
            l.level,
            (l.detail as Record<string, unknown> | null)?.outcome,
          ]),
        ).toEqual(lineLost ? [] : [["error", "unconfirmed"]]);
      },
    );

    // The decision landing after the hand-over's last read and before its claim on the mirror: the
    // claim reads the mark under a row lock in its own transaction, so nothing is opened or noted.
    test("an announcer whose hand-over claim races an unconfirmed send hands nothing over", async () => {
      const convId = 9087;
      const messageId = convId + 500;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        attempts: MAX_RECOVERY_ATTEMPTS,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const original = humanTakeoverModule.claimOpenForHumanQueue;
      let decided = false;
      const claiming = spyOn(
        humanTakeoverModule,
        "claimOpenForHumanQueue",
      ).mockImplementation(async (args) => {
        decided = true;
        await retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement: "unconfirmed",
          messageIds: [messageId],
          covered: true,
          base: appDb,
        });
        return original(args);
      });
      try {
        await announceUnanswered(tenantId, rowId, appDb, {
          makeClient: stub.makeClient,
        });
      } finally {
        claiming.mockRestore();
      }

      expect(decided).toBe(true);
      expect(stub.notes).toEqual([]);
      expect(
        (
          await suDb.conversation.findUniqueOrThrow({
            where: { id: conv.id },
            select: { status: true },
          })
        ).status,
      ).toBe("pending");
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
    });

    // The claim's mark read failing says nothing about the mark, so the hand-over posts no note asking
    // for someone, as for any fence it could not read.
    test("an announcer whose hand-over claim cannot read the mark posts no note", async () => {
      const convId = 9089;
      const messageId = convId + 500;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        attempts: MAX_RECOVERY_ATTEMPTS,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      let claims = 0;
      const claiming = spyOn(
        humanTakeoverModule,
        "claimOpenForHumanQueue",
      ).mockImplementation(async () => {
        claims += 1;
        throw new Error("lock timeout");
      });
      try {
        await announceUnanswered(tenantId, rowId, appDb, {
          makeClient: stub.makeClient,
        });
      } finally {
        claiming.mockRestore();
      }
      expect(claims).toBe(1);
      expect(stub.notes).toEqual([]);
    });

    // A person already holds the conversation, so no hand-over runs and only the note would ask for
    // someone: a mark that landed meanwhile keeps that note from asking for a second answer.
    test("an announcer whose hand-over is refused by ownership posts no note once the row is marked", async () => {
      const convId = 9090;
      const messageId = convId + 500;
      const conv = await seedConversation(convId, {
        assigneeType: "User",
        assigneeId: 41,
      });
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        attempts: MAX_RECOVERY_ATTEMPTS,
        routeObserved: false,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
        conv: { assigneeType: "User", assigneeId: 41 },
      });
      const original = humanTakeoverModule.openForHumanQueue;
      let decided = false;
      const opening = spyOn(
        humanTakeoverModule,
        "openForHumanQueue",
      ).mockImplementation(async (args) => {
        decided = true;
        await retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement: "unconfirmed",
          messageIds: [messageId],
          covered: true,
          base: appDb,
        });
        return original(args);
      });
      try {
        await announceUnanswered(tenantId, rowId, appDb, {
          makeClient: stub.makeClient,
        });
      } finally {
        opening.mockRestore();
      }
      expect(decided).toBe(true);
      expect(stub.notes).toEqual([]);
    });

    // The mark commits before its line, so a worker that exits in between leaves a marked row with no
    // line: the announcer that ends on the mark writes it, once.
    test("an announcer that ends on a mark whose line was lost writes the line once", async () => {
      const convId = 9091;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: convId + 500,
        routeObserved: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { sendUnconfirmedAt: new Date() },
      });
      await announceUnanswered(tenantId, rowId, appDb, {
        readConversation: false,
      });
      await announceUnanswered(tenantId, rowId, appDb, {
        readConversation: false,
      });
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
    });

    // The turn's lines wait for its claim to be released, so the announcer can find the mark first and
    // fill the line in. Both writers ask the same question under the same lock, so the row carries one
    // line, and the writer that finds it there says nothing about a failed write.
    test("a turn's deferred line after the announcer filled it is not written twice", async () => {
      const convId = 9092;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: convId + 500,
        routeObserved: false,
      });
      const errors = spyOn(logger, "error").mockImplementation(() => {});
      let failedWrites = 0;
      try {
        const drain = await decideDoubtfulRows({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          messageIds: [convId + 500],
          base: appDb,
        });
        expect(await marked(rowId)).toBe(true);
        await announceUnanswered(tenantId, rowId, appDb, {
          readConversation: false,
        });
        await drain();
        failedWrites = errors.mock.calls.filter((c) =>
          String(c[0]).includes("could not be written"),
        ).length;
      } finally {
        errors.mockRestore();
      }
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unconfirmed"]);
      expect(failedWrites).toBe(0);
    });

    // A row announced unanswered before a later doubtful send covered it: the doubt is a line of its
    // own, so the fill asks for that line, not for any line that decided the row.
    test("a mark on a row already announced unanswered still gets its line", async () => {
      const convId = 9093;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: convId + 500,
        routeObserved: false,
      });
      await announceUnanswered(tenantId, rowId, appDb, {
        readConversation: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { sendUnconfirmedAt: new Date() },
      });
      await announceUnanswered(tenantId, rowId, appDb, {
        readConversation: false,
      });
      expect(
        (await deliveryLines(conv.id)).map(
          (l) => (l.detail as Record<string, unknown> | null)?.outcome,
        ),
      ).toEqual(["unanswered", "unconfirmed"]);
    });

    // An unmirrored conversation reads the mark before it reads the mirror again: a row a webhook
    // creates during that read, for a newer customer message, goes through the claim and its
    // newest-message fence, and the newer message's turn is not interrupted.
    test("an unmirrored hand-over whose mirror appears during its mark read goes through the claim", async () => {
      const convId = 9088;
      const messageId = convId + 500;
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: messageId,
        attempts: MAX_RECOVERY_ATTEMPTS,
        routeObserved: false,
        routeAgentBotId: AGENT_BOT_ID,
      });
      const stub = stubChatwoot({
        page: pageWith([{ id: messageId, content: "oi, alguém aí?" }]),
      });
      const client = (await stub.makeClient(
        ...([] as unknown as Parameters<Stub["makeClient"]>),
      )) as unknown as Record<string, unknown>;
      let toggles = 0;
      client.toggleStatus = async () => {
        toggles += 1;
        return {};
      };
      const original = tenancy.runScopedOn;
      let mirrored = false;
      const racing = spyOn(tenancy, "runScopedOn").mockImplementation(((
        b: never,
        ctx: never,
        fn: (db: unknown) => Promise<unknown>,
      ) =>
        original(b, ctx, fn).then(async (result) => {
          if (
            !mirrored &&
            result !== null &&
            typeof result === "object" &&
            Object.keys(result).length === 1 &&
            "sendUnconfirmedAt" in result
          ) {
            mirrored = true;
            const conv = await seedConversation(convId);
            await suDb.conversation.update({
              where: { id: conv.id },
              data: { lastInboundMessageId: messageId + 1 },
            });
          }
          return result;
        })) as typeof tenancy.runScopedOn);
      try {
        await announceUnanswered(tenantId, rowId, appDb, {
          makeClient: stub.makeClient,
        });
      } finally {
        racing.mockRestore();
      }

      expect(mirrored).toBe(true);
      expect(toggles).toBe(0);
    });

    // A replay's row returned while another writer marks it: only the writer whose statement put the
    // mark there writes the operator's line, so the row carries one.
    test("a replay's row marked by another writer during its return gets one line", async () => {
      const convId = 9065;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9566,
        status: "PROCESSING",
        routeObserved: false,
      });
      const original = tenancy.runScopedOn;
      let raced = 0;
      const racing = spyOn(tenancy, "runScopedOn").mockImplementation(((
        b: never,
        ctx: never,
        fn: (db: unknown) => Promise<unknown>,
      ) =>
        original(b, ctx, fn).then(async (result) => {
          if (raced === 0) {
            raced = (
              await suDb.chatwootWebhookDelivery.updateMany({
                where: {
                  id: rowId,
                  status: "PROCESSING",
                  sendUnconfirmedAt: null,
                },
                data: { sendUnconfirmedAt: new Date() },
              })
            ).count;
            if (raced === 1)
              await suDb.executionLog.create({
                data: {
                  tenantId,
                  turnId: crypto.randomUUID(),
                  conversationId: conv.id,
                  stage: "delivery",
                  level: "error",
                  status: "error",
                  source: "inbox",
                  detail: {
                    outcome: "unconfirmed",
                    deliveryRowId: String(rowId),
                  },
                },
              });
            else raced = -1;
          }
          return result;
        })) as typeof tenancy.runScopedOn);
      let returned: boolean;
      try {
        returned = await returnUnconfirmedReplay({
          tenantId,
          conversationRowId: conv.id,
          deliveryRowId: rowId,
          base: appDb,
        });
      } finally {
        racing.mockRestore();
      }
      expect(returned).toBe(true);
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect(await marked(rowId)).toBe(true);
      expect(
        (await deliveryLines(conv.id)).filter(
          (l) =>
            (l.detail as Record<string, unknown> | null)?.deliveryRowId ===
            String(rowId),
        ),
      ).toHaveLength(1);
    });

    // A doubtful send marks the delivery's own row and the rows of the messages its reply covered in
    // one statement, before any line for the operator: a worker that exits while those lines are
    // written leaves every one of them marked. A row that owes memory only is left unmarked.
    test("a doubtful send marks its own row with the covered ones before any line, and leaves the lines to its caller", async () => {
      const convId = 9064;
      const conv = await seedConversation(convId);
      const own = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9565,
        status: "PROCESSING",
        // NOTE: a role not stated yet, which only the own-row clause reaches.
        routeObserved: null,
      });
      const older = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9564,
        routeObserved: false,
      });
      // A row that owes memory only, whose replay posts nothing and still owes its ingestion.
      const memory = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9564,
        routeObserved: false,
      });
      await suDb.chatwootWebhookDelivery.update({
        where: { id: memory },
        data: { owesMemoryOnly: true },
      });
      const realWrite = flowlogModule.writeFlowEvent;
      const atFirstLine: { own: boolean | null; older: boolean | null } = {
        own: null,
        older: null,
      };
      const watching = spyOn(
        flowlogModule,
        "writeFlowEvent",
      ).mockImplementation(async (ctx, ev, o) => {
        if (atFirstLine.own === null) {
          atFirstLine.own = await marked(own);
          atFirstLine.older = await marked(older);
        }
        return realWrite(ctx, ev, o);
      });
      let linesBeforeDrain: unknown[] = [];
      try {
        const drain = await decideDoubtfulRows({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          messageIds: [9565, 9564],
          ownRowId: own,
          base: appDb,
        });
        // NOTE: the lines wait for the caller, which writes them once the turn's claim is released.
        linesBeforeDrain = await deliveryLines(conv.id);
        await drain();
      } finally {
        watching.mockRestore();
      }
      expect(linesBeforeDrain).toEqual([]);
      expect((await deliveryLines(conv.id)).length).toBe(2);
      expect(atFirstLine).toEqual({ own: true, older: true });
      expect(await marked(memory)).toBe(false);
      expect((await ledger(own)).status).toBe("PROCESSING");
      expect((await ledger(older)).status).toBe("DEAD");
    });

    // A replay's row goes back to DEAD carrying its mark in one statement, so a line for the operator
    // that cannot be written changes nothing about the row: it is marked all the same.
    test("a replay whose line cannot be written still goes back to DEAD marked", async () => {
      const convId = 9032;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9532,
        status: "PROCESSING",
        routeObserved: false,
      });
      const lost = spyOn(flowlogModule, "writeFlowEvent").mockResolvedValue({
        delivered: false,
      });
      let returned: boolean;
      try {
        returned = await returnUnconfirmedReplay({
          tenantId,
          conversationRowId: conv.id,
          deliveryRowId: rowId,
          base: appDb,
        });
      } finally {
        lost.mockRestore();
      }

      expect(returned).toBe(true);
      expect((await ledger(rowId)).status).toBe("DEAD");
      expect(await marked(rowId)).toBe(true);
      expect(await deliveryLines(conv.id)).toEqual([]);
    });

    // A delivery that owed only the agent's memory (a transcription write-back, an observer's route)
    // leaves nobody unanswered when its recovery gives up: the line says the words never reached the
    // memory, at `warn`.
    test("a memory-only delivery given up on says the memory, not an unanswered customer", async () => {
      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      for (const [convId, messageId, over] of [
        [18936, 19446, { event: "message_updated" }],
        [18937, 19447, { routeObserved: true }],
      ] as const) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          attempts: MAX_RECOVERY_ATTEMPTS,
          ...over,
        });
        await handler(jobFor({ deliveryRowId: String(rowId) }), appDb);
        const lines = await deliveryLines(conv.id);
        expect(
          lines.map((l) => [
            l.level,
            (l.detail as Record<string, unknown> | null)?.outcome,
          ]),
        ).toEqual([["warn", "memory_unrecovered"]]);
      }
    });

    // An observer's memory is the observer's: the line names the agent behind the route's bot, not the
    // inbox's responder, so the alert says who lost it and a channel excluding the observer stays quiet.
    test("an observer's lost memory is attributed to the observer, not the responder", async () => {
      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      const cases = [
        [18960, 19470, OBSERVER_BOT_ID, watcherAgentDbId],
        // A route bot no persona carries any more names nobody, rather than the responder.
        [18961, 19471, OBSERVER_BOT_ID + 91, null],
      ] as const;
      for (const [convId, messageId, bot, agent] of cases) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          attempts: MAX_RECOVERY_ATTEMPTS,
          routeAgentBotId: bot,
          routeObserved: true,
        });
        await handler(jobFor({ deliveryRowId: String(rowId) }), appDb);
        const lines = await deliveryLines(conv.id);
        expect(lines.map((l) => [l.level, l.agentId])).toEqual([
          ["warn", agent],
        ]);
      }
    });

    // Chatwoot's delivery id is unique per instance only: a loss on another instance with the same id
    // is its own loss, and the line already written for the first must not stand in for it.
    test("two instances' deliveries sharing an id each get their own unanswered line", async () => {
      const other = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 72,
        baseUrl: "https://chat.recover-other.example",
        adminToken: encryptJson("ADMIN"),
      });
      const rows = [];
      for (const [inst, convId] of [
        [instanceId, 18938],
        [other.id, 18939],
      ] as const) {
        rows.push(
          (
            await suDb.chatwootWebhookDelivery.create({
              data: {
                tenantId,
                chatwootInstanceId: inst,
                deliveryId: `shared-${process.pid}`,
                event: "message_created",
                status: "DEAD",
                receivedAt: new Date(Date.now() - 60 * 60 * 1000),
                attempts: MAX_RECOVERY_ATTEMPTS,
                conversationId: convId,
                inboundMessageId: convId + 1000,
              },
              select: { id: true },
            })
          ).id,
        );
      }
      try {
        for (const rowId of rows)
          await announceUnanswered(tenantId, rowId, appDb);
        // flowlog-scope: tenant-wide. The lines name their ledger rows, whose ids are this test's alone.
        const lines = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: {
            tenantId,
            stage: "delivery",
            OR: rows.map((id) => ({
              detail: { path: ["deliveryRowId"], equals: String(id) },
            })),
          },
          select: { level: true },
        });
        expect(lines.map((l) => l.level)).toEqual(["error", "error"]);
      } finally {
        await suDb.chatwootWebhookDelivery.deleteMany({
          where: { id: { in: rows } },
        });
        await suDb.chatwootInstance.delete({ where: { id: other.id } });
      }
    });

    // A last attempt past its deadline is dead-lettered while the row is still PROCESSING, so the hook
    // finds nothing to announce; the attempt that finishes afterwards with the row back on DEAD is the
    // only one left to say it. Not while the claim is still live: then the retry decides.
    test("a retrying outcome the scheduler already gave up on says the message went unanswered", async () => {
      for (const [convId, messageId, status, expected] of [
        [18940, 19450, "DEAD", [["error", "unanswered"]]],
        [18941, 19451, "CLAIMED", []],
      ] as const) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
        });
        const job = await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(rowId),
            status,
            runAt: new Date(),
            payload: { deliveryRowId: String(rowId) },
          },
          select: { id: true, claimSeq: true },
        });
        try {
          const result = await runRecoveryJob(
            {
              id: job.id,
              tenantId,
              kind: "DELIVERY_RECOVERY",
              payload: { deliveryRowId: String(rowId) },
              attempts: 4,
              claimSeq: job.claimSeq,
            },
            appDb,
            depsWith(stubChatwoot({ throwOnRead: true })),
          );
          expect(result.outcome).toBe("fail");
          const lines = await deliveryLines(conv.id);
          expect(
            lines.map((l) => [
              l.level,
              (l.detail as Record<string, unknown> | null)?.outcome,
            ]),
          ).toEqual(expected.map((e) => [...e]));
        } finally {
          await suDb.schedulerJob.delete({ where: { id: job.id } });
        }
      }
    });

    // The same for an attempt whose delivery path threw: the error fails the job, and when the
    // scheduler already gave up on this claim nothing else is left to say the message went unanswered.
    test("a failure after the claim the scheduler already gave up on says the message went unanswered", async () => {
      for (const [convId, messageId, status, expected] of [
        [18950, 19460, "DEAD", [["error", "unanswered"]]],
        [18951, 19461, "CLAIMED", []],
      ] as const) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
        });
        const job = await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(rowId),
            status,
            runAt: new Date(),
            payload: { deliveryRowId: String(rowId) },
          },
          select: { id: true, claimSeq: true },
        });
        const path = spyOn(
          webhookModule,
          "processChatwootDelivery",
        ).mockRejectedValueOnce(new Error("trigger refused the insert"));
        try {
          await expect(
            runRecoveryJob(
              {
                id: job.id,
                tenantId,
                kind: "DELIVERY_RECOVERY",
                payload: { deliveryRowId: String(rowId) },
                attempts: 4,
                claimSeq: job.claimSeq,
              },
              appDb,
              depsWith(
                stubChatwoot({
                  page: pageWith([{ id: messageId, content: "oi" }]),
                }),
              ),
            ),
          ).rejects.toThrow("trigger refused the insert");
          const lines = await deliveryLines(conv.id);
          expect(
            lines.map((l) => [
              l.level,
              (l.detail as Record<string, unknown> | null)?.outcome,
            ]),
          ).toEqual(expected.map((e) => [...e]));
        } finally {
          path.mockRestore();
          await suDb.schedulerJob.delete({ where: { id: job.id } });
        }
      }
    });

    test("a database lost after a claim the scheduler already gave up on still says the message went unanswered", async () => {
      for (const [convId, messageId, status, expected] of [
        [18952, 19462, "DEAD", [["error", "unanswered"]]],
        [18953, 19463, "CLAIMED", []],
      ] as const) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
        });
        const job = await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(rowId),
            status,
            runAt: new Date(),
            payload: { deliveryRowId: String(rowId) },
          },
          select: { id: true, claimSeq: true },
        });
        const path = spyOn(
          webhookModule,
          "processChatwootDelivery",
        ).mockRejectedValueOnce(
          Object.assign(new Error("Server has closed the connection."), {
            code: "P1017",
          }),
        );
        try {
          const result = await runRecoveryJob(
            {
              id: job.id,
              tenantId,
              kind: "DELIVERY_RECOVERY",
              payload: { deliveryRowId: String(rowId) },
              attempts: 4,
              claimSeq: job.claimSeq,
            },
            appDb,
            depsWith(
              stubChatwoot({
                page: pageWith([{ id: messageId, content: "oi" }]),
              }),
            ),
          );
          expect(result.outcome).toBe("reschedule");
          const lines = await deliveryLines(conv.id);
          expect(
            lines.map((l) => [
              l.level,
              (l.detail as Record<string, unknown> | null)?.outcome,
            ]),
          ).toEqual(expected.map((e) => [...e]));
        } finally {
          path.mockRestore();
          await suDb.schedulerJob.delete({ where: { id: job.id } });
        }
      }
    });

    // A late attempt and the dead-letter hook can announce the same delivery at once; the check and
    // the write run under one lock, so the line still comes out once.
    test("concurrent announcements of one delivery write one line", async () => {
      const convId = 18942;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 19452,
      });
      await Promise.all(
        Array.from({ length: 16 }, () =>
          announceUnanswered(tenantId, rowId, appDb),
        ),
      );
      expect((await deliveryLines(conv.id)).map((l) => l.level)).toEqual([
        "error",
      ]);
    });

    // A row stays DEAD while its conversation moves on: a later turn retires only the rows it ran
    // over, and a re-engage or a person replying retires none. So "unanswered" is asked of the
    // conversation, live, before it is said: answered or resolved after the message is `superseded`,
    // at `info`, and pages nobody.
    describe("a conversation that moved on is not reported unanswered", () => {
      type After = {
        id: number;
        type: 0 | 1 | 2 | 3;
        private?: boolean;
        sender?: "contact" | "user" | "agent_bot" | null;
        // A person answering on the phone paired to the inbox: the fork stores the echo sender-less
        // and names them here.
        externalSender?: string;
        reaction?: boolean;
        imported?: boolean;
        // The channel refused it, or this platform posted it under a user sender.
        refused?: boolean;
        platformSent?: boolean;
        // Which bot or person, by Chatwoot id. Defaults to one that is not our bot (AGENT_BOT_ID).
        senderId?: number;
      };
      function afterPage(rows: After[]) {
        return {
          payload: rows.map((m) => ({
            id: m.id,
            content: "texto",
            message_type: m.type,
            private: m.private === true,
            inbox_id: CHATWOOT_INBOX_ID,
            created_at: SENT_AT,
            sender:
              m.sender === null || m.sender === undefined
                ? null
                : { id: m.senderId ?? 41, name: "x", type: m.sender },
            attachments: [],
            content_attributes: {
              ...(m.externalSender
                ? { external_sender_name: m.externalSender }
                : {}),
              ...(m.reaction ? { is_reaction: true } : {}),
              ...(m.imported ? { imported: true } : {}),
              ...(m.refused
                ? { external_error: "Message failed to send" }
                : {}),
              ...(m.platformSent ? { [CHATWOOT_PLATFORM_SENT_KEY]: true } : {}),
            },
          })),
        };
      }
      // Spent on arrival, so the recovery itself refuses before any network and the only Chatwoot
      // read is the one this asks about.
      async function endedRow(
        convId: number,
        messageId: number,
        over: { routeObserved?: boolean; routeAgentBotId?: number } = {},
      ) {
        const conv = await seedConversation(convId);
        const rowId = await seedDeadDelivery({
          conversationId: convId,
          inboundMessageId: messageId,
          attempts: MAX_RECOVERY_ATTEMPTS,
          ...over,
        });
        return { conv, rowId };
      }
      const outcomes = async (convDbId: bigint) =>
        (await deliveryLines(convDbId)).map((l) => [
          l.level,
          (l.detail as Record<string, unknown> | null)?.outcome,
          (l.detail as Record<string, unknown> | null)?.supersededBy,
        ]);

      test("a reply after the message, from a person or another bot, supersedes it", async () => {
        for (const [convId, messageId, reply] of [
          [28950, 29950, { sender: "agent_bot" }],
          [28951, 29951, { sender: "user" }],
        ] as const) {
          const { conv, rowId } = await endedRow(convId, messageId);
          const stub = stubChatwoot({
            caughtUp: afterPage([{ id: messageId + 3, type: 1, ...reply }]),
          });
          const result = await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            depsWith(stub),
          );
          expect(result.outcome).toBe("done");
          expect(await outcomes(conv.id)).toEqual([
            ["info", "superseded", "answered"],
          ]);
        }
      });

      test("a resolved conversation supersedes it, with the customer's message last", async () => {
        const { conv, rowId } = await endedRow(28952, 29952);
        const stub = stubChatwoot({
          conv: { status: "resolved" },
          caughtUp: afterPage([]),
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["info", "superseded", "resolved"],
        ]);
      });

      // What does NOT answer: a note, an activity, and Chatwoot's own sender-less outgoing (an away
      // message, an automation, a survey). The customer is still waiting, and the page stays.
      test("a note, an activity or a sender-less outgoing after it leaves it unanswered", async () => {
        const { conv, rowId } = await endedRow(28953, 29953);
        const stub = stubChatwoot({
          caughtUp: afterPage([
            { id: 29954, type: 1, private: true, sender: "user" },
            { id: 29955, type: 2 },
            { id: 29956, type: 1, sender: null },
          ]),
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
        expect(await ledger(rowId)).toMatchObject({ status: "DEAD" });
      });

      // Nor does a person's reply the channel refused, which reached nobody, or a message this
      // platform posted under a user sender (a case opening): the same rows a claimed stand-down
      // does not count as a person's answer.
      test("a refused reply or a platform post after it leaves it unanswered", async () => {
        for (const [convId, messageId, row] of [
          [28990, 29991, { refused: true }],
          [28991, 29995, { platformSent: true }],
        ] as const) {
          const { conv, rowId } = await endedRow(convId, messageId);
          const stub = stubChatwoot({
            caughtUp: afterPage([
              { id: messageId + 3, type: 1, sender: "user", ...row },
            ]),
          });
          await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            depsWith(stub),
          );
          expect(await outcomes(conv.id)).toEqual([
            ["error", "unanswered", undefined],
          ]);
        }
      });

      test("an observer's lost memory on a conversation that moved on is superseded too", async () => {
        const { conv, rowId } = await endedRow(28957, 29957, {
          routeObserved: true,
        });
        const stub = stubChatwoot({
          caughtUp: afterPage([{ id: 29958, type: 1, sender: "user" }]),
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["info", "superseded", "answered"],
        ]);
      });

      // On a provider that reserves echo ids, the paired phone's marker is a person answering.
      test("a reply typed on the paired phone supersedes it where the provider reserves echo ids", async () => {
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { provider: "baileys" },
        });
        try {
          const { conv, rowId } = await endedRow(28975, 29975);
          await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            depsWith(
              stubChatwoot({
                caughtUp: afterPage([
                  {
                    id: 29976,
                    type: 1,
                    sender: null,
                    externalSender: "WhatsApp",
                  },
                ]),
              }),
            ),
          );
          expect(await outcomes(conv.id)).toEqual([
            ["info", "superseded", "answered"],
          ]);
        } finally {
          await suDb.inbox.update({
            where: { id: inboxDbId },
            data: { provider: null },
          });
        }
      });

      // A template a person sends is an answer; an emoji reaction and an imported row are not, though
      // both are public outgoing rows with ids above the message.
      test("a template answers it; a reaction or an imported row does not", async () => {
        const { conv: answered, rowId: a } = await endedRow(28964, 29964);
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(a) }),
          appDb,
          depsWith(
            stubChatwoot({
              caughtUp: afterPage([{ id: 29965, type: 3, sender: "user" }]),
            }),
          ),
        );
        expect(await outcomes(answered.id)).toEqual([
          ["info", "superseded", "answered"],
        ]);
        const { conv: notAnswered, rowId: b } = await endedRow(28966, 29966);
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(b) }),
          appDb,
          depsWith(
            stubChatwoot({
              caughtUp: afterPage([
                { id: 29967, type: 1, sender: "user", reaction: true },
                { id: 29968, type: 1, sender: "user", imported: true },
              ]),
            }),
          ),
        );
        expect(await outcomes(notAnswered.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
      });

      // The catch-up read stops at a hundred rows, so a reply behind a full page of customer
      // messages is on the next one.
      test("a reply past a full catch-up page still supersedes it", async () => {
        const { conv, rowId } = await endedRow(28969, 29969);
        const stub = stubChatwoot({});
        const inner = stub.makeClient;
        const cursors: number[] = [];
        const deps = {
          ...depsWith(stub),
          makeClient: async (...a: Parameters<Stub["makeClient"]>) => {
            const client = await inner(...a);
            return {
              ...client,
              getMessages: async (_c: number, o?: { after?: number }) => {
                cursors.push(o?.after ?? -1);
                if (o?.after === 29969)
                  return afterPage(
                    Array.from({ length: 100 }, (_, i) => ({
                      id: 30000 + i,
                      type: 0 as const,
                      sender: "contact" as const,
                    })),
                  );
                return afterPage([{ id: 30200, type: 1, sender: "user" }]);
              },
            } as unknown as ChatwootClient;
          },
        };
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          deps,
        );
        expect(cursors).toEqual([29969, 30099]);
        expect(await outcomes(conv.id)).toEqual([
          ["info", "superseded", "answered"],
        ]);
      });

      // Our bot's later reply answers only what its turn took, and an orphan the turn left out looks
      // the same from here; so does the paired phone's marker on a provider that does not reserve
      // echo ids (our own send's echo). And where the mirror cannot say which bot is ours, no bot
      // reply counts. Each stays unanswered.
      test("our bot's reply, an untrusted phone echo, or a bot on an unmirrored conversation does not supersede it", async () => {
        const { conv: ours, rowId: a } = await endedRow(28970, 29970);
        const { conv: echo, rowId: b } = await endedRow(28971, 29972);
        for (const [rowId, reply] of [
          [a, { sender: "agent_bot" as const, senderId: AGENT_BOT_ID }],
          [b, { sender: null, externalSender: "WhatsApp" }],
        ] as const) {
          await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            depsWith(
              stubChatwoot({
                caughtUp: afterPage([{ id: 29990, type: 1, ...reply }]),
              }),
            ),
          );
        }
        for (const conv of [ours, echo])
          expect(await outcomes(conv.id)).toEqual([
            ["error", "unanswered", undefined],
          ]);
        // Unmirrored: no conversation row, so the line names none; read it by the ledger row.
        const unmirrored = await seedDeadDelivery({
          conversationId: 28973,
          inboundMessageId: 29973,
          attempts: MAX_RECOVERY_ATTEMPTS,
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(unmirrored) }),
          appDb,
          depsWith(
            stubChatwoot({
              caughtUp: afterPage([
                { id: 29974, type: 1, sender: "agent_bot" },
              ]),
            }),
          ),
        );
        // flowlog-scope: tenant-wide. The line names its ledger row, whose id is this test's alone.
        const lines = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: {
            tenantId,
            stage: "delivery",
            detail: { path: ["deliveryRowId"], equals: String(unmirrored) },
          },
          select: { level: true, detail: true },
        });
        expect(
          lines.map((l) => [
            l.level,
            (l.detail as Record<string, unknown> | null)?.outcome,
          ]),
        ).toEqual([["error", "unanswered"]]);
      });

      // A reply from BEFORE the message answered something else. A read that ignored `after` and
      // handed back the newest page would carry it, and it must not count.
      test("a reply older than the message does not supersede it", async () => {
        const { conv, rowId } = await endedRow(28963, 29963);
        const stub = stubChatwoot({
          caughtUp: afterPage([
            { id: 29900, type: 1, sender: "user" },
            { id: 29963, type: 0, sender: "contact" },
          ]),
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stub),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
      });

      // An account it cannot read decides nothing, so the line is the one it always was.
      test("a conversation it cannot read is still reported unanswered", async () => {
        const { conv, rowId } = await endedRow(28959, 29959);
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(stubChatwoot({ throwOnRead: true })),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
      });

      // The bot the delivery arrived on is ours even after the inbox moved to another bot: its later
      // reply answers what its turn took, not the stranded message.
      test("the delivery's own route bot does not answer after the inbox was rebound", async () => {
        const { conv, rowId } = await endedRow(28979, 29984, {
          routeAgentBotId: 12,
        });
        await runRecoveryJob(
          jobFor({ deliveryRowId: String(rowId) }),
          appDb,
          depsWith(
            stubChatwoot({
              caughtUp: afterPage([
                { id: 29985, type: 1, sender: "agent_bot", senderId: 12 },
              ]),
            }),
          ),
        );
        expect(await outcomes(conv.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
      });

      // An inbox with no agent bound (monitoring only, or unbound since) still knows its provider:
      // the paired phone answers there, while no bot reply can be told from ours.
      test("the provider stands without a bound agent, and bots still do not answer", async () => {
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { provider: "baileys", agentId: null },
        });
        try {
          for (const [convId, messageId, reply, outcome] of [
            [28976, 29977, { externalSender: "WhatsApp" }, "superseded"],
            [28977, 29980, { sender: "agent_bot", senderId: 77 }, "unanswered"],
          ] as const) {
            const { conv, rowId } = await endedRow(convId, messageId);
            await runRecoveryJob(
              jobFor({ deliveryRowId: String(rowId) }),
              appDb,
              depsWith(
                stubChatwoot({
                  caughtUp: afterPage([
                    { id: messageId + 1, type: 1, sender: null, ...reply },
                  ]),
                }),
              ),
            );
            expect((await outcomes(conv.id)).map((o) => o[1])).toEqual([
              outcome,
            ]);
          }
        } finally {
          await suDb.inbox.update({
            where: { id: inboxDbId },
            data: { provider: null, agentId: agentDbId },
          });
        }
      });

      // The dead-letter hooks run one after another on the scheduler's tick, before it claims
      // anything and with no deadline, so the hook's line is written without reading the account.
      test("the dead-letter hook does not read the conversation", async () => {
        const { conv, rowId } = await endedRow(28978, 29982);
        const hook = getDeadLetterHandler("DELIVERY_RECOVERY");
        if (!hook)
          throw new Error("the recovery's dead-letter hook is not registered");
        const job = await suDb.schedulerJob.create({
          data: {
            tenantId,
            kind: "DELIVERY_RECOVERY",
            dedupeKey: deliveryRecoveryDedupeKey(rowId),
            status: "DEAD",
            runAt: new Date(),
            payload: { deliveryRowId: String(rowId) },
          },
          select: { id: true, claimSeq: true, dedupeKey: true },
        });
        const realFetch = globalThis.fetch;
        const privateBefore = config.ssrf.allowPrivateTargets;
        const asked: string[] = [];
        config.ssrf.allowPrivateTargets = true;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          asked.push(String(input));
          return Response.json({ id: 28978, status: "resolved", payload: [] });
        }) as typeof globalThis.fetch;
        try {
          await hook(
            {
              id: job.id,
              tenantId,
              kind: "DELIVERY_RECOVERY",
              payload: { deliveryRowId: String(rowId) },
              dedupeKey: job.dedupeKey,
              attempts: 5,
              claimSeq: job.claimSeq,
            },
            "recovery: the Chatwoot account could not be read",
            appDb,
          );
        } finally {
          globalThis.fetch = realFetch;
          config.ssrf.allowPrivateTargets = privateBefore;
          await suDb.schedulerJob.delete({ where: { id: job.id } });
        }
        expect(asked).toEqual([]);
        expect(await outcomes(conv.id)).toEqual([
          ["error", "unanswered", undefined],
        ]);
      });

      // Once per row across the outcomes: a re-run, and the dead-letter hook (which builds its own
      // client and here cannot read the account), find the row decided and add nothing.
      test("a superseded row stays decided through a re-run and its dead letter", async () => {
        const { conv, rowId } = await endedRow(28960, 29960);
        const stub = stubChatwoot({
          caughtUp: afterPage([{ id: 29961, type: 1, sender: "user" }]),
        });
        for (let run = 0; run < 2; run++)
          await runRecoveryJob(
            jobFor({ deliveryRowId: String(rowId) }),
            appDb,
            depsWith(stub),
          );
        await announceUnanswered(tenantId, rowId, appDb);
        expect(await outcomes(conv.id)).toEqual([
          ["info", "superseded", "answered"],
        ]);
      });
    });

    test("a recovery that is still coming, or a row someone else took, writes no unanswered line", async () => {
      const convId = 18932;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9442,
      });
      const { deliveryId } =
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: rowId },
          select: { deliveryId: true },
        });
      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      // Busy: rescheduled, the loss is not decided.
      markTurnInFlight(threadOf(convId));
      try {
        await handler(jobFor({ deliveryRowId: String(rowId) }), appDb);
      } finally {
        clearTurnInFlight(threadOf(convId));
      }
      // Taken by something else: no longer DEAD.
      await suDb.chatwootWebhookDelivery.update({
        where: { id: rowId },
        data: { status: "PROCESSED" },
      });
      await handler(jobFor({ deliveryRowId: String(rowId) }), appDb);
      // flowlog-scope: tenant-wide. The line has no turn of its own to read by; it names its delivery,
      // whose id is this test's alone, and the subject is how many lines that delivery got.
      const lines = await flowLogRows(suDb, {
        orderBy: { id: "asc" },
        where: {
          tenantId,
          stage: "delivery",
          detail: { path: ["deliveryId"], equals: deliveryId },
        },
        select: { id: true },
      });
      expect(lines).toEqual([]);
    });

    test("a row id that is not plainly decimal names no row at all", async () => {
      // `BigInt` accepts more spellings than `String(bigint)` ever produces — "0x10" is sixteen,
      // " 12 " is twelve, "" is zero — so a lenient parse turns a malformed payload into a
      // RECOVERY OF A DIFFERENT ROW rather than into a refusal. The refusal is what is asserted:
      // the real row keeps its budget and nothing was attempted on it.
      const convId = 8922;
      await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 9423,
      });

      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      const result = await handler(
        jobFor({ deliveryRowId: `0x${rowId.toString(16)}` }),
        appDb,
      );

      expect(result.outcome).toBe("done");
      expect(await ledger(rowId)).toEqual({ status: "DEAD", attempts: 0 });
    });

    test("a job naming no row completes instead of retrying five times", async () => {
      // No attempt can produce a row id the payload does not carry, and failing would spend five
      // attempts and then announce a lost message this job never identified.
      const handler = getJobHandler("DELIVERY_RECOVERY");
      if (!handler) throw new Error("the recovery handler is not registered");
      for (const payload of [
        {},
        { deliveryRowId: 42 },
        { deliveryRowId: "x" },
      ]) {
        expect((await handler(jobFor(payload), appDb)).outcome).toBe("done");
      }
    });

    // A recovery that DIES never reached the line its ending would have written (an account it could
    // not read on every attempt), and the sweep's line was `info`. The death is announced like every
    // kind's, at `warn`, and the delivery's own line says the customer went unanswered, once, and
    // only while the death is this claim's and the row is still DEAD.
    test("its death says the message went unanswered, through the delivery's own line", async () => {
      const convId = 18933;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 19443,
      });
      const job = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
          status: "DEAD",
          runAt: new Date(),
          payload: { deliveryRowId: String(rowId) },
        },
        select: { id: true, claimSeq: true, dedupeKey: true },
      });
      const hook = getDeadLetterHandler("DELIVERY_RECOVERY");
      if (!hook)
        throw new Error("the recovery's dead-letter hook is not registered");
      const claimed: ClaimedJob = {
        id: job.id,
        tenantId,
        kind: "DELIVERY_RECOVERY",
        payload: { deliveryRowId: String(rowId) },
        dedupeKey: job.dedupeKey,
        attempts: 5,
        claimSeq: job.claimSeq,
      };
      try {
        await hook(
          claimed,
          "recovery: the Chatwoot account could not be read",
          appDb,
        );
        // The same death announced again (a second reaper) writes nothing more.
        await hook(
          claimed,
          "recovery: the Chatwoot account could not be read",
          appDb,
        );
        const lines = await deliveryLines(conv.id);
        expect(
          lines.map((l) => [
            l.level,
            (l.detail as Record<string, unknown> | null)?.outcome,
          ]),
        ).toEqual([["error", "unanswered"]]);
        // flowlog-scope: tenant-wide. The dead letter names its job, whose id is this test's alone.
        const deaths = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: {
            tenantId,
            stage: "dead_letter",
            detail: { path: ["jobId"], equals: String(job.id) },
          },
          select: { level: true },
        });
        expect(deaths.map((d) => d.level)).toEqual([
          JOB_DEATH_LEVEL.DELIVERY_RECOVERY,
        ]);
        expect(JOB_DEATH_LEVEL.DELIVERY_RECOVERY).toBe("warn");
      } finally {
        await suDb.schedulerJob.delete({ where: { id: job.id } });
      }
    });

    test("a death that was re-armed, or of a row someone else took, says nothing", async () => {
      const convId = 18934;
      const conv = await seedConversation(convId);
      const rowId = await seedDeadDelivery({
        conversationId: convId,
        inboundMessageId: 19444,
      });
      const hook = getDeadLetterHandler("DELIVERY_RECOVERY");
      if (!hook)
        throw new Error("the recovery's dead-letter hook is not registered");
      // Re-armed: the row is PENDING again, so no death is owed.
      const rearmed = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
          status: "PENDING",
          runAt: new Date(),
          payload: { deliveryRowId: String(rowId) },
        },
        select: { id: true, claimSeq: true },
      });
      try {
        await hook(
          {
            id: rearmed.id,
            tenantId,
            kind: "DELIVERY_RECOVERY",
            payload: { deliveryRowId: String(rowId) },
            attempts: 5,
            claimSeq: rearmed.claimSeq,
          },
          "x",
          appDb,
        );
        // A real death, but the delivery is no longer DEAD.
        await suDb.schedulerJob.update({
          where: { id: rearmed.id },
          data: { status: "DEAD" },
        });
        await suDb.chatwootWebhookDelivery.update({
          where: { id: rowId },
          data: { status: "PROCESSED" },
        });
        await hook(
          {
            id: rearmed.id,
            tenantId,
            kind: "DELIVERY_RECOVERY",
            payload: { deliveryRowId: String(rowId) },
            attempts: 5,
            claimSeq: rearmed.claimSeq,
          },
          "x",
          appDb,
        );
        expect(await deliveryLines(conv.id)).toEqual([]);
      } finally {
        await suDb.schedulerJob.delete({ where: { id: rearmed.id } });
      }
    });
  });

  test("a second recovery of the same row answers once", async () => {
    // Two passes overlapping is the ordinary case for a worklist, and the customer must not be
    // answered twice. The claim is the single statement that decides it.
    const convId = 8912;
    const messageId = 9412;
    await seedConversation(convId);
    const rowId = await seedDeadDelivery({
      conversationId: convId,
      inboundMessageId: messageId,
    });
    const stub = stubChatwoot({
      page: pageWith([{ id: messageId, content: "oi?" }]),
    });

    const first = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });
    const second = await recoverStrandedDelivery({
      tenantId,
      deliveryRowId: rowId,
      base: appDb,
      deps: depsWith(stub),
    });

    expect(first).toBe("recovered");
    // Not "recovered", and not a retry either: the row is PROCESSED now, and the second pass is
    // looking at a delivery that is no longer stranded.
    expect(second).toBe("superseded");
    expect(stub.sent).toEqual([[convId, REPLY]]);
    expect(await ledger(rowId)).toEqual({ status: "PROCESSED", attempts: 1 });
  });
});
