import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import {
  armIngest,
  fallbackHandler,
  ingestFallbackKey,
  ingestHandler,
} from "@/graph/ingest-job";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { LEDGER_READ_HORIZON_MS } from "@/modules/chatwoot/ledger-retention";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import {
  fillLedgerTranscribedMessage,
  processChatwootDelivery,
  recordAndProcessChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// Some transports emit `message_created` with no attachment and hang the voice note on a
// `message_updated` a moment later. The receiver analyses that update (`hasPendingInboundMediaUpdate`
// sends it to the eager pass), and it has to ingest it too: ingestion keyed on `isNewIncomingMessage`
// skips an update, the creation had nothing renderable, and the paid transcription would reach no
// memory. Offline by construction: the transcription rides on the ATTACHMENT, which `runEagerMedia`
// reuses verbatim ("never re-transcribe"), so no provider is reached and no model is asked for.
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

const CHATWOOT_INBOX_ID = 4711;
const CONV_ID = 9741;
const AGENT_BOT_ID = 78;
const TRANSCRIPTION = "quero remarcar meu ingresso para sábado";
// An inbox NO responder answers, watched by a monitoring agent: the shape where the append is not a
// supplement to a turn's memory, it is the only memory there will ever be.
const WATCHED_INBOX_ID = 4712;
const WATCHED_CONV_ID = 9742;
const OBSERVER_BOT_ID = 79;
// An inbox with BOTH: a responder of ours and the same watcher beside it. The shape where the
// observer must NOT remember on its own, because the responder's own delivery of the same message
// already did.
const BOTH_INBOX_ID = 4713;
const BOTH_CONV_ID = 9743;
// The same inbox, on a conversation the bot may act on: `pending` and unassigned. `act` is read from
// the MIRROR's status (`mirror.status ?? n.status`), so the payload alone cannot produce it.
const BOT_OWNED_CONV_ID = 9744;
const RESPONDER_BOT_ID = 80;

let tenantId: bigint;
let instanceId: bigint;
let agentId: bigint;
let inboxDbId: bigint;
let watchedInboxDbId: bigint;
let bothInboxDbId: bigint;

// A conversation a HUMAN owns: the bot does not handle it (`!act`), which is the branch continuous
// ingestion exists for — nothing else will ever fold this message in.
function lateAudio(
  messageId: number,
  opts: {
    transcribed: boolean;
    // The words the update carries, when not the default transcription.
    transcript?: string;
    // Another attachment riding on the same update.
    extra?: Record<string, unknown>;
    content?: string;
    conversationId?: number;
    chatwootInboxId?: number;
    // NOTE: The conversation is the bot's and nobody has taken it: `act` is true, on an update too.
    ownedByBot?: boolean;
    createdAt?: Date;
    // The creation of the same message, where the update is the default.
    created?: boolean;
  },
) {
  const convId =
    opts.conversationId ?? (opts.ownedByBot ? BOT_OWNED_CONV_ID : CONV_ID);
  return normalizeChatwootEvent({
    event: opts.created ? "message_created" : "message_updated",
    id: messageId,
    content: opts.content ?? "",
    message_type: "incoming",
    private: false,
    ...(opts.createdAt ? { created_at: opts.createdAt.toISOString() } : {}),
    attachments: [
      {
        id: 90 + messageId,
        file_type: "audio",
        data_url: "https://chat.late.example/audio.ogg",
        ...(opts.transcribed
          ? { transcribed_text: opts.transcript ?? TRANSCRIPTION }
          : {}),
      },
      ...(opts.extra ? [opts.extra] : []),
    ],
    conversation: {
      id: convId,
      inbox_id: opts.chatwootInboxId ?? CHATWOOT_INBOX_ID,
      // `shouldBotHandle` needs BOTH: pending, and nobody else holding it. The default is the shape
      // every other case here uses — a colleague owns the conversation, so `act` is false.
      status: opts.ownedByBot ? "pending" : "open",
      contact_inbox: { id: 70_000 + convId },
      meta: {
        ...(opts.ownedByBot
          ? { assignee_type: "agent_bot" }
          : {
              assignee_type: "user",
              assignee: { id: 5, name: "Atendente humana" },
            }),
        sender: { id: 21, name: "Cliente" },
      },
      channel: "Channel::Api",
      last_activity_at: Math.floor(Date.now() / 1000),
    },
  });
}

// A client whose scheduler writes for an ingestion all throw: the transient failure the arm is
// retried against, driven to the end of its retries.
function failingIngest(onArm: () => Promise<void> = async () => {}) {
  return appDb.$extends({
    query: {
      schedulerJob: {
        async $allOperations({ args, query }) {
          const shape = JSON.stringify(args, (_k, v) =>
            typeof v === "bigint" ? String(v) : v,
          );
          if (shape.includes("INGEST_MESSAGE")) {
            await onArm();
            throw new Error("injected: scheduler unavailable");
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}

async function newDeliveryRow() {
  const row = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `late-media-${process.pid}-${crypto.randomUUID()}`,
      event: "message_updated",
      status: "PENDING",
    },
    select: { id: true },
  });
  return row.id;
}

async function deliver(
  n: NonNullable<ReturnType<typeof lateAudio>>,
  agentBotId = AGENT_BOT_ID,
  base: PrismaClient = appDb,
  // Created by the caller when it needs the id even if the delivery throws.
  deliveryRowId?: bigint,
) {
  const rowId = deliveryRowId ?? (await newDeliveryRow());
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: rowId,
    agentBotId,
    normalized: n,
    base,
    deps: {
      sleep: async () => {},
      makeClient: (async () =>
        ({
          downloadAttachment: async () => {
            throw new Error(
              "the audio must not be downloaded: it is already transcribed",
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
  return rowId;
}

// The creation's own row for `messageId`, already settled with the word a turn (or a gate) gave it.
// PROCESSED, because that is what `retireCoveredDeliveries` leaves behind, and the column is the
// only thing the reader asks about.
// The creation's own row for `messageId`, already settled. The two facts are separate on purpose:
// `answered` is whether a reply reached the customer, `covered` is whether a turn folded the message
// into the thread, and an `empty` turn is the shape where they disagree.
async function settledSibling(
  messageId: number,
  answered: boolean,
  conversationId: number = CONV_ID,
  covered: boolean = answered,
): Promise<bigint> {
  const row = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `late-media-sib-${process.pid}-${crypto.randomUUID()}`,
      event: "message_created",
      status: "PROCESSED",
      conversationId,
      inboundMessageId: messageId,
      turnCovered: covered,
    },
    select: { id: true },
  });
  return row.id;
}

const armedFor = async (messageId: number) =>
  (await ingestJobs()).filter(
    (j) => (j.payload as Record<string, unknown>).messageId === messageId,
  );

const ingestJobs = () =>
  suDb.schedulerJob.findMany({
    where: { tenantId, kind: "INGEST_MESSAGE" },
    select: { payload: true },
  });

describe.skipIf(!dbUp)("late media reaches memory", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Late", slug: `late-media-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 4,
      baseUrl: "https://chat.late.example",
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
        settings: {},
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
    const watcher = await suDb.agent.create({
      data: {
        tenantId,
        name: "Observadora",
        systemPrompt: "x",
        enabled: true,
        mode: "monitoring",
        settings: {},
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
        webhookRouteTokenHash: `late-media-obs-${process.pid}`,
        name: "Observadora",
      },
    });
    const watched = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: WATCHED_INBOX_ID,
        name: "Humanos",
      },
      select: { id: true },
    });
    watchedInboxDbId = watched.id;
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: watchedInboxDbId, agentId: watcher.id },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: watchedInboxDbId,
        chatwootConversationId: WATCHED_CONV_ID,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${WATCHED_CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    // The inbox with a responder AND a watcher. The binding is stamped NOW, which forces
    // `responderCoversMessage` past its clock shortcuts and onto the ledger: a binding older than the
    // event answers "covered" without looking, and the test would prove nothing about the sibling lookup.
    const responder = await suDb.agent.create({
      data: {
        tenantId,
        name: "Respondedora",
        systemPrompt: "x",
        enabled: true,
        mode: "production",
        settings: {},
      },
      select: { id: true },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: responder.id,
        chatwootAgentBotId: RESPONDER_BOT_ID,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `late-media-resp-${process.pid}`,
        name: "Respondedora",
      },
    });
    const both = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: BOTH_INBOX_ID,
        name: "WhatsApp vigiado",
        agentId: responder.id,
        responderBoundAt: new Date(),
      },
      select: { id: true },
    });
    bothInboxDbId = both.id;
    await suDb.inboxObserver.create({
      data: { tenantId, inboxId: bothInboxDbId, agentId: watcher.id },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: bothInboxDbId,
        chatwootConversationId: BOTH_CONV_ID,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${BOTH_CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inboxDbId,
        chatwootConversationId: CONV_ID,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inboxDbId,
        chatwootConversationId: BOT_OWNED_CONV_ID,
        status: "pending",
        threadId: `${tenantId}:${instanceId}:${BOT_OWNED_CONV_ID}`,
        lastEventAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
  });

  afterAll(async () => {
    if (!dbUp) return;
    if (tenantId) {
      for (const table of [
        "chatwoot_webhook_deliveries",
        "conversations",
        "inbox_observers",
        "chatwoot_agent_bots",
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

  test("a transcription that arrives on the update is folded into the thread", async () => {
    const n = lateAudio(6001, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const jobs = await ingestJobs();
    const mine = jobs.filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6001,
    );
    expect(mine).toHaveLength(1);
    const payload = mine[0]?.payload as Record<string, unknown> | undefined;
    expect(payload?.role).toBe("customer");
  });

  // The message reaches memory as the WORDS, not as the "not audible" marker the renderer writes for
  // an audio it cannot read — which is the whole point of waiting for the transcription.
  test("the thread gets the transcription, not the unreadable-audio marker", async () => {
    const n = lateAudio(6003, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const job = (await ingestJobs()).find(
      (j) => (j.payload as Record<string, unknown>).messageId === 6003,
    );
    if (!job) throw new Error("no ingest was armed");
    const row = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "INGEST_MESSAGE",
        payload: { path: ["messageId"], equals: 6003 },
      },
      select: { payloadSecret: true },
    });
    if (!row?.payloadSecret) throw new Error("the arm carried no text");
    expect(decryptJson<string>(row.payloadSecret)).toContain(TRANSCRIPTION);
  });

  // A SECOND delivery of the same message does not append twice: `armIngest` keys the job by
  // (thread, message) and re-arms the same work, which is what makes widening the runtime gate safe
  // for an event the fork re-fires.
  test("a re-delivered write-back arms the same work, not a second append", async () => {
    const first = lateAudio(6004, { transcribed: true });
    const again = lateAudio(6004, { transcribed: true });
    if (!first || !again)
      throw new Error("unreachable: the fixtures are valid");

    await deliver(first);
    await deliver(again);

    const mine = (await ingestJobs()).filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6004,
    );
    expect(mine).toHaveLength(1);
  });

  // NOTE: An inbox no responder of ours answers, watched by a monitoring agent: nothing reads the
  // contact-inbox thread there. The words live in Chatwoot, where the watcher's own tick reads them,
  // so the write-back arms no append and the delivery still settles.
  test("a watcher's conversation with no responder folds nothing in, and the delivery settles", async () => {
    const n = lateAudio(6005, {
      transcribed: true,
      conversationId: WATCHED_CONV_ID,
      chatwootInboxId: WATCHED_INBOX_ID,
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    const rowId = await deliver(n, OBSERVER_BOT_ID);

    const mine = (await ingestJobs()).filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6005,
    );
    expect(mine).toHaveLength(0);
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: rowId },
          select: { status: true },
        })
      ).status,
    ).toBe("PROCESSED");
  });

  // NOTE: THE OTHER HALF OF WIDENING THE GATE. On an inbox with a responder of ours, Chatwoot fans the same
  // message to both routes, and the responder's own delivery folds it into the shared memory. The
  // observer's copy must stand down, which means finding the responder's sibling row, possible only if
  // this update NAMES the message. With `message: null` the check would answer "not covered" without
  // looking, and the thread would gain a duplicate the ingest dedup window cannot see (it is written by
  // the ingest job alone, so a message a TURN handled is never in it).
  test("beside a responder that already has the message, the watcher stands down", async () => {
    const n = lateAudio(6006, {
      transcribed: true,
      conversationId: BOTH_CONV_ID,
      chatwootInboxId: BOTH_INBOX_ID,
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    // The responder's own delivery of the same message, as the receiver records it. Unclaimed, which
    // is a row whose work is still ahead of it — the sibling shape `responderCoversMessage` counts.
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `late-media-sibling-${process.pid}-${crypto.randomUUID()}`,
        event: "message_created",
        status: "PENDING",
        conversationId: BOTH_CONV_ID,
        inboundMessageId: 6006,
        routeAgentBotId: RESPONDER_BOT_ID,
      },
    });

    await deliver(n, OBSERVER_BOT_ID);

    const mine = (await ingestJobs()).filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6006,
    );
    expect(mine).toHaveLength(0);
  });

  // The control for the case above, and it is what proves the stand-down was a LOOKUP rather than
  // the whole path being off on this inbox: same inbox, same route, no sibling row — so no
  // responder delivery ever carried this message, and the watcher is the only memory it has.
  test("with no sibling delivery, the watcher beside a responder still remembers", async () => {
    const n = lateAudio(6007, {
      transcribed: true,
      conversationId: BOTH_CONV_ID,
      chatwootInboxId: BOTH_INBOX_ID,
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n, OBSERVER_BOT_ID);

    const mine = (await ingestJobs()).filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6007,
    );
    expect(mine).toHaveLength(1);
  });

  // NOTE: AND WHAT AN ENQUEUE THAT DOES NOT LAND MEANS. `observerHolds` is inbound-only (an update is not a
  // creation), so on its own it would settle this delivery PROCESSED whatever the arm answered, and a
  // scheduler blip would discard the transcription for good: the row terminal, and the row the only
  // thing that knew. Two assertions and they are the pair: the delivery must FAIL (the row stays
  // PROCESSING, which the sweep reads and replays) and nothing may be marked handled behind it.
  test("an arm that cannot be queued leaves the delivery for the sweep", async () => {
    const n = lateAudio(6010, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const before = (await ingestJobs()).length;

    // The row is created by the test, not by `deliver`, because the delivery is meant to throw and
    // the id has to outlive it — reading it back is the whole assertion.
    const rowId = await newDeliveryRow();
    await expect(
      deliver(n, AGENT_BOT_ID, failingIngest(), rowId),
    ).rejects.toThrow("could not be armed");

    expect((await ingestJobs()).length).toBe(before);
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: rowId },
      select: { status: true },
    });
    expect(row.status).toBe("PROCESSING");
  });

  // WHAT THE LEDGER KEEPS ABOUT IT, which is the difference between a process death here being
  // recoverable and being silent. A delivery that dies between the claim and the arm leaves a row
  // nothing reads unless the row NAMES the message: `classifyStrandedDelivery` closes every
  // `message_updated` as carrying nothing, so the sweep would file no line and arm no replay, and
  // the transcription — the only readable form this message ever takes on a route where no turn
  // runs — would be gone with nobody told.
  test("the ledger row for a transcribed update names the message", async () => {
    const n = lateAudio(6008, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const deliveryId = `late-media-ledger-${process.pid}-${crypto.randomUUID()}`;

    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: AGENT_BOT_ID,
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
          throw new Error("a late-media update must not run a turn");
        },
      },
    });

    const row = await suDb.chatwootWebhookDelivery.findFirst({
      where: { tenantId, deliveryId },
      select: { event: true, inboundMessageId: true, conversationId: true },
    });
    expect(row?.event).toBe("message_updated");
    expect(row?.inboundMessageId).toBe(6008);
    expect(row?.conversationId).toBe(CONV_ID);
  });

  // NOTE: ── WHAT A TURN DID WITH THE MESSAGE, AGAINST WHO OWNS THE CONVERSATION NOW ──
  //
  // Bot ownership read when the gate runs is, on an update, a reading taken after the decision it asks
  // about, and wrong in both directions. Both tests below plant the creation's own settled row (what
  // the ledger really holds) and deliver the write-back into an ownership that disagrees with it.

  // NOTE: THE DUPLICATE. The write-back lands once the conversation changed hands, so `act` is false and an
  // ownership reading says "no turn is coming", appending a second copy of what the turn already folded
  // in. The dedup window cannot catch it: that window is the ingest job's own, so an id a TURN handled
  // is never put in it.
  test("a message a turn answered is not folded in again when the bot no longer holds it", async () => {
    const messageId = 6101;
    await settledSibling(messageId, true);
    const n = lateAudio(messageId, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(messageId)).toHaveLength(0);
  });

  // NOTE: THE LOSS, and it is the half that costs data. A row stranded while a colleague held the
  // conversation is replayed once the bot has it back: an ownership reading (`act && !consumed`) says
  // "a turn will cover this", appends nothing, and closes the row as recovered with the words in
  // nobody's memory.
  test("a message deliberately silenced is folded in even when the bot holds the conversation now", async () => {
    const messageId = 6102;
    await settledSibling(messageId, false, BOT_OWNED_CONV_ID);
    const n = lateAudio(messageId, { transcribed: true, ownedByBot: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(messageId)).toHaveLength(1);
  });

  // NOTE: A TURN THAT RAN ON THE PLACEHOLDER DOES NOT HAVE THE WORDS. A voice note reaches the graph as a
  // placeholder until STT writes back, and a flush armed by an EARLIER message can invoke inside that
  // window (docs/stt.md, "Known limits"). Recorded as covered, that turn would suppress the ingest the
  // write-back exists to arm, and the transcription would reach nobody.
  test("a turn that ran before the transcription does not suppress the write-back", async () => {
    const messageId = 6106;
    // What the turn writes when it ran on the placeholder: it folded the message in, not the words.
    await settledSibling(messageId, false, CONV_ID, false);
    const n = lateAudio(messageId, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(messageId)).toHaveLength(1);
  });

  // NOTE: A TURN THAT RAN AND SAID NOTHING STILL HAS THE MESSAGE. `graph.invoke` persists the channel, so an
  // `empty` outcome leaves the customer's words in memory exactly as a posted one does, while the
  // SETTLEMENT calls it `consumed`, the same word a gate that took the message before any turn gets.
  // Read off the settlement, this would fold the message in a second time, past the dedup window (the
  // ingest job's own, so an id a turn handled is never in it).
  test("a turn that produced nothing still counts as having the message", async () => {
    const messageId = 6105;
    // What the direct path writes for `empty`: consumed to the sweep, covered to memory.
    await settledSibling(messageId, false, CONV_ID, true);
    const n = lateAudio(messageId, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(messageId)).toHaveLength(0);
  });

  // NOTE: AN `answered` IS NOT HIDDEN BY A LATER `consumed`. One message reaches several rows (the two bot
  // routes Chatwoot fans to, plus its own creation and update), and they do not all agree: an observer
  // settles its own row `consumed` because it answers nobody by design, and so does a route that stood
  // down for the bot holding the conversation. With the newest row deciding, that `false` landing
  // after the responder's `true` would hide it on nothing better than insertion order.
  test("a consumed sibling inserted after an answered one does not undo the answer", async () => {
    const messageId = 6104;
    await settledSibling(messageId, true);
    await settledSibling(messageId, false);
    const n = lateAudio(messageId, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(messageId)).toHaveLength(0);
  });

  // AND WITHOUT A ROW THAT CAN SAY, the ownership reading is what answers — the fallback the column
  // narrows rather than removes. Same event as the loss case above, minus the sibling.
  test("with no settled sibling the gate falls back to ownership", async () => {
    const n = lateAudio(6103, { transcribed: true, ownedByBot: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    expect(await armedFor(6103)).toHaveLength(0);
  });

  // The creation's rows of a message this old may be gone to the ledger's retention, and without them
  // the gate reads ownership: a colleague holds the conversation, so it would fold the words in again.
  test("a late transcription of a message older than the ledger keeps is not folded in", async () => {
    const old = lateAudio(6110, {
      transcribed: true,
      createdAt: new Date(Date.now() - LEDGER_READ_HORIZON_MS - 60_000),
    });
    const recent = lateAudio(6111, {
      transcribed: true,
      createdAt: new Date(Date.now() - LEDGER_READ_HORIZON_MS + 60_000 * 60),
    });
    if (!old || !recent)
      throw new Error("unreachable: the fixture is a valid event");

    await deliver(old);
    await deliver(recent);

    expect(await armedFor(6110)).toHaveLength(0);
    expect(await armedFor(6111)).toHaveLength(1);
  });

  // The update may be the only event that carries the note: a process death after the ack and before
  // the reading must leave a row the sweep reads as owed, so the message is named before the 200.
  test("an update bringing a voice note nobody read names its message on the ledger at receipt", async () => {
    const n = lateAudio(6015, { transcribed: false });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const deliveryId = `late-media-ledger-${process.pid}-${crypto.randomUUID()}`;

    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: AGENT_BOT_ID,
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
          throw new Error("a late-media update must not run a turn");
        },
      },
    });

    const row = await suDb.chatwootWebhookDelivery.findFirst({
      where: { tenantId, deliveryId },
      select: { inboundMessageId: true },
    });
    expect(row?.inboundMessageId).toBe(6015);
  });

  // The route closed the update with nothing in memory (no transcription here), so its row cannot say
  // it remembered: a watcher's fallback for the same update, which reads that row, still appends.
  test("an update its route closed without words does not retire a watcher's fallback", async () => {
    const messageId = 6016;
    const n = lateAudio(messageId, { transcribed: false });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const deliveryId = `late-media-ledger-${process.pid}-${crypto.randomUUID()}`;
    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: AGENT_BOT_ID,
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
          throw new Error("a late-media update must not run a turn");
        },
      },
    });
    expect(
      await suDb.chatwootWebhookDelivery.findFirst({
        where: { tenantId, deliveryId },
        select: { status: true, routeRemembers: true },
      }),
    ).toEqual({ status: "PROCESSED", routeRemembers: false });

    const watcherBot = 9_079;
    const contactInboxId = 70_000 + CONV_ID;
    const graphThreadId = contactInboxThreadId(
      tenantId,
      instanceId,
      contactInboxId,
    );
    await armIngest({
      tenantId,
      instanceId,
      conversationId: CONV_ID,
      contactInboxId,
      graphThreadId,
      messageId,
      text: "o que o vigia leu",
      role: "customer",
      agentId,
      compactionEnabled: false,
      fallbackAfterMs: 10 * 60_000,
      event: "message_updated",
      routes: { owner: AGENT_BOT_ID, watcher: watcherBot },
      base: appDb,
    });
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `${deliveryId}-watcher`,
        event: "message_updated",
        conversationId: CONV_ID,
        inboundMessageId: messageId,
        routeAgentBotId: watcherBot,
        routeRemembers: false,
        status: "PROCESSED",
      },
    });
    const job = (
      await claimDueTrafficJobs(
        50,
        appDb,
        new Date(Date.now() + 11 * 60_000),
        tenantId,
      )
    ).find((j) => j.dedupeKey === ingestFallbackKey(graphThreadId, messageId));
    if (!job) throw new Error("the fallback was not claimed once due");
    const saver = new MemorySaver();
    expect((await fallbackHandler(job, appDb, saver)).outcome).toBe("done");
    const held = await saver.get({
      configurable: { thread_id: graphThreadId },
    });
    expect(JSON.stringify(held?.channel_values ?? null)).toContain(
      "o que o vigia leu",
    );
  });

  // A refused voice note leaves memory as the live route leaves it: the refusal settles the update
  // without words, and a watcher's copy of the same update (its unread marker) waiting for that
  // owner does not land after it.
  test("a watcher's fallback of a refused update does not append after the refusal", async () => {
    const messageId = 6017;
    const convId = 9751;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: inboxDbId,
        chatwootConversationId: convId,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${convId}`,
        lastEventAt: new Date(Date.now() - 60_000),
        mediaRefusedThroughMessageId: BigInt(messageId),
      },
    });
    const watcherBot = 9_080;
    const contactInboxId = 70_000 + convId;
    const graphThreadId = contactInboxThreadId(
      tenantId,
      instanceId,
      contactInboxId,
    );
    await armIngest({
      tenantId,
      instanceId,
      conversationId: convId,
      contactInboxId,
      graphThreadId,
      messageId,
      text: "a cópia não lida do vigia",
      role: "customer",
      agentId,
      compactionEnabled: false,
      fallbackAfterMs: 10 * 60_000,
      event: "message_updated",
      routes: { owner: AGENT_BOT_ID, watcher: watcherBot },
      lateParts: { pending: ["audio"], blocks: {} },
      base: appDb,
    });
    const deliveryId = `late-media-refused-${process.pid}-${crypto.randomUUID()}`;
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `${deliveryId}-watcher`,
        event: "message_updated",
        conversationId: convId,
        inboundMessageId: messageId,
        routeAgentBotId: watcherBot,
        routeRemembers: false,
        status: "PROCESSED",
      },
    });
    const n = lateAudio(messageId, {
      transcribed: false,
      conversationId: convId,
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () =>
          ({
            downloadAttachment: async () => {
              throw new Error("a refused audio must not be downloaded");
            },
            sendMessage: async () => ({}),
            sendPrivateNote: async () => ({}),
          }) as unknown as ChatwootClient) as never,
        makeModel: () => {
          throw new Error("a late-media update must not run a turn");
        },
      },
    });
    const job = (
      await claimDueTrafficJobs(
        50,
        appDb,
        new Date(Date.now() + 11 * 60_000),
        tenantId,
      )
    ).find((j) => j.dedupeKey === ingestFallbackKey(graphThreadId, messageId));
    if (!job) throw new Error("the fallback was not claimed once due");
    const saver = new MemorySaver();
    await fallbackHandler(job, appDb, saver);
    const held = await saver.get({
      configurable: { thread_id: graphThreadId },
    });
    expect(JSON.stringify(held?.channel_values ?? null)).not.toContain(
      "a cópia não lida do vigia",
    );
  });

  // The mark refuses media, not the customer's text: a creation's fallback still lands. And an update
  // whose owner never settled it is the owner's absence the fallback exists for.
  // And a mark past this message is a later message's refusal, which says nothing of this update.
  // And an update carrying the words may be their only copy: the refusal of a reading says nothing of them,
  // nor of a copy that does not say what it carries.
  test.each([
    ["a creation's fallback", "message_created", true, 0, 6018, 9752, null],
    [
      "an update's fallback whose owner never delivered",
      "message_updated",
      false,
      0,
      6019,
      9753,
      "marker",
    ],
    [
      "an update's fallback whose mark a later message raised",
      "message_updated",
      true,
      3,
      6020,
      9754,
      "marker",
    ],
    [
      "an update's fallback carrying the words",
      "message_updated",
      true,
      0,
      6021,
      9755,
      "words",
    ],
    [
      "an update's fallback an older build armed with no parts",
      "message_updated",
      true,
      0,
      6022,
      9756,
      null,
    ],
  ] as const)(
    "%s under the refusal mark still appends",
    async (_label, event, ownerSettled, markAhead, messageId, convId, late) => {
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId: inboxDbId,
          chatwootConversationId: convId,
          status: "open",
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastEventAt: new Date(Date.now() - 60_000),
          mediaRefusedThroughMessageId: BigInt(messageId + markAhead),
        },
      });
      const watcherBot = 9_081;
      const contactInboxId = 70_000 + convId;
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      await armIngest({
        tenantId,
        instanceId,
        conversationId: convId,
        contactInboxId,
        graphThreadId,
        messageId,
        text: "o texto que o cliente escreveu",
        role: "customer",
        agentId,
        compactionEnabled: false,
        fallbackAfterMs: 10 * 60_000,
        event,
        routes: { owner: AGENT_BOT_ID, watcher: watcherBot },
        ...(late === "marker"
          ? { lateParts: { pending: ["audio"] as const, blocks: {} } }
          : late === "words"
            ? {
                lateParts: {
                  pending: [] as const,
                  blocks: { audio: "o texto que o cliente escreveu" },
                },
              }
            : {}),
        base: appDb,
      });
      // NOTE: A creation's owner settled the update Chatwoot follows it with, under the refusal: that
      // settles the media, never the text the creation carries.
      for (const [bot, remembers, rowEvent] of [
        [watcherBot, false, event],
        ...(ownerSettled
          ? [[AGENT_BOT_ID, false, "message_updated"] as const]
          : []),
      ] as const)
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `late-media-mark-${process.pid}-${crypto.randomUUID()}`,
            event: rowEvent,
            conversationId: convId,
            inboundMessageId: messageId,
            routeAgentBotId: bot,
            routeRemembers: remembers,
            status: "PROCESSED",
          },
        });
      const job = (
        await claimDueTrafficJobs(
          50,
          appDb,
          new Date(Date.now() + 11 * 60_000),
          tenantId,
        )
      ).find(
        (j) => j.dedupeKey === ingestFallbackKey(graphThreadId, messageId),
      );
      if (!job) throw new Error("the fallback was not claimed once due");
      const saver = new MemorySaver();
      await fallbackHandler(job, appDb, saver);
      const held = await saver.get({
        configurable: { thread_id: graphThreadId },
      });
      expect(JSON.stringify(held?.channel_values ?? null)).toContain(
        "o texto que o cliente escreveu",
      );
    },
  );

  // A watcher's fallback that comes due first writes the voice note's words, and then the owner's
  // route replays the late transcription and queues the same words. The fallback's writer may not know
  // the block as the note's (an older build armed it with no parts) and then stamps nothing for it,
  // but its text is that message's alone: the replay's append finds the exact block there and writes
  // nothing. Whatever the fallback's build, the thread holds the words once.
  test.each([
    ["armed with no parts", 6023, 9757, false],
    ["armed with the note's block", 6024, 9758, true],
  ] as const)(
    "a fallback that wrote the words first keeps the replay from writing them again (%s)",
    async (_label, messageId, convId, withParts) => {
      const words = `<mensagem-de-audio>${TRANSCRIPTION}</mensagem-de-audio>`;
      const contactInboxId = 70_000 + convId;
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const watcherBot = 9_082;
      await armIngest({
        tenantId,
        instanceId,
        conversationId: convId,
        contactInboxId,
        graphThreadId,
        messageId,
        text: words,
        role: "customer",
        agentId,
        compactionEnabled: false,
        fallbackAfterMs: 10 * 60_000,
        event: "message_updated",
        routes: { owner: AGENT_BOT_ID, watcher: watcherBot },
        ...(withParts
          ? { lateParts: { pending: [] as const, blocks: { audio: words } } }
          : {}),
        base: appDb,
      });
      await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `late-media-fb-${process.pid}-${crypto.randomUUID()}`,
          event: "message_updated",
          conversationId: convId,
          inboundMessageId: messageId,
          routeAgentBotId: watcherBot,
          routeRemembers: false,
          status: "PROCESSED",
        },
      });
      const fallback = (
        await claimDueTrafficJobs(
          50,
          appDb,
          new Date(Date.now() + 11 * 60_000),
          tenantId,
        )
      ).find(
        (j) => j.dedupeKey === ingestFallbackKey(graphThreadId, messageId),
      );
      if (!fallback) throw new Error("the fallback was not claimed once due");
      const saver = new MemorySaver();
      expect((await fallbackHandler(fallback, appDb, saver)).outcome).toBe(
        "done",
      );
      const n = lateAudio(messageId, {
        transcribed: true,
        conversationId: convId,
      });
      if (!n) throw new Error("unreachable: the fixture is a valid event");
      await deliver(n);
      const appends = (
        await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
      ).filter(
        (j) =>
          j.kind === "INGEST_MESSAGE" &&
          (j.payload as Record<string, unknown>).messageId === messageId,
      );
      expect(appends).toHaveLength(1);
      for (const job of appends)
        expect((await ingestHandler(job, appDb, saver)).outcome).toBe("done");
      const held = await saver.get({
        configurable: { thread_id: graphThreadId },
      });
      const thread = JSON.stringify(held?.channel_values ?? null);
      expect(thread.split(TRANSCRIPTION).length - 1).toBe(1);
    },
  );

  // A voice note created with its words as the message's text and none on the attachment renders
  // them as the note's, while the note stays pending. The write-back's update brings the same words:
  // the message's own text already holds that exact block, so nothing is written twice.
  test("a note whose text already carried its words is not completed with them again", async () => {
    const messageId = 6025;
    const convId = 9759;
    const graphThreadId = contactInboxThreadId(
      tenantId,
      instanceId,
      70_000 + convId,
    );
    const saver = new MemorySaver();
    const runAppends = async () => {
      for (const job of (
        await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
      ).filter(
        (j) =>
          j.kind === "INGEST_MESSAGE" &&
          (j.payload as Record<string, unknown>).messageId === messageId,
      ))
        expect((await ingestHandler(job, appDb, saver)).outcome).toBe("done");
    };
    const created = lateAudio(messageId, {
      transcribed: false,
      content: TRANSCRIPTION,
      conversationId: convId,
      created: true,
    });
    if (!created) throw new Error("unreachable: the fixture is a valid event");
    await deliver(created);
    await runAppends();
    const updated = lateAudio(messageId, {
      transcribed: true,
      content: TRANSCRIPTION,
      conversationId: convId,
    });
    if (!updated) throw new Error("unreachable: the fixture is a valid event");
    await deliver(updated);
    await runAppends();
    const thread = JSON.stringify(
      (await saver.get({ configurable: { thread_id: graphThreadId } }))
        ?.channel_values ?? null,
    );
    expect(thread).toContain(`<mensagem-de-audio>${TRANSCRIPTION}`);
    expect(thread.split(TRANSCRIPTION).length - 1).toBe(1);
  });

  // NOTE: WHEN THE WORDS ARE OURS, NOT THE WIRE'S. The insert names an update still waiting to be read, but
  // a row an older build wrote names nothing. The pass pays a provider for the words and stashes them on the event, and from that instant
  // this delivery owes an append that only the row could name. So the row learns it there, and these are
  // the two rules that fill has.
  test("the ledger learns a message whose words the eager pass produced", async () => {
    const rowId = await newDeliveryRow();
    const n = lateAudio(6011, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await fillLedgerTranscribedMessage(tenantId, rowId, n, appDb);

    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: rowId },
      select: { inboundMessageId: true },
    });
    expect(row.inboundMessageId).toBe(6011);
  });

  // FILL-ONLY, never an overwrite, which is the same rule the legacy fill has and for the same
  // reason: a row that already names its message names the right one, and a later write could only
  // move it. And nothing to fill from an update with no words — the pass produced none.
  test("the fill never moves a message the row already names, and needs words", async () => {
    const taken = await newDeliveryRow();
    await suDb.chatwootWebhookDelivery.update({
      where: { id: taken },
      data: { inboundMessageId: 4242 },
    });
    const withWords = lateAudio(6012, { transcribed: true });
    const without = lateAudio(6013, { transcribed: false });
    if (!withWords || !without)
      throw new Error("unreachable: the fixtures are valid");

    await fillLedgerTranscribedMessage(tenantId, taken, withWords, appDb);
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: taken },
          select: { inboundMessageId: true },
        })
      ).inboundMessageId,
    ).toBe(4242);

    const empty = await newDeliveryRow();
    await fillLedgerTranscribedMessage(tenantId, empty, without, appDb);
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: empty },
          select: { inboundMessageId: true },
        })
      ).inboundMessageId,
    ).toBeNull();
  });

  // NOTE: RETRIED, because what this write buys is the ROW'S recoverability: with a single attempt, a blip on
  // the fill plus a process death before the arm leaves the sweep reading a `message_updated` that
  // names nothing, and it closes it. Same attempts and backoff as the ledger claim, and the sleep is
  // injected so the case costs no wall clock.
  test("the fill is retried when the write blips", async () => {
    const rowId = await newDeliveryRow();
    const n = lateAudio(6014, { transcribed: true });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    let attempts = 0;
    const flaky = appDb.$extends({
      query: {
        chatwootWebhookDelivery: {
          $allOperations({ args, query }) {
            attempts += 1;
            if (attempts < 3) throw new Error("injected: pool exhausted");
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    await fillLedgerTranscribedMessage(
      tenantId,
      rowId,
      n,
      flaky,
      async () => {},
    );

    expect(attempts).toBeGreaterThan(1);
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: rowId },
      select: { inboundMessageId: true },
    });
    expect(row.inboundMessageId).toBe(6014);
  });

  // THE WORDS THIS SIDE PAID FOR, on an update that arrived with raw audio: the eager pass transcribes
  // it (the injected transcriber stands in for download, provider and write-back), and the scheduler
  // refuses every ingestion arm, the transient failure a process death between the pass and the arm
  // looks like to the sweep. Both cases below drive that one delivery.
  async function deliverRawAudioThroughFailingArm(messageId: number) {
    const n = lateAudio(messageId, { transcribed: false });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const rowId = await newDeliveryRow();
    const transcribed: number[] = [];
    // What the row named when each arm was tried: a process dying at that instant leaves exactly this.
    const namedAtArm: (number | null)[] = [];
    const base = failingIngest(async () => {
      const at = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: rowId },
        select: { inboundMessageId: true },
      });
      namedAtArm.push(at.inboundMessageId);
    });
    await suDb.agent.update({
      where: { id: agentId },
      data: { settings: { stt: { enabled: true } } },
    });
    let outcome: unknown = null;
    try {
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: n,
        base,
        deps: {
          sleep: async () => {},
          transcribe: async (p) => {
            transcribed.push(p.messageId);
            return TRANSCRIPTION;
          },
          makeClient: (async () =>
            ({
              sendMessage: async () => ({}),
              sendPrivateNote: async () => ({}),
            }) as unknown as ChatwootClient) as never,
          makeModel: () => {
            throw new Error("a late-media update must not run a turn");
          },
        },
      });
    } catch (err) {
      outcome = err;
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: {} },
      });
    }
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: rowId },
      select: { inboundMessageId: true, status: true },
    });
    return { transcribed, namedAtArm, outcome, row };
  }

  // The fill sits in the branch that produced the transcription, before anything that can fail: from
  // there on the words exist nowhere durable but the row, and a row that names nothing is closed by
  // the sweep as carrying nothing.
  test("a transcription the pass produced is on the ledger row before the arm can fail", async () => {
    const r = await deliverRawAudioThroughFailingArm(6015);
    expect(r.transcribed).toEqual([6015]);
    expect(r.namedAtArm.length).toBeGreaterThan(0);
    expect(r.namedAtArm.every((id) => id === 6015)).toBe(true);
    expect(r.row.inboundMessageId).toBe(6015);
  });

  // NOTE: ASKED AFTER THE ANALYSIS, not before it. The value at the top of the receiver is the WIRE's
  // answer, which here is "no words". Read from there, the arm would be tried once and the failure
  // guard would stand down, settling the row and losing the words the pass just paid for.
  test("the ingestion guards read a transcription the eager pass produced", async () => {
    const r = await deliverRawAudioThroughFailingArm(6016);
    expect(r.transcribed).toEqual([6016]);
    expect(String(r.outcome)).toContain(
      "the late transcription could not be armed",
    );
    expect(r.row.status).toBe("PROCESSING");
    expect(r.namedAtArm.length).toBeGreaterThan(1);
  });

  // The gate is what the analysis PRODUCED, not the event's shape: an update carrying an audio
  // nobody could transcribe has nothing this side did not already have, and folding it in would
  // write "not audible" over a thread that may already hold the words.
  test("an update whose media was not analysed is not folded in", async () => {
    const n = lateAudio(6002, { transcribed: false });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const jobs = await ingestJobs();
    const mine = jobs.filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6002,
    );
    expect(mine).toHaveLength(0);
  });

  // A transcript the cleaner drops is no words either: the update would fold in the unheard-audio
  // marker and spend the message's id, so a real transcription arriving later reads as a duplicate.
  test("an update whose only transcript is a subtitle credit is not folded in", async () => {
    const n = lateAudio(6090, {
      transcribed: true,
      transcript: "Legendas pela comunidade Amara.org",
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const jobs = await ingestJobs();
    const mine = jobs.filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6090,
    );
    expect(mine).toHaveLength(0);
  });
  // A caption is not what the update brings: the renderer shows it only in place of a transcript, and
  // this note has one, so the update still has nothing to fold in.
  test("a caption beside a subtitle-credit transcript folds nothing in", async () => {
    const n = lateAudio(6092, {
      transcribed: true,
      transcript: "Legendas pela comunidade Amara.org",
      content: "ouve isso",
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const jobs = await ingestJobs();
    const mine = jobs.filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6092,
    );
    expect(mine).toHaveLength(0);
  });

  // A file the audio branch does not render is not something the update brings either.
  test("a video beside a subtitle-credit transcript folds nothing in", async () => {
    const n = lateAudio(6093, {
      transcribed: true,
      transcript: "Legendas pela comunidade Amara.org",
      extra: {
        id: 7093,
        file_type: "video",
        data_url: "https://chat.late.example/clip.mp4",
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const jobs = await ingestJobs();
    const mine = jobs.filter(
      (j) => (j.payload as Record<string, unknown>).messageId === 6093,
    );
    expect(mine).toHaveLength(0);
  });

  // What else the update carries still reaches memory: only the dropped transcript is no words.
  test("a pin beside a subtitle-credit transcript is still folded in", async () => {
    const n = lateAudio(6091, {
      transcribed: true,
      transcript: "Legendas pela comunidade Amara.org",
      extra: {
        id: 7091,
        file_type: "location",
        coordinates_lat: -23.55,
        coordinates_long: -46.63,
        fallback_title: "Loja Centro",
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");

    await deliver(n);

    const row = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "INGEST_MESSAGE",
        payload: { path: ["messageId"], equals: 6091 },
      },
      select: { payloadSecret: true },
    });
    if (!row?.payloadSecret) throw new Error("no ingest was armed");
    expect(decryptJson<string>(row.payloadSecret)).toContain("Loja Centro");
  });
});
