import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import { chatwootThreadId } from "@/graph/checkpointer";
import {
  ChatwootApiError,
  type ChatwootClient,
} from "@/modules/chatwoot/client";
import {
  ensureDeliverySweep,
  finish,
  retireCoveredDeliveries,
  sweepStrandedDeliveries,
} from "@/modules/chatwoot/delivery-sweep";
import { setConnectedAccounts } from "@/modules/chatwoot/management";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import * as recoverDelivery from "@/modules/chatwoot/recover-delivery";
import { deliveryRecoveryDedupeKey } from "@/modules/chatwoot/recover-delivery";
import { humanReplyRecoveryDedupeKey } from "@/modules/chatwoot/recover-human-reply";
import { takeoverRecoveryDedupeKey } from "@/modules/chatwoot/recover-takeover";
import {
  processChatwootDelivery,
  recordAndProcessChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog, flowLogRows } from "@/tests/utils/flowlog";
import { underConcurrentEdit } from "@/tests/utils/pg-waits";
import { POLL_DEADLINE_MS, until } from "@/tests/utils/poll";
import { HandoffThenThrowModel } from "@/tests/utils/scripted-models";
import { fakeInstallation, seedChatwootInstance } from "../utils/chatwoot";

// A Chatwoot delivery stranded by a process death, and the sweep that reports it.
// `processChatwootDelivery` works between a CAS `PENDING -> PROCESSING` and a final `-> PROCESSED`,
// with the 200 already sent, so a death in between leaves a row nothing works and no redelivery
// revisits; the strand is seeded directly in that state (`PROCESSING, attempts = 0`), the only way
// a live process can hold it. The sweep does not answer the customer: it arms a DELIVERY_RECOVERY
// per recoverable loss (tests/modules/chatwoot-recover-delivery.test.ts). Asserted here is what it
// owns: the row DEAD, an error line on the conversation (what the Logs page reads and the alert
// channels dispatch), and the recovery armed for exactly the recoverable rows.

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

// Naming no messages at all is not a call anyone can write, and the typecheck holds that whether or
// not the database is up. The two ways to say what a decision covered are a union, so the third
// (neither the burst nor the range, which would retire every non-terminal row on the conversation)
// does not typecheck; `@ts-expect-error` fails the typecheck if the error stops happening.
// @ts-expect-error — neither shape: no message bound at all.
const neitherShape: Parameters<typeof retireCoveredDeliveries>[0] = {
  tenantId: 1n,
  instanceId: 1n,
  conversationId: 1,
  conversationRowId: null,
  settlement: "consumed",
  covered: false,
  base: appDb,
};
void neitherShape;

const CHATWOOT_INBOX_ID = 61;
const AGENT_BOT_ID = 9;
const STALE_MS = 30 * 60 * 1000;

let tenantId = 0n;
let instanceId = 0n;
let inboxDbId = 0n;
let deliverySeq = 0;
let agentDbId = 0n;

const threadOf = (convId: number) =>
  chatwootThreadId(tenantId, instanceId, convId);

async function seedConversation(
  convId: number,
  over: { lastHandledMessageId?: number | null } = {},
) {
  return suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: "pending",
      inboxId: inboxDbId,
      threadId: threadOf(convId),
      lastEventAt: new Date(),
      lastHandledMessageId: over.lastHandledMessageId ?? null,
      contactInboxId: 61_000 + convId,
    },
    select: { id: true },
  });
}

// A ledger row in the state a process death leaves behind.
async function seedStrandedDelivery(over: {
  conversationId: number | null;
  ageMs: number;
  // How long ago the CURRENT attempt claimed the row, when something has. Omitted = never claimed.
  claimedAgoMs?: number;
  inboundMessageId?: number | null;
  status?: "PENDING" | "PROCESSING" | "DEAD";
  event?: string;
  // What the delivery owed, when it owed the human-reply takeover.
  humanReplyShape?: string;
  // Whose route it arrived on.
  routeObserved?: boolean | null;
  // The Chatwoot bot id of that route.
  routeAgentBotId?: number | null;
  // Whether that route's claim said it folds into memory what it does not answer.
  routeRemembers?: boolean | null;
  // The reply's own id, which is what makes its lost memory append recoverable.
  humanReplyMessageId?: number | null;
}): Promise<bigint> {
  deliverySeq += 1;
  const row = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `sweep-${process.pid}-${deliverySeq}`,
      event: over.event ?? "message_created",
      status: over.status ?? "PROCESSING",
      receivedAt: new Date(Date.now() - over.ageMs),
      claimedAt:
        over.claimedAgoMs === undefined
          ? null
          : new Date(Date.now() - over.claimedAgoMs),
      conversationId: over.conversationId,
      inboundMessageId: over.inboundMessageId ?? null,
      humanReplyShape: over.humanReplyShape ?? null,
      humanReplyMessageId: over.humanReplyMessageId ?? null,
      routeObserved: over.routeObserved ?? null,
      routeAgentBotId: over.routeAgentBotId ?? null,
      routeRemembers: over.routeRemembers ?? null,
    },
    select: { id: true },
  });
  return row.id;
}

// A trigger for one test, dropped on the way out: `body` is the plpgsql the trigger runs, `when` the
// condition that scopes it to the row or the line the test is about.
async function withTrigger<T>(
  spec: {
    table: string;
    event: "INSERT" | "UPDATE";
    when: string;
    body: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const name = `sweep_probe_${process.pid}`;
  await suDb.$executeRawUnsafe(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${spec.body} END $$`,
  );
  await suDb.$executeRawUnsafe(
    `CREATE TRIGGER ${name} BEFORE ${spec.event} ON ${spec.table} FOR EACH ROW WHEN (${spec.when}) EXECUTE FUNCTION ${name}()`,
  );
  try {
    return await fn();
  } finally {
    await suDb.$executeRawUnsafe(`DROP TRIGGER ${name} ON ${spec.table}`);
    await suDb.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
  }
}

async function statusOf(rowId: bigint) {
  return suDb.chatwootWebhookDelivery.findUniqueOrThrow({
    where: { id: rowId },
    select: { status: true, processedAt: true, attempts: true },
  });
}

// Polled and scoped: emitFlowEvent is fire-and-forget, so an unpolled read races the write it
// asserts and an unscoped one answers with a neighbour's row. The conversation is REQUIRED, not
// optional with a fallback: that shape is a scoped read that quietly becomes tenant-wide on the
// argument, the reader tests/modules/flowlog-reader-scope.test.ts exists to catch. The line that
// names no conversation has its own reader below.
async function deliveryLines(convDbId: bigint, waitMs = POLL_DEADLINE_MS) {
  const started = Date.now();
  while (true) {
    const rows = await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, stage: "delivery", conversationId: convDbId },
      select: {
        level: true,
        status: true,
        source: true,
        detail: true,
        agentId: true,
      },
    });
    if (rows.length > 0 || Date.now() - started > waitMs) return rows;
    await Bun.sleep(25);
  }
}

// The `outcome` on the single line a correction leaves, for the conversation Chatwoot calls
// `convId`. Same two obligations as the readers above, and it asserts the count before reading the
// line: a second line would mean two corrections raced, and reading `[0]` of that would answer with
// whichever landed first instead of failing.
// The correction line's age, from the ledger row's receipt (an answer late enough keeps an alert of
// its own, so the line has to carry it), and the agent and inbox it is filed under (a channel's
// agent exclusion filters by them).
async function correctionLine(convId: number) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true },
  });
  const lines = await flowLogRows(suDb, {
    orderBy: { id: "asc" },
    where: { tenantId, conversationId: conv.id, stage: "delivery" },
    select: { detail: true, agentId: true, inboxId: true },
  });
  return {
    ageMs: (lines[0]?.detail as Record<string, unknown> | undefined)?.ageMs,
    agentId: lines[0]?.agentId ?? null,
    inboxId: lines[0]?.inboxId ?? null,
  };
}

async function correctionOutcome(convId: number) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true },
  });
  const lines = await until("the correction line", async () => {
    const rows = await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, conversationId: conv.id, stage: "delivery" },
      select: { detail: true },
    });
    return rows.length > 0 ? rows : null;
  });
  expect(lines).toHaveLength(1);
  const line = lines[0];
  if (line === undefined) throw new Error("no correction line was written");
  return (line.detail as Record<string, unknown>).outcome;
}

// How many delivery lines a conversation has. Used in pairs: a rider conversation is waited for up
// to its expected count, and only then is the conversation under test read, settled — an absence
// proved by a deadline is a timeout, an absence read after a later line landed is a measurement.
async function deliveryLinesFor(convId: number, awaitCount = 0) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: { id: true },
  });
  const count = async () =>
    (
      await flowLogRows(suDb, {
        orderBy: { id: "asc" },
        where: { tenantId, conversationId: conv.id, stage: "delivery" },
        select: { detail: true },
      })
    ).length;
  if (awaitCount === 0) return count();
  return until(
    `${awaitCount} delivery line(s) on conversation ${convId}`,
    async () => {
      const n = await count();
      return n >= awaitCount ? n : null;
    },
  );
}

// The line a strand leaves when the mirror does not know the conversation: no conversation id to
// scope by, so it is found by its absence. Read settled, so one read answers presence and absence.
async function unscopedDeliveryLines() {
  return flowLogRows(suDb, {
    orderBy: { id: "asc" },
    where: { tenantId, stage: "delivery", conversationId: null },
    select: { level: true, detail: true },
  });
}

describe.skipIf(!dbUp)("a delivery stranded by a process death", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "SWP", slug: `swp-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 61,
      baseUrl: "https://chat.sweep.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é prestativa.",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {},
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
        webhookRouteTokenHash: `swp-route-${process.pid}`,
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

  test("cannot be recovered by a redelivery: the CAS matches nothing", async () => {
    const convId = 8801;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9001,
    });
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 9001,
      private: false,
      content: "oi, continua aí?",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");

    // This is what every redelivery of that event does, and why the message is lost: Chatwoot's
    // retry ladder is spent, and even a manual replay walks into the same closed door.
    const outcome = await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: rowId,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
    });
    expect(outcome).toBe("skipped");
    expect((await statusOf(rowId)).status).toBe("PROCESSING");

    // Dropped here because the sweep is tenant-wide: left behind, this row is a second stranded
    // delivery for every later test's pass, and their counts would be about two rows.
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  // NOTE: The door the sweep's verdict leaves open for recovery. `DEAD` is reached by INFERENCE
  // (nothing has moved this row), and a recovery that actually runs the turn is direct evidence,
  // which outranks it: the same ordering a turn uses when it corrects a `DEAD` row it ran over
  // (retireCoveredDeliveries).
  describe("reclaiming a row the sweep gave up on", () => {
    async function deadRowFor(convId: number, messageId: number) {
      await seedConversation(convId);
      return seedStrandedDelivery({
        conversationId: convId,
        ageMs: STALE_MS * 2,
        inboundMessageId: messageId,
        status: "DEAD",
      });
    }

    function eventFor(convId: number, messageId: number) {
      const n = normalizeChatwootEvent({
        event: "message_created",
        id: messageId,
        private: false,
        content: "oi, continua aí?",
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        conversation: {
          id: convId,
          inbox_id: CHATWOOT_INBOX_ID,
          status: "pending",
          contact_inbox: { id: 61_000 + convId },
          meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          channel: "Channel::Api",
        },
      });
      if (!n) throw new Error("payload did not normalize");
      return n;
    }

    test("a DEAD row is claimable, and the claim counts as an attempt", async () => {
      const convId = 8840;
      const rowId = await deadRowFor(convId, 9201);
      const before = await statusOf(rowId);
      expect(before.attempts).toBe(0);

      const outcome = await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: eventFor(convId, 9201),
        claimFrom: "DEAD",
        base: appDb,
      });
      expect(outcome).toBe("processed");
      // NOTE: The recovery claim is what writes `attempts`, and it bounds the retry ladder a
      // recovery runs on.
      expect((await statusOf(rowId)).attempts).toBe(1);

      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    });

    test("a second recovery of the same row claims nothing", async () => {
      // The reason the claim is ONE statement rather than a reclaim followed by the ordinary claim:
      // the winner owns the row, and there is no window in which the row sits PROCESSING with
      // nothing holding it — which is the exact state this whole subsystem exists to make
      // impossible to reach silently.
      const convId = 8841;
      const rowId = await deadRowFor(convId, 9202);
      const first = await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: eventFor(convId, 9202),
        claimFrom: "DEAD",
        base: appDb,
      });
      const second = await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: eventFor(convId, 9202),
        claimFrom: "DEAD",
        base: appDb,
      });
      expect(first).toBe("processed");
      expect(second).toBe("skipped");
      expect((await statusOf(rowId)).attempts).toBe(1);

      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    });

    test("a row still PROCESSING is not reclaimable: something may still hold it", async () => {
      // A recovery takes back what the sweep GAVE UP ON, and nothing else. A PROCESSING row is one
      // whose owner has not been declared gone; claiming it would run a second turn beside a live
      // one, and both turns' tools would execute.
      const convId = 8842;
      await seedConversation(convId);
      const rowId = await seedStrandedDelivery({
        conversationId: convId,
        ageMs: STALE_MS * 2,
        inboundMessageId: 9203,
        status: "PROCESSING",
      });
      const outcome = await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: eventFor(convId, 9203),
        claimFrom: "DEAD",
        base: appDb,
      });
      expect(outcome).toBe("skipped");
      expect((await statusOf(rowId)).status).toBe("PROCESSING");

      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    });

    test("a live delivery spends no attempt: its claim is not a retry", async () => {
      // `attempts` bounds RECOVERY, so the ordinary path must leave it alone — otherwise every
      // conversation would arrive with its recovery budget already partly spent.
      const convId = 8843;
      await seedConversation(convId);
      const rowId = await seedStrandedDelivery({
        conversationId: convId,
        ageMs: 0,
        inboundMessageId: 9204,
        status: "PENDING",
      });
      const outcome = await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: rowId,
        agentBotId: AGENT_BOT_ID,
        normalized: eventFor(convId, 9204),
        base: appDb,
      });
      expect(outcome).toBe("processed");
      expect((await statusOf(rowId)).attempts).toBe(0);

      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    });
  });

  // The line is filed under the agent the delivery was for: on an observer's route that is the agent
  // behind the route's bot, not the inbox's responder, so a channel excluding one is not paged for the
  // other. A route bot no persona carries any more names nobody.
  test("an observer's stranded delivery is filed under the observer", async () => {
    const watcher = await suDb.agent.create({
      data: { tenantId, name: "Observadora", systemPrompt: "x", settings: {} },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: watcher.id,
        chatwootAgentBotId: AGENT_BOT_ID + 40,
        accessToken: encryptJson("BOT-W"),
        webhookSecret: encryptJson("S-W"),
        webhookRouteTokenHash: `swp-route-w-${process.pid}`,
        name: "Observadora",
      },
    });
    const cases = [
      [8850, 9150, AGENT_BOT_ID + 40, watcher.id],
      [8851, 9151, AGENT_BOT_ID + 41, null],
    ] as const;
    for (const [convId, messageId, bot, agent] of cases) {
      const conv = await seedConversation(convId);
      const rowId = await seedStrandedDelivery({
        conversationId: convId,
        ageMs: STALE_MS * 2,
        inboundMessageId: messageId,
        routeObserved: true,
        routeAgentBotId: bot,
      });
      await sweepStrandedDeliveries({ tenantId, base: appDb });
      const lines = await deliveryLines(conv.id);
      expect(lines.map((l) => l.agentId)).toEqual([agent]);
      // And the line that closes it, when the route settles its own row, is filed the same way.
      expect((await statusOf(rowId)).status).toBe("DEAD");
      await retireCoveredDeliveries({
        tenantId,
        instanceId,
        conversationId: convId,
        conversationRowId: conv.id,
        settlement: "answered",
        deliveryRowId: rowId,
        base: appDb,
      });
      const closed = (await deliveryLines(conv.id)).filter(
        (l) =>
          (l.detail as Record<string, unknown> | null)?.outcome ===
          "answered_late",
      );
      expect(closed.map((l) => l.agentId)).toEqual([agent]);
      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    }
  });

  test("is recorded as a loss the operator can find", async () => {
    const convId = 8802;
    const messageId = 9101;
    // No posted reply has reached this message: nothing ever answered it.
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: messageId,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(1);

    // Terminal, and DEAD rather than PROCESSED: `WHERE status = 'DEAD'` is the list of customers
    // who wrote and were never answered, and closing it as PROCESSED would hide it from that list.
    const row = await statusOf(rowId);
    expect(row.status).toBe("DEAD");
    expect(row.processedAt).not.toBeNull();

    // The half an operator actually reads: a line ON the conversation, which is what the Logs page
    // renders. `info` with `willRetry`, because a recovery is armed below and the loss is not
    // decided yet: the recovery ends with its own line, a `warn` that closes it or an `error` that
    // says nobody answered.
    const lines = await deliveryLines(conv.id);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    if (line === undefined) throw new Error("no delivery line was written");
    expect(line.level).toBe("info");
    expect((line.detail as Record<string, unknown>).willRetry).toBe(true);
    // `inbox`, and it is load-bearing: `dispatchAlertsForEvent` fans out warn/error lines to the
    // Discord and webhook channels ONLY for inbox traffic, because a playground error must not
    // page. Filed as playground, the row would still render on the Logs page and reach nobody.
    expect(line.source).toBe("inbox");
    const detail = line.detail as Record<string, unknown>;
    expect(detail.outcome).toBe("stranded");
    expect(detail.messageId).toBe(messageId);
    expect(detail.knownToMirror).toBe(true);

    // The other half: a recovery is armed for this exact row. Armed HERE or nowhere: the
    // sweep's query reads PENDING and PROCESSING, so from this moment on the row is invisible to
    // every later pass.
    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(rowId),
      },
      select: { status: true, payload: true },
    });
    expect(job?.status).toBe("PENDING");
    // A bigint does not survive JSON, so the id is carried as a string and the handler parses it
    // back. Asserted because a payload that says `{}` costs nothing at arming time and loses the
    // message at claim time.
    expect(
      (job?.payload as Record<string, unknown> | undefined)?.deliveryRowId,
    ).toBe(String(rowId));
  });

  describe("a recovery past its channel's ceiling", () => {
    let whatsappInboxId = 0n;
    beforeAll(async () => {
      whatsappInboxId = (
        await suDb.inbox.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootInboxId: 662,
            name: "WhatsApp",
            channelType: "Channel::Whatsapp",
            agentId: agentDbId,
          },
        })
      ).id;
    });

    async function strandOn(
      convId: number,
      inboxId: bigint,
      ageMs: number,
    ): Promise<{ rowId: bigint; convDbId: bigint }> {
      const conv = await seedConversation(convId);
      await suDb.conversation.update({
        where: { id: conv.id },
        data: { inboxId },
      });
      const rowId = await seedStrandedDelivery({
        conversationId: convId,
        ageMs,
        inboundMessageId: convId + 1000,
      });
      return { rowId, convDbId: conv.id };
    }

    const armed = async (rowId: bigint) =>
      (await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
      })) === 1;

    // Past the ceiling the recovery can only refuse, and it is still armed: the job is what hands the
    // conversation to the team, and a row left DEAD without it stays with the bot for good.
    test("a WhatsApp message past ninety minutes is still armed, so its refusal reaches the team", async () => {
      const { rowId } = await strandOn(
        8981,
        whatsappInboxId,
        2 * 60 * 60 * 1000,
      );
      await sweepStrandedDeliveries({ tenantId, base: appDb });
      expect((await statusOf(rowId)).status).toBe("DEAD");
      expect(await armed(rowId)).toBe(true);
    });
  });

  test("declares a loss DEAD only together with its recovery", async () => {
    // A DEAD row with no job is invisible to every later sweep: the arm failing has to leave the row
    // where the next sweep finds it, not on the worklist with nothing retrying it.
    const convId = 8731;
    const messageId = 9731;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: messageId,
    });
    const arm = spyOn(
      recoverDelivery,
      "armDeliveryRecoveryOn",
    ).mockRejectedValueOnce(new Error("pool exhausted"));
    try {
      const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
      expect(counts.lost).toBe(0);
    } finally {
      arm.mockRestore();
    }
    expect((await statusOf(rowId)).status).not.toBe("DEAD");
    // Absence: settled rather than polled, which would wait out the whole deadline.
    expect(await deliveryLines(conv.id, 0)).toHaveLength(0);

    const again = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(again.lost).toBe(1);
    expect((await statusOf(rowId)).status).toBe("DEAD");
    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "DELIVERY_RECOVERY",
        dedupeKey: deliveryRecoveryDedupeKey(rowId),
      },
      select: { status: true },
    });
    expect(job?.status).toBe("PENDING");
  });

  test("arms no recovery for a strand it closes rather than loses", async () => {
    // Only a LOSS is recoverable. A row the sweep closes has nothing outstanding — the message was
    // answered, or the event could never carry one — and a recovery armed there would run a second
    // turn over a conversation that already had its answer.
    const convId = 8817;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: null,
      event: "conversation_updated",
    });

    await sweepStrandedDeliveries({
      tenantId,
      base: appDb,
      deps: {
        makeClient: async () =>
          ({
            getConversation: async (id: number) => {
              throw new ChatwootApiError(404, `/conversations/${id}`);
            },
          }) as unknown as ChatwootClient,
      },
    });
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(
      await suDb.schedulerJob.findFirst({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
        select: { id: true },
      }),
    ).toBeNull();
  });

  test("arms no recovery for a strand nothing could rebuild a body from", async () => {
    // A legacy row: reported as a loss because its nulls are UNRECORDED rather than "nothing was
    // there", and recoverable by nothing. Armed, the job could only ever say "unrecoverable" — and
    // an upgrade's backfill produces these in bulk, armed for `now` on the traffic-proportional
    // share of the batch, so they would be the oldest rows and would push the recoveries that can
    // work behind them.
    // The legacy shape exactly: PROCESSING with no claim stamp, which is what an older build's row
    // looks like — this build stamps every row it works, so the missing stamp is what says the nulls
    // are unrecorded rather than "nothing was there".
    const rowId = await seedStrandedDelivery({
      conversationId: null,
      ageMs: STALE_MS * 2,
      inboundMessageId: null,
      status: "PROCESSING",
    });
    const sweptAt = new Date();

    await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect((await statusOf(rowId)).status).toBe("DEAD");
    // Nothing will retry it, so the sweep's own line is the loss: `error`, and no retry promised.
    // flowlog-scope: tenant-wide. A strand with no conversation has no turn or thread to read by;
    // the sweep runs alone in this test, and what it wrote since `sweptAt` is its line.
    const lines = await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, stage: "delivery", createdAt: { gte: sweptAt } },
      select: { level: true, detail: true },
    });
    expect(
      lines.map((l) => [
        l.level,
        (l.detail as Record<string, unknown>).willRetry,
      ]),
    ).toEqual([["error", false]]);
    expect(
      await suDb.schedulerJob.findFirst({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
        select: { id: true },
      }),
    ).toBeNull();

    await clearFlowLog(suDb, { tenantId });
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("arms no recovery for a row that was already terminal", async () => {
    // The scan reads PENDING and PROCESSING only, so a row something else finished is never looked
    // at — and a recovery armed on one would run a turn over a message that already had its answer.
    // The narrower race (the row moving BETWEEN the scan and the CAS) is settled by `finish` losing
    // its CAS, asked directly in its own test below for the reason stated there.
    const convId = 8818;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9111,
    });
    await suDb.chatwootWebhookDelivery.update({
      where: { id: rowId },
      data: { status: "PROCESSED", processedAt: new Date() },
    });

    await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(
      await suDb.schedulerJob.findFirst({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
        select: { id: true },
      }),
    ).toBeNull();

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("records a PENDING strand too, which the CAS never reached", async () => {
    // The ack is spent before the ledger row is written, so a death between the insert and
    // the CAS leaves PENDING. Letting a redelivery through to the CAS only helps when one arrives,
    // and Chatwoot holds a 200, so usually none does.
    const convId = 8803;
    const messageId = 9201;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: messageId,
      status: "PENDING",
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(1);
    expect((await statusOf(rowId)).status).toBe("DEAD");
    expect((await deliveryLines(conv.id))[0]?.level).toBe("info");
  });

  test("leaves a delivery that is still in flight alone", async () => {
    const convId = 8804;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: 5_000,
      inboundMessageId: 9301,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(0);
    expect(counts.closed).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSING");
    expect(await deliveryLines(conv.id, 200)).toHaveLength(0);

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("leaves a long-received row alone when the CURRENT attempt just claimed it", async () => {
    // A redelivery is deliberately allowed through to the CAS on a row stranded on PENDING (the row
    // existing is not the same as the work having been done), so a live attempt can begin long after
    // the receipt. Judged by the receipt, this attempt looks abandoned the instant it starts, and
    // the sweep would mark it DEAD and page an operator while the process answering it is still
    // running — and then that process's own tx2 would find the row gone from under it.
    const convId = 8822;
    const messageId = 9951;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      // Received hours ago...
      ageMs: STALE_MS * 4,
      // ...but claimed a minute ago, by the attempt that is running right now.
      claimedAgoMs: 60_000,
      inboundMessageId: messageId,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(0);
    expect(counts.closed).toBe(0);
    // Untouched: still PROCESSING, and no line, because nothing was decided about it.
    expect((await statusOf(rowId)).status).toBe("PROCESSING");
    expect(await deliveryLines(conv.id, 200)).toHaveLength(0);

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("still reports a claimed row once the CLAIM itself goes stale", async () => {
    // The other half of the clock above: a claim is not a shield, it is a restart of the same fence.
    // An attempt that claimed the row and then died is exactly what this sweep is for.
    const convId = 8823;
    const messageId = 9961;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 4,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: messageId,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(1);
    expect((await statusOf(rowId)).status).toBe("DEAD");
    expect(await deliveryLines(conv.id)).toHaveLength(1);

    await clearFlowLog(suDb, { conversationId: conv.id });
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("a batch full of live attempts does not starve an older strand", async () => {
    // FAIRNESS, and it only shows once the batch is full. The pass is capped and ordered by
    // `received_at`, but a row's staleness is measured from its CURRENT attempt — so rows received
    // long ago and RECLAIMED a moment ago sort first and fill every slot, while a genuinely stranded
    // row with a newer receipt is skipped pass after pass. Batch of two here rather than a fixture
    // of five hundred; the boundary is the same one.
    const convId = 8824;
    const messageId = 9971;
    const conv = await seedConversation(convId);
    // Two rows old enough to sort first, both claimed a minute ago: live attempts.
    const live = [];
    for (const n of [0, 1]) {
      live.push(
        await seedStrandedDelivery({
          conversationId: convId,
          ageMs: STALE_MS * 10 + n,
          claimedAgoMs: 60_000,
          inboundMessageId: 9980 + n,
        }),
      );
    }
    // And the one that matters: received AFTER them, never claimed, long past stale.
    const starved = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: messageId,
    });

    const counts = await sweepStrandedDeliveries({
      tenantId,
      base: appDb,
      batch: 2,
    });
    expect(counts.lost).toBe(1);
    expect((await statusOf(starved)).status).toBe("DEAD");
    // The live ones were never in the batch to begin with, so they are untouched.
    for (const id of live) {
      expect((await statusOf(id)).status).toBe("PROCESSING");
    }

    await clearFlowLog(suDb, { conversationId: conv.id });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [...live, starved] } },
    });
  });

  test("closes a strand that carried no inbound message", async () => {
    // The bot's own reply coming back around as a `message_created`: no customer waiting. (A
    // conversation event is read back from Chatwoot instead; see stranded-conversation-event.test.ts.)
    //
    // CLAIMED, because that is what a row this build produced looks like: tx1 stamps every one it
    // works. The null inbound id can only be read as "nothing was there" on a row whose build was
    // recording it — see the next test for the row where it cannot.
    const convId = 8806;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: null,
      event: "message_created",
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.closed).toBe(1);
    expect(counts.lost).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(await deliveryLines(conv.id, 200)).toHaveLength(0);
  });

  test("closes an event that could never carry a message, ids or no ids", async () => {
    // `webwidget_triggered` is the Agent Bot event whose body is a CONTACT_INBOX: a top-level
    // `id` (the contact_inbox id) and no `conversation` key. `normalize.ts` reads a conversation id
    // only from the shapes that ARE a conversation or a message, so it reaches the ledger with both
    // ids null and, if the process dies before the claim, no claim stamp: byte for byte the
    // signature the next test reads as "a build whose columns we cannot trust", on a row whose
    // nulls mean what they say.
    const rowId = await seedStrandedDelivery({
      conversationId: null,
      ageMs: STALE_MS * 2,
      status: "PENDING",
      inboundMessageId: null,
      event: "webwidget_triggered",
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.closed).toBe(1);
    expect(counts.lost).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(await unscopedDeliveryLines()).toHaveLength(0);
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("reports a loss even when the mirror does not know the conversation", async () => {
    // The process died before the mirror write, so there is no watermark to compare against. The
    // safe reading of a question that cannot be answered is the one that puts the row in front of
    // an operator, and the line is filed without a conversation because it is the only trace there
    // is.
    const rowId = await seedStrandedDelivery({
      conversationId: 8899,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9501,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(1);
    expect((await statusOf(rowId)).status).toBe("DEAD");

    const lines = await unscopedDeliveryLines();
    expect(lines).toHaveLength(1);
    const line = lines[0];
    if (line === undefined) throw new Error("no delivery line was written");
    expect((line.detail as Record<string, unknown>).knownToMirror).toBe(false);
  });

  test("writes nothing over a row that moved under it", async () => {
    // The terminal write CASes on the status the scan read. Losing that race means a redelivery
    // claimed the row in between and is processing the event right now — the outcome this sweep
    // exists to report the absence of — so nothing is recorded. Asked directly: a constructed race
    // here goes green for the wrong reason more often than it detects.
    const rowId = await seedStrandedDelivery({
      conversationId: 8807,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9601,
      status: "PENDING",
    });
    const stale = {
      id: rowId,
      status: "PENDING" as const,
      chatwootInstanceId: instanceId,
      deliveryId: "x",
      event: "message_created",
      receivedAt: new Date(),
      claimedAt: null,
      conversationId: 8807,
      inboundMessageId: 9601,
      humanReplyShape: null,
      humanReplyMessageId: null,
      routeObserved: false,
      routeAgentBotId: null,
      routeRemembers: null,
    };
    // Somebody else claimed it.
    await suDb.chatwootWebhookDelivery.update({
      where: { id: rowId },
      data: { status: "PROCESSING" },
    });

    expect(await finish(stale, tenantId, "DEAD", appDb)).toBe(false);
    expect((await statusOf(rowId)).status).toBe("PROCESSING");

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("retires the row before writing the line that pages an operator", async () => {
    // ORDERING. `writeFlowEvent` DISPATCHES the alert as it writes (Discord, a webhook,
    // somebody's phone) and nothing can retract that. Written before the CAS, the sweep would page
    // an operator every time a redelivery claimed the row in between, a designed path here. The CAS
    // is made to lose (a trigger skips the row's move to DEAD), and no line may be written.
    const convId = 8961;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9461,
    });
    const counts = await withTrigger(
      {
        table: "chatwoot_webhook_deliveries",
        event: "UPDATE",
        when: `NEW.id = ${rowId} AND NEW.status::text = 'DEAD'`,
        body: "RETURN NULL;",
      },
      () => sweepStrandedDeliveries({ tenantId, base: appDb }),
    );
    expect(counts.raced).toBe(1);
    expect(counts.lost).toBe(0);
    expect(await deliveryLines(conv.id, 0)).toEqual([]);
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  test("the receiver settles at the DECISION, not after its tail work", async () => {
    // ORDERING, and it only shows on failure. A process dying between the turn's decision and tx2
    // (the error clearing, the follow-up arming, the ingestion, the watermark tail) must leave the
    // message settled, so the settlement is checked at the moment it is written: a trigger on the
    // sibling row's move to PROCESSED refuses it once the conversation's error is cleared, the first
    // tail write. The delivery's own status is no marker: one updateMany settles both rows, in no
    // promised order. The settlement swallows its own failure, so a late one shows as the sibling
    // left PROCESSING.
    const convId = 8964;
    const messageId = 9464;
    const conv = await seedConversation(convId);
    await suDb.conversation.update({
      where: { id: conv.id },
      data: {
        lastError: "a turn that failed earlier",
        lastErrorAt: new Date(),
      },
    });
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `decision-sibling-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      },
      select: { id: true },
    });
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `decision-own-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    // Debounce off: with it on, the delivery arms a flush and no turn runs here.
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });
    const sent: Array<[number, string]> = [];
    const client = {
      getMessages: async () => ({ payload: [] }),
      sendMessage: async (conversationId: number, content: string) => {
        sent.push([conversationId, content]);
        return {};
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");

    await withTrigger(
      {
        table: "chatwoot_webhook_deliveries",
        event: "UPDATE",
        when: `NEW.id = ${sibling.id} AND NEW.status::text = 'PROCESSED'`,
        body: `
          IF (SELECT last_error FROM conversations WHERE id = ${conv.id}) IS NULL THEN
            RAISE EXCEPTION 'settled after the error was cleared';
          END IF;
          RETURN NEW;`,
      },
      () =>
        processChatwootDelivery({
          tenantId,
          instanceId,
          deliveryRowId: own.id,
          agentBotId: AGENT_BOT_ID,
          normalized: n,
          base: appDb,
          deps: {
            makeModel: () =>
              new FakeListChatModel({ responses: ["claro!"] }) as BaseChatModel,
            makeClient: async () => client,
            checkpointer: new MemorySaver(),
          },
        }),
    );

    expect(sent).toEqual([[convId, "claro!"]]);
    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");
    // The tail did run after it: without these the trigger above would refuse nothing.
    expect((await statusOf(own.id)).status).toBe("PROCESSED");
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { lastError: true },
        })
      ).lastError,
    ).toBeNull();

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: {} },
    });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [own.id, sibling.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });

  test("a flow write that fails is never swallowed, on either line", async () => {
    // Both lines this file writes are the only trace of something an operator has to see, and both
    // are written after the row has already moved, so a failed write loses the trace for good and
    // nothing retries it. Each line is refused by a trigger in turn, and the log has to say so.
    const convId = 8962;
    const conv = await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      inboundMessageId: 9462,
    });
    const refuse = (outcome: string) => ({
      table: "execution_logs",
      event: "INSERT" as const,
      when: `NEW.tenant_id = ${tenantId} AND NEW.conversation_id = ${conv.id} AND NEW.detail->>'outcome' = '${outcome}'`,
      body: "RAISE EXCEPTION 'line refused';",
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      // The loss line: the row is DEAD by then and stays in the list.
      await withTrigger(refuse("stranded"), () =>
        sweepStrandedDeliveries({ tenantId, base: appDb }),
      );
      expect((await statusOf(rowId)).status).toBe("DEAD");
      const said = () => errors.mock.calls.map((c) => String(c[0]));
      expect(
        said().some((m) => m.includes("its loss line could not be written")),
      ).toBe(true);
      // The correction line: the row has LEFT the list, so this one is the only thing that could
      // have closed the alert already dispatched. Error, not warn.
      errors.mockClear();
      await withTrigger(refuse("answered_late"), () =>
        retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement: "answered",
          deliveryRowId: rowId,
          base: appDb,
        }),
      );
      expect((await statusOf(rowId)).status).toBe("PROCESSED");
      expect(
        said().some((m) => m.includes("its closing line could not be written")),
      ).toBe(true);
    } finally {
      errors.mockRestore();
      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    }
  });

  test("is armed when a Chatwoot account is connected, not only at boot", async () => {
    // The boot arm alone leaves a first-run install with nothing: `/setup` creates the tenant after
    // boot has already counted zero tenants, and there is no second arming point.
    await suDb.$executeRawUnsafe(
      `DELETE FROM scheduler_jobs WHERE tenant_id = ${tenantId} AND kind = 'DELIVERY_SWEEP'`,
    );
    const ctx = { tenantId, userId: null, role: "TENANT_ADMIN" as const };
    // A NEW account: account 61 is already connected by the seed, and reconnecting an active one
    // takes a branch that creates nothing.
    await setConnectedAccounts(
      ctx,
      [61, 62],
      {
        fetchAccount: fakeInstallation("delivery-sweep").fetchAccount,
        makeClient: async () => ({ listInboxes: async () => [] }) as never,
      },
      appDb,
    );
    const job = await suDb.schedulerJob.findFirst({
      where: { tenantId, kind: "DELIVERY_SWEEP" },
      select: { status: true },
    });
    expect(job?.status).toBe("PENDING");
  });

  test("a re-arm revives the row and KEEPS the budget the last pass spent", async () => {
    // NOTE: The sweep is one perpetual row per tenant, and a boot or a newly connected account
    // re-arming it is the SAME unit of work, which `enqueueJob` requires and cannot derive. So the
    // row comes back PENDING with its `attempts` intact: a failing sweep must not get five fresh
    // attempts each time an account connects. What clears the budget is a COMPLETED pass, through
    // `rescheduleJob`, which is why this half is safe: a working sweep never accumulates.
    await suDb.$executeRawUnsafe(
      `DELETE FROM scheduler_jobs WHERE tenant_id = ${tenantId} AND kind = 'DELIVERY_SWEEP'`,
    );
    await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "DELIVERY_SWEEP",
        dedupeKey: "delivery-sweep",
        runAt: new Date(),
        status: "DEAD",
        attempts: 4,
        payload: {},
      },
    });

    await ensureDeliverySweep(tenantId, appDb);

    const job = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "DELIVERY_SWEEP" },
      select: { status: true, attempts: true },
    });
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(4);
  });

  test("records the two ids recovery needs, and only for an INBOUND message", async () => {
    const convId = 8808;
    await seedConversation(convId);
    const incoming = await deliverThrough(convId, 9701, "incoming");
    expect(incoming.conversationId).toBe(convId);
    expect(incoming.inboundMessageId).toBe(9701);

    // The bot's own reply comes back as a `message_created` too. Recorded with no inbound id, which
    // is what stops a stranded outgoing delivery from being reported as a customer left unanswered.
    const outgoing = await deliverThrough(convId, 9702, "outgoing");
    expect(outgoing.conversationId).toBe(convId);
    expect(outgoing.inboundMessageId).toBeNull();

    // And an incoming `message_updated` — usually our own media write-back coming back around. It
    // is incoming, but it drives no turn, so nobody is waiting on it either.
    const updated = await deliverThrough(convId, 9703, "incoming", {
      event: "message_updated",
    });
    expect(updated.conversationId).toBe(convId);
    expect(updated.inboundMessageId).toBeNull();
  });

  test("the DIRECT path retires its own row as soon as the reply is out", async () => {
    // A process dying between `runAgentTurn`'s inline post and tx2 (the ingestion pass, the
    // compaction arming, the watermark tail) leaves PROCESSING on a message the customer already
    // has an answer to, which the sweep would report as a loss. Observed through a SECOND ledger
    // row for the same message: `retireCoveredDeliveries` is a blind write by conversation and
    // message id and takes both, while tx2 touches only its own row by primary key, so a PROCESSED
    // sibling proves the retirement ran.
    const convId = 8810;
    const messageId = 9721;
    await seedConversation(convId);
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `direct-sibling-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        // A RESPONDER's row, which on this build always says so: a row still being worked settles
        // only once it has stated it is not an observer's.
        routeObserved: false,
      },
      select: { id: true },
    });

    // Debounce OFF for this one: the direct path is the subject, and with it on the delivery arms a
    // flush and returns without ever running a turn.
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });

    // A second sibling the sweep had ALREADY reported, so the correction path runs too.
    const reportedSibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `direct-reported-${process.pid}`,
        event: "message_created",
        status: "DEAD",
        processedAt: new Date(Date.now() - 60_000),
        receivedAt: new Date(Date.now() - 120_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    const sent: Array<[number, string]> = [];
    const client = {
      getMessages: async () => ({ payload: [] }),
      sendMessage: async (conversationId: number, content: string) => {
        sent.push([conversationId, content]);
        return {};
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;

    const n = normalizeChatwootEvent({
      event: "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        // The bot holds it, so the gate opens and the turn runs.
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `direct-own-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: own.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({ responses: ["claro!"] }) as BaseChatModel,
        makeClient: async () => client,
        checkpointer: new MemorySaver(),
      },
    });

    expect(sent).toEqual([[convId, "claro!"]]);
    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");
    // The reply DID reach the customer, so a row this turn takes back out of the loss list is closed
    // as answered — the one caller that can tell the difference has to report it.
    expect((await statusOf(reportedSibling.id)).status).toBe("PROCESSED");
    expect(await correctionOutcome(convId)).toBe("answered_late");
    // Received two minutes ago, settled now.
    const line = await correctionLine(convId);
    expect(line.ageMs).toBeGreaterThanOrEqual(120_000);
    expect(line.ageMs).toBeLessThan(120_000 + POLL_DEADLINE_MS + 60_000);
    expect(line.agentId).toBe(agentDbId);
    expect(line.inboxId).toBe(inboxDbId);

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: {} },
    });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [own.id, sibling.id, reportedSibling.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });

  // NOTE: The same question at the direct path's own site. The flush has its own version of this
  // test; the two settle their rows from separate lines, and the invariant is one: half an answer
  // IS an answer for the loss list, so a customer who HAS the first balloon must not read as never
  // replied to. The badge is the other half: the direct path clears `lastError` on "posted", so the
  // partial outcome has to survive out of `runAgentTurn` to keep the only operator-visible sign
  // that the reply came out short.
  test("a reply that arrived in half settles as ANSWERED, and leaves a badge", async () => {
    const convId = 8877;
    const messageId = 9722;
    await seedConversation(convId);
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });
    const reported = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `direct-partial-${process.pid}`,
        event: "message_created",
        status: "DEAD",
        processedAt: new Date(Date.now() - 60_000),
        receivedAt: new Date(Date.now() - 120_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    const sent: Array<[number, string]> = [];
    let sends = 0;
    let nextId = 9000;
    // Holds what it accepted and answers a read, the way the fork does: the reconciliation
    // after a failed send asks whether the balloon landed, and a stub answering an empty page is a
    // DEGRADED read, not a conversation with nothing in it.
    const stored: Array<{ id: number; content: string; type: number }> = [
      { id: messageId, content: "oi", type: 0 },
    ];
    const client = {
      getMessages: async (_c: number, q?: { before?: number }) => ({
        payload: (q?.before === undefined
          ? stored
          : stored.filter((m) => m.id < (q.before as number))
        ).map((m) => ({
          id: m.id,
          content: m.content,
          message_type: m.type,
          private: false,
          content_attributes: {},
        })),
      }),
      sendMessage: async (conversationId: number, content: string) => {
        sends += 1;
        // The second balloon AND the consolidated retry of the remainder. Neither reaches the far
        // side, so the read-back proves their absence rather than leaving it in doubt.
        if (sends >= 2) throw new Error("chatwoot 502");
        sent.push([conversationId, content]);
        const id = nextId++;
        stored.push({ id, content, type: 1 });
        return { id };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;

    const n = normalizeChatwootEvent({
      event: "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `direct-partial-own-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: own.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({
            responses: ["Olá!\n\nJá te respondo.\n\nUm instante."],
          }) as BaseChatModel,
        makeClient: async () => client,
        checkpointer: new MemorySaver(),
        sleep: async () => {},
      },
    });

    expect(sent).toEqual([[convId, "Olá!"]]);
    expect(await correctionOutcome(convId)).toBe("answered_late");
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { lastError: true },
    });
    expect(conv.lastError).toContain("incompleta");

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: {} },
    });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [own.id, reported.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });

  test("a message_updated settles nothing: it is our own write-back coming around", async () => {
    // An incoming `message_updated` is usually the media write-back we just made, and `runAgentTurn`
    // no-ops on it — nobody answered anything. But it carries the SAME message id, and the ledger row
    // that does hold that id as an inbound message is the original `message_created`, which is
    // exactly the row that may be stranded. Without the new-incoming guard this event would retire
    // it and hide a real loss.
    const convId = 8826;
    const messageId = 9751;
    await seedConversation(convId);
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });
    const original = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `updated-original-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    const client = {
      getMessages: async () => ({ payload: [] }),
      sendMessage: async () => ({}),
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const n = normalizeChatwootEvent({
      event: "message_updated",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        // Held by the bot, so this reaches the direct path rather than a gate exit.
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `updated-own-${process.pid}`,
        event: "message_updated",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: null,
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: own.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({ responses: ["claro!"] }) as BaseChatModel,
        makeClient: async () => client,
        checkpointer: new MemorySaver(),
      },
    });

    expect((await statusOf(original.id)).status).toBe("PROCESSING");

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: {} },
    });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [own.id, original.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a SUPERSEDED direct turn still settles: the graph ran over the message", async () => {
    // `superseded` on the DIRECT path differs from the flush, and this test holds the two
    // apart. On the flush it hands the burst to a re-armed flush that answers the same messages, so
    // the rows stay open for that run. Here nothing is re-armed: the graph already wrote the thread
    // state, the post gate found a newer incoming id and stood down, and the NEWER message's
    // delivery carries the reply. Left open, the row becomes a loss alert whenever the process dies
    // in the tail after a supersede, which is why the sibling below (a row nothing takes to
    // PROCESSED) is the probe.
    const convId = 8825;
    const messageId = 9741;
    await seedConversation(convId);
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `superseded-sibling-${process.pid}`,
        event: "message_created",
        // DEAD: the sweep already reported this message and an operator is holding the alert. That
        // makes the correction line observable, which is the only place the settlement WORD shows
        // up — and a supersede reached no customer, so the word has to be the deliberate one.
        status: "DEAD",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    const sent: Array<[number, string]> = [];
    const client = {
      // A NEWER incoming message, which is what makes the post gate stand down.
      getMessages: async () => ({
        payload: [
          {
            id: messageId + 1,
            content: "e aí?",
            message_type: 0,
            private: false,
          },
        ],
      }),
      sendMessage: async (conversationId: number, content: string) => {
        sent.push([conversationId, content]);
        return {};
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;

    const n = normalizeChatwootEvent({
      event: "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `superseded-own-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: own.id,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({ responses: ["claro!"] }) as BaseChatModel,
        makeClient: async () => client,
        checkpointer: new MemorySaver(),
      },
    });

    // Nothing was posted — and the message is settled anyway, on the row a tail death would have
    // left behind. "consumed", never "answered": this turn reached no customer.
    expect(sent).toEqual([]);
    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");
    expect(await correctionOutcome(convId)).toBe("consumed_late");

    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: {} },
    });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [own.id, sibling.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });

  test("a wide settlement never closes a TRANSCRIPTION's row", async () => {
    // The observer's rule below, applied to the other row that answers nobody. The
    // transcribed `message_updated` names its message, so without the event in the filter it
    // matches the wide scope; the two are deliveries of the SAME message racing, and the creation's
    // settlement would close the update before its ingestion is armed. An enqueue failure or a
    // death after that is then invisible to the sweep, which the throw at the receiver's tail
    // exists to prevent.
    const convId = 8871;
    const messageId = 9782;
    const conv = await seedConversation(convId);
    const mk = async (tag: string, event: string) =>
      suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `evt-scope-${tag}-${process.pid}`,
          event,
          status: "PROCESSING",
          receivedAt: new Date(Date.now() - 60_000),
          claimedAt: new Date(Date.now() - 60_000),
          conversationId: convId,
          inboundMessageId: messageId,
          routeObserved: false,
        },
        select: { id: true },
      });
    const creation = await mk("creation", "message_created");
    const update = await mk("update", "message_updated");

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [messageId],
      base: appDb,
    });

    expect((await statusOf(creation.id)).status).toBe("PROCESSED");
    expect((await statusOf(update.id)).status).toBe("PROCESSING");

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [creation.id, update.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a wide settlement never closes an OBSERVER's row", async () => {
    // The wide scope exists because a human, a command or a gate answers the MESSAGE, whichever
    // route carried it. That is true of every route that could have answered and false of the one
    // that never could: the observer owes the memory instead, and pays it on its own schedule. Its
    // ingestion can fail, and the throw that leaves the row for the sweep is the only thing between
    // that and a message nothing remembers — worth nothing if another route already made the row
    // terminal. The responder's own copy reaches the settlement with no observer of its own in
    // view, so the exclusion has to live in the write.
    const convId = 8878;
    const messageId = 9781;
    const conv = await seedConversation(convId);
    const mk = async (tag: string, routeObserved: boolean | null) =>
      suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `obs-scope-${tag}-${process.pid}`,
          event: "message_created",
          status: "PROCESSING",
          receivedAt: new Date(Date.now() - 60_000),
          claimedAt: new Date(Date.now() - 60_000),
          conversationId: convId,
          inboundMessageId: messageId,
          routeObserved,
        },
        select: { id: true },
      });
    const watcher = await mk("watcher", true);
    const responder = await mk("responder", false);
    // A row an older build wrote, which states no role and must still settle: `not: true` would
    // have excluded it in SQL and settled nothing at all.
    // A row that has not STATED its role yet is not a row that said "not an observer": settled
    // here it would close before its own route is done. Its tx2 closes it a moment later.
    const undecided = await mk("undecided", null);
    // ...but a TERMINAL row states nothing because nobody is left to state it, and leaving it open
    // would keep a reported loss standing for a message a turn did handle. The correction path is
    // deliberately not narrowed by the role.
    const reportedLegacy = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `obs-scope-dead-${process.pid}`,
        event: "message_created",
        status: "DEAD",
        receivedAt: new Date(Date.now() - 120_000),
        processedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "consumed",
      covered: false,
      messageIds: [messageId],
      base: appDb,
    });

    expect((await statusOf(watcher.id)).status).toBe("PROCESSING");
    expect((await statusOf(responder.id)).status).toBe("PROCESSED");
    expect((await statusOf(undecided.id)).status).toBe("PROCESSING");
    expect((await statusOf(reportedLegacy.id)).status).toBe("PROCESSED");
  });

  test("an OBSERVER still settles its OWN row", async () => {
    // The exclusion belongs to the wide scope alone. A single-row settlement already names
    // the row it may touch, and the observer's own (the one path that settles after recording
    // `routeObserved: true`) is that shape: requiring `false` there would match nothing, leaving a
    // handled delivery on the worklist for the sweep to report and replay whenever a process exits
    // between the ingestion and tx2.
    const convId = 8879;
    const messageId = 9782;
    const conv = await seedConversation(convId);
    const own = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `obs-own-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: true,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "consumed",
      deliveryRowId: own.id,
      base: appDb,
    });

    expect((await statusOf(own.id)).status).toBe("PROCESSED");
  });

  test("a gate taken because ANOTHER BOT holds it settles only our own row", async () => {
    // Chatwoot fans one message to up to TWO bot routes (`agent_bots_for` returns the
    // assignee bot and the inbox's active bot, each with its own `delivery_id`), so a message can
    // hold two ledger rows. On the losing route the gate closes because ANOTHER PARTY holds the
    // conversation, which says nothing about the message: that bot's delivery may be running, and
    // retiring its row would take a live loss out of the list. A human holder keeps the wider scope
    // (the test above). The predicate is `heldByAnotherParty`, not `!act`: `act` is also false when
    // the status is not `pending`, so it would call OUR bot another bot on every open or resolved
    // conversation (the case below).
    const convId = 8827;
    const messageId = 9761;
    const other = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `otherbot-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    await seedConversation(convId);

    // The winning route belongs to agent bot 4242, which is not ours.
    await deliverThrough(convId, messageId, "incoming", {
      deliveryId: `ourroute-${process.pid}`,
      assignee: { type: "AgentBot", id: 4242 },
    });

    // Ours is settled — tx2 takes it either way, and the gate settled it before that.
    expect(
      (
        await suDb.chatwootWebhookDelivery.findFirstOrThrow({
          where: { tenantId, deliveryId: `ourroute-${process.pid}` },
          select: { status: true },
        })
      ).status,
    ).toBe("PROCESSED");
    // And the other route's row is untouched, still working, still reportable if it dies.
    expect((await statusOf(other.id)).status).toBe("PROCESSING");

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { conversationId: convId },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("OUR bot on a non-pending conversation is not another bot", async () => {
    // The other side of the predicate above. A conversation assigned to our own bot and left `open`
    // takes the gate exit for a reason that has nothing to do with who holds it — the status is not
    // `pending` — and the settlement there speaks for the message as usual. Read from `!act`, the
    // assignee type alone would say "another bot" and leave a sibling row open to be reported as a
    // customer nobody answered.
    const convId = 8829;
    const messageId = 9781;
    // The mirror is seeded `open` to MATCH the event below, because the gate reads the status the
    // mirror settled on rather than the one the payload proposes (../../src/modules/chatwoot/
    // webhook.ts). A row left `pending` under an event that says `open` is a state production does
    // not produce — the mirror is written from those same events — and the disagreement, not the
    // status, would be what made this fixture take the gate exit.
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `ourbot-open-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        // A RESPONDER's row, which on this build always says so: a row still being worked settles
        // only once it has stated it is not an observer's.
        routeObserved: false,
      },
      select: { id: true },
    });
    const convRow = await seedConversation(convId);
    await suDb.conversation.update({
      where: { id: convRow.id },
      data: { status: "open" },
    });

    await deliverThrough(convId, messageId, "incoming", {
      deliveryId: `ourbot-open-route-${process.pid}`,
      assignee: { type: "AgentBot", id: AGENT_BOT_ID },
    });

    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { conversationId: convId },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a gate advances the watermark before it settles the row", async () => {
    // Two writes that are not a transaction. Settle first, and a death between them leaves the row
    // terminal with the watermark still below the message: the sweep no longer sees it, and a later
    // flush re-coalesces from that watermark and ANSWERS a message a gate deliberately suppressed.
    // Checked at the moment the settlement is written: a trigger refuses the sibling's move to
    // PROCESSED while the watermark is still below the message, and the settlement swallows its own
    // failure, so a settlement ahead of the mark shows as the sibling left PROCESSING.
    const convId = 8832;
    const messageId = 9784;
    const conv = await seedConversation(convId);
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `mark-first-sibling-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      },
      select: { id: true },
    });

    // Held by a human, which is the gate's exit.
    await withTrigger(
      {
        table: "chatwoot_webhook_deliveries",
        event: "UPDATE",
        when: `NEW.id = ${sibling.id} AND NEW.status::text = 'PROCESSED'`,
        body: `
          IF COALESCE((SELECT last_handled_message_id FROM conversations WHERE id = ${conv.id}), 0) < ${messageId} THEN
            RAISE EXCEPTION 'settled below the watermark';
          END IF;
          RETURN NEW;`,
      },
      () => deliverThrough(convId, messageId, "incoming"),
    );

    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");
    expect(
      (
        await suDb.conversation.findUniqueOrThrow({
          where: { id: conv.id },
          select: { lastHandledMessageId: true },
        })
      ).lastHandledMessageId,
    ).toBe(messageId);

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { conversationId: convId },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a sweep that marks the row DEAD mid-settlement does not leave it DEAD", async () => {
    // The interleaving the order of the two writes exists for: the sweep's PROCESSING -> DEAD
    // landing while the settlement is running. The settlement's PROCESSING statement queues on the
    // sweep's row lock and, once the sweep commits, rechecks its predicate and skips the row, so the
    // DEAD statement that runs after it is what settles it. Had the DEAD statement run first, it
    // would have seen the row still PROCESSING, the PROCESSING one would skip it after the commit,
    // and the row would stay DEAD, reported as unanswered, with nobody left to correct it.
    const convId = 8945;
    const messageId = 9790;
    const conv = await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `sweep-mid-settlement-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        routeObserved: false,
      },
      select: { id: true },
    });

    const settled = await underConcurrentEdit(
      suDb,
      (tx) =>
        tx.chatwootWebhookDelivery.update({
          where: { id: row.id },
          data: { status: "DEAD", processedAt: new Date() },
        }),
      () =>
        retireCoveredDeliveries({
          tenantId,
          instanceId,
          conversationId: convId,
          conversationRowId: conv.id,
          settlement: "answered",
          covered: true,
          messageIds: [messageId],
          base: appDb,
        }),
    );

    expect((await statusOf(row.id)).status).toBe("PROCESSED");
    expect(settled).toBe(1);
    expect(await correctionOutcome(convId)).toBe("answered_late");

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { conversationId: convId },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  // NOTE: What a turn did with the message, written down. Every caller of this function supplies
  // the word, and continuous ingestion needs exactly this fact on a `message_updated` instead of
  // inferring it from who owns the conversation when it asks. Both statuses this function moves
  // carry the caller's word, never a guess.
  test("records on the row what the turn actually did with the message", async () => {
    const convId = 8931;
    const conv = await seedConversation(convId);
    const mk = async (status: "PROCESSING" | "DEAD", messageId: number) =>
      (
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `turn-covered-${status}-${process.pid}-${messageId}`,
            event: "message_created",
            status,
            receivedAt: new Date(Date.now() - 60_000),
            claimedAt: new Date(Date.now() - 60_000),
            conversationId: convId,
            inboundMessageId: messageId,
            routeObserved: false,
          },
          select: { id: true },
        })
      ).id;
    const answeredProcessing = await mk("PROCESSING", 9781);
    const answeredDead = await mk("DEAD", 9782);
    const silenced = await mk("PROCESSING", 9783);

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [9781, 9782],
      base: appDb,
    });
    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      // NOTE: A deliberate silence is not an answer, and the column has to say which: `false` is a
      // record, not "no record".
      settlement: "consumed",
      covered: false,
      messageIds: [9783],
      base: appDb,
    });

    const read = async (id: bigint) =>
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id },
          select: { turnCovered: true },
        })
      ).turnCovered;
    expect(await read(answeredProcessing)).toBe(true);
    expect(await read(answeredDead)).toBe(true);
    expect(await read(silenced)).toBe(false);
  });

  // NOTE: A PENDING ROW TAKES THE COVERAGE AND NOT THE ABSENCE. The settlement skips PENDING
  // because moving that row's STATUS preempts a delivery whose CAS has not run; this write touches
  // only the column. A flush that re-fetched the thread legitimately covers a message whose row was
  // inserted and not yet claimed, and nothing later repairs that null: the delivery, when it runs,
  // only re-arms a flush whose watermark already moved past it.
  test("a pending row records a coverage, and never the absence of one", async () => {
    const convId = 8940;
    const conv = await seedConversation(convId);
    const mk = async (messageId: number) =>
      (
        await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `turn-covered-pending-${process.pid}-${messageId}`,
            event: "message_created",
            status: "PENDING",
            conversationId: convId,
            inboundMessageId: messageId,
          },
          select: { id: true },
        })
      ).id;
    const coveredRow = await mk(9799);
    const untouched = await mk(9800);

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [9799],
      base: appDb,
    });
    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "consumed",
      covered: false,
      messageIds: [9800],
      base: appDb,
    });

    const read = async (id: bigint) =>
      await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id },
        select: { turnCovered: true, status: true },
      });
    expect(await read(coveredRow)).toEqual({
      turnCovered: true,
      // ...and the STATUS is untouched, which is what makes writing there safe: the CAS this row's
      // own delivery is about to run still finds it PENDING.
      status: "PENDING",
    });
    expect(await read(untouched)).toEqual({
      turnCovered: null,
      status: "PENDING",
    });
  });

  // ...AND IT DOES MOVE THE OTHER WAY. `false` is the ABSENCE of a turn, not a claim that none can
  // ever run: a message consumed with no turn records `false`, and an operator's manual
  // re-engagement then runs a turn over that same tail and checkpoints it. Frozen at `false`, the
  // late transcription would be folded in a second time.
  test("a turn that runs later promotes a row that recorded no coverage", async () => {
    const convId = 8934;
    const conv = await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `turn-covered-promote-${process.pid}`,
        event: "message_created",
        status: "PROCESSED",
        conversationId: convId,
        inboundMessageId: 9793,
        routeObserved: false,
        turnCovered: false,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [9793],
      base: appDb,
    });

    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { turnCovered: true },
        })
      ).turnCovered,
    ).toBe(true);
  });

  // NOTE: AND THE COMMONEST ROW OF ALL IS ALREADY CLOSED WHEN THE WORD ARRIVES. With debounce on,
  // the creation delivery arms the flush and returns, and its own tx2 marks it PROCESSED before the
  // flush runs and calls this. A write limited to the two status-moving statements (PROCESSING and
  // DEAD) records nothing on that row, leaving the late-transcription gate on the ownership reading
  // in the most common deployment.
  test("records the word on a row that was already processed, without moving it", async () => {
    const convId = 8932;
    const conv = await seedConversation(convId);
    const closedAt = new Date(Date.now() - 120_000);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `turn-covered-processed-${process.pid}`,
        event: "message_created",
        status: "PROCESSED",
        receivedAt: new Date(Date.now() - 180_000),
        claimedAt: new Date(Date.now() - 180_000),
        processedAt: closedAt,
        conversationId: convId,
        inboundMessageId: 9791,
        routeObserved: false,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [9791],
      base: appDb,
    });

    const after = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: row.id },
      select: { turnCovered: true, status: true, processedAt: true },
    });
    expect(after.turnCovered).toBe(true);
    // The row is finished, and stays finished at the moment it finished: `processedAt` is what an
    // operator reads as when the delivery ended.
    expect(after.status).toBe("PROCESSED");
    expect(after.processedAt?.getTime()).toBe(closedAt.getTime());
  });

  // Debounce OFF, so the delivery runs the turn itself instead of arming a flush and returning.
  // Restored by the caller, since the rest of this file relies on the default.
  async function withDirectTurn<T>(fn: () => Promise<T>): Promise<T> {
    await suDb.agent.update({
      where: { id: agentDbId },
      data: { settings: { debounce: { enabled: false } } },
    });
    try {
      return await fn();
    } finally {
      await suDb.agent.update({
        where: { id: agentDbId },
        data: { settings: {} },
      });
    }
  }

  // A customer message on a conversation the bot holds, so the gate opens and a turn actually runs.
  function turnEventFor(convId: number, messageId: number) {
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: "incoming",
      sender: { id: 77, name: "Cliente", type: null },
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        status: "pending",
        contact_inbox: { id: 61_000 + convId },
        meta: { sender: { id: 77, name: "Cliente" } },
        channel: "Channel::Api",
      },
    });
    if (!n) throw new Error("payload did not normalize");
    return n;
  }

  // NOTE: COVERAGE SURVIVES A TURN THAT FAILS. The fact is decided at `graph.invoke` and the
  // settlement happens much later, so anything that throws in between skips the settlement while
  // tx2 closes the row anyway. Recorded only at the settlement, coverage would be lost on rows that
  // hold the customer's message, and the late transcription would be folded in again.

  // A SEND THAT FAILS AFTER THE INVOKE. The turn ran, the message is in the checkpoint, and the
  // reply never left.
  test("a turn whose reply fails to send still records that it has the message", async () => {
    const convId = 8936;
    const messageId = 9795;
    await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `covered-send-fails-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    const client = {
      getMessages: async () => ({ payload: [] }),
      sendMessage: async () => {
        throw new Error("injected: Chatwoot is down");
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;

    await withDirectTurn(async () => {
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: row.id,
        agentBotId: AGENT_BOT_ID,
        normalized: turnEventFor(convId, messageId),
        base: appDb,
        deps: {
          makeModel: () =>
            new FakeListChatModel({ responses: ["claro!"] }) as BaseChatModel,
          makeClient: async () => client,
          checkpointer: new MemorySaver(),
        },
      });
    });

    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { turnCovered: true },
        })
      ).turnCovered,
    ).toBe(true);
  });

  // AND AN INVOKE THAT CHECKPOINTED AND THEN THREW. LangGraph writes as it goes, so the handoff tool
  // runs, the customer's message is in the channel, and the exception leaves through the invoke's own
  // catch without ever reaching the line that reports coverage.
  test("an invoke that ran supersteps and then threw still records the message", async () => {
    const convId = 8937;
    const messageId = 9796;
    await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `covered-invoke-throws-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });
    const client = {
      getMessages: async () => ({ payload: [] }),
      sendMessage: async () => ({}),
      sendPrivateNote: async () => ({}),
      toggleTyping: async () => ({}),
      assignConversation: async () => ({}),
      toggleStatus: async () => ({}),
    } as unknown as ChatwootClient;

    await withDirectTurn(async () => {
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: row.id,
        agentBotId: AGENT_BOT_ID,
        normalized: turnEventFor(convId, messageId),
        base: appDb,
        deps: {
          makeModel: () =>
            new HandoffThenThrowModel(
              "Um humano vai te atender.",
            ) as unknown as BaseChatModel,
          makeClient: async () => client,
          checkpointer: new MemorySaver(),
        },
      });
    });

    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { turnCovered: true },
        })
      ).turnCovered,
    ).toBe(true);
  });

  // ...AND AN INVOKE THAT NEVER WROTE ANYTHING STAYS UNCOVERED, which is the other half of the same
  // read: being wrong toward "covered" costs the customer's words, silently.
  test("a turn that never reached the invoke records no coverage", async () => {
    const convId = 8938;
    const messageId = 9797;
    await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `covered-never-invoked-${process.pid}`,
        event: "message_created",
        status: "PENDING",
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    await withDirectTurn(async () => {
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: row.id,
        agentBotId: AGENT_BOT_ID,
        normalized: turnEventFor(convId, messageId),
        base: appDb,
        deps: {
          makeModel: () => {
            throw new Error("injected: the model could not be built");
          },
          makeClient: async () =>
            ({
              getMessages: async () => ({ payload: [] }),
              sendMessage: async () => ({}),
              toggleTyping: async () => ({}),
            }) as unknown as ChatwootClient,
          checkpointer: new MemorySaver(),
        },
      });
    });

    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { turnCovered: true },
        })
      ).turnCovered,
    ).toBeNull();
  });

  // NOTE: A ROUTE REPORTING ABOUT ITSELF STATES NOTHING ABOUT THE MESSAGE. Chatwoot fans one
  // message to two bot routes, and the one that does NOT hold the conversation stands down with a
  // single-row settlement while the owner's row is still being worked. Recorded as a message-wide
  // `false`, that stand-down would be read as evidence, and the owner's late transcription folded
  // in a second time.
  test("a single-row settlement records nothing about the message", async () => {
    const convId = 8935;
    const conv = await seedConversation(convId);
    const standDown = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `turn-covered-route-local-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: 9794,
        routeObserved: false,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "consumed",
      deliveryRowId: standDown.id,
      base: appDb,
    });

    const after = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: standDown.id },
      select: { turnCovered: true, status: true },
    });
    // The row is settled — that part is this route's to say — and says nothing about coverage.
    expect(after.status).toBe("PROCESSED");
    expect(after.turnCovered).toBeNull();
  });

  // NOTE: COVERAGE IS MONOTONIC. A later call carrying `false` is the burst's own word for the
  // messages its cap dropped, and letting it overwrite would take back a coverage that really
  // happened.
  test("a second settlement does not take back a coverage already on the row", async () => {
    const convId = 8933;
    const conv = await seedConversation(convId);
    const row = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `turn-covered-first-${process.pid}`,
        event: "message_created",
        status: "PROCESSED",
        conversationId: convId,
        inboundMessageId: 9792,
        routeObserved: false,
        turnCovered: true,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "consumed",
      covered: false,
      messageIds: [9792],
      base: appDb,
    });

    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { turnCovered: true },
        })
      ).turnCovered,
    ).toBe(true);
  });

  test("the correction does NOT page, and the reason is written down", async () => {
    // The gap, pinned so it stays a decision. A channel's `minLevel` defaults to "error": the
    // loss pages, and the `warn` that closes it reaches only the Logs page. Routing it as "error"
    // is worse: `dispatchAlertsForEvent` coalesces a pending delivery by (channel, stage, level),
    // so a correction inside the loss alert's window INCREMENTS it and the operator gets a bigger
    // loss alert with the original's summary. Alerting has no concept of a resolution, so this
    // asserts the absence.
    const convId = 8828;
    const conv = await seedConversation(convId);
    const channel = await suDb.alertChannel.create({
      data: {
        tenantId,
        name: `live-loss-${process.pid}`,
        type: "webhook",
        url: "enc",
        // The default, and the whole point: this channel ignores warnings.
        minLevel: "error",
      },
      select: { id: true },
    });
    const reported = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `alert-corr-${process.pid}`,
        event: "message_created",
        status: "DEAD",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: 9771,
      },
      select: { id: true },
    });

    await retireCoveredDeliveries({
      tenantId,
      instanceId,
      conversationId: convId,
      conversationRowId: conv.id,
      settlement: "answered",
      covered: true,
      messageIds: [9771],
      base: appDb,
    });

    expect((await statusOf(reported.id)).status).toBe("PROCESSED");
    // Polled for the LINE, which is what says the write happened at all — then the alert queue is
    // read once. Polling for an absence only spends the timeout before answering the same thing.
    expect(await correctionOutcome(convId)).toBe("answered_late");
    const queued = await suDb.alertDelivery.findMany({
      where: { tenantId, channelId: channel.id },
      select: { level: true, stage: true },
    });
    expect(queued).toEqual([]);

    await suDb.alertDelivery.deleteMany({ where: { channelId: channel.id } });
    await suDb.alertChannel.delete({ where: { id: channel.id } });
    await suDb.chatwootWebhookDelivery.delete({ where: { id: reported.id } });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a redelivery of a LEGACY row fills in what that row could not record", async () => {
    // A legacy row carries neither id, and the CAS after a redelivery stamps `claimed_at` on
    // it: exactly the signature the sweep reads as "this build wrote it, so its nulls mean what
    // they say". Left empty, a redelivery of a legacy row turns a lost customer message into one
    // the sweep closes as carrying none.
    const convId = 8815;
    const messageId = 9761;
    await seedConversation(convId);
    const legacy = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `legacy-reclaim-${process.pid}-${messageId}`,
        event: "message_created",
        status: "PENDING",
        // What the old build left behind: no conversation, no message, no claim.
        conversationId: null,
        inboundMessageId: null,
      },
      select: { id: true },
    });

    // The same delivery id arriving again, through the real receiver.
    await deliverThrough(convId, messageId, "incoming", {
      deliveryId: `legacy-reclaim-${process.pid}-${messageId}`,
    });

    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: legacy.id },
      select: { conversationId: true, inboundMessageId: true },
    });
    expect(row.conversationId).toBe(convId);
    expect(row.inboundMessageId).toBe(messageId);

    // The shape is filled by the same rule and from the same list, so a column added later
    // cannot be left out of it. Asserted on a SECOND legacy row because this one carries a customer
    // message: the shape is read only where the answer would otherwise be benign, so filling it on
    // a row that owes a turn would be untestable through the verdict.
    const legacyReply = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `legacy-reply-${process.pid}-${messageId}`,
        event: "message_created",
        status: "PENDING",
        conversationId: null,
        inboundMessageId: null,
        humanReplyShape: null,
      },
      select: { id: true },
    });
    await deliverThrough(convId, messageId + 900, "outgoing", {
      deliveryId: `legacy-reply-${process.pid}-${messageId}`,
      sender: { id: 5, name: "Ana", type: "user" },
    });
    expect(
      (
        await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: legacyReply.id },
          select: { humanReplyShape: true },
        })
      ).humanReplyShape,
    ).toBe("composer");
    await suDb.chatwootWebhookDelivery.delete({
      where: { id: legacyReply.id },
    });

    // AND THE ROW A ROLLOUT ACTUALLY PRODUCES, which is not the one above: the build immediately
    // before this one wrote both ids and no shape, so the row is PARTLY filled. Asked as one
    // predicate over every column, the fill wants them all null and matches nothing here — the shape
    // stays missing on exactly the rows the column was added for, and a strand of that delivery is
    // then read as benign. Each fact answers only for itself.
    const partial = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `rollout-partial-${process.pid}-${messageId}`,
        event: "message_created",
        status: "PENDING",
        // What the previous build recorded, and what it could not.
        conversationId: convId,
        inboundMessageId: null,
        humanReplyShape: null,
        routeAgentBotId: null,
      },
      select: { id: true },
    });
    await deliverThrough(convId, messageId + 950, "outgoing", {
      deliveryId: `rollout-partial-${process.pid}-${messageId}`,
      sender: { id: 5, name: "Ana", type: "user" },
    });
    const filled = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: partial.id },
      select: {
        conversationId: true,
        humanReplyShape: true,
        routeAgentBotId: true,
        humanReplyMessageId: true,
      },
    });
    expect(filled.humanReplyShape).toBe("composer");
    // NOTE: The route the delivery arrived on, which the recovery asks ownership about.
    expect(filled.routeAgentBotId).toBe(AGENT_BOT_ID);
    // And the message the fence orders by, filled by the same pass — a rollout row that gained the
    // shape and not the coordinate would be a row the recovery reads as owed and cannot fence.
    expect(filled.humanReplyMessageId).toBe(messageId + 950);
    // And the column that was already right is untouched.
    expect(filled.conversationId).toBe(convId);
    await suDb.chatwootWebhookDelivery.delete({ where: { id: partial.id } });

    // And only ever FILLS. A row this build already wrote holds the right values, and a redelivery
    // of it must not be able to move them — the ids are what the sweep and the retirement key on, so
    // a rewrite would point both at the wrong message.
    await deliverThrough(convId, messageId + 500, "incoming", {
      deliveryId: `legacy-reclaim-${process.pid}-${messageId}`,
    });
    const again = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: legacy.id },
      select: { conversationId: true, inboundMessageId: true },
    });
    expect(again.inboundMessageId).toBe(messageId);

    await suDb.chatwootWebhookDelivery.delete({ where: { id: legacy.id } });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a GATE that consumes the message settles the row too", async () => {
    // The gates are the third decider, next to the direct turn and the flush, and the one with no
    // turn behind it: a human holds the conversation, or a command / test-mode / availability /
    // redirect gate consumed the message. Nothing further is coming for it deliberately, so a
    // process dying between that decision and tx2 must not turn into "a customer nobody answered".
    //
    // `deliverThrough` drives the real receiver on a conversation held by a human, which is exactly
    // that exit, and the sibling row makes the retirement observable: it is a blind write by
    // conversation and message, so it takes both, while tx2 only touches its own by primary key.
    const convId = 8811;
    const messageId = 9731;
    await seedConversation(convId);
    const sibling = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `gate-sibling-${process.pid}`,
        event: "message_created",
        status: "PROCESSING",
        receivedAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(Date.now() - 60_000),
        conversationId: convId,
        inboundMessageId: messageId,
        // A RESPONDER's row, which on this build always says so: a row still being worked settles
        // only once it has stated it is not an observer's.
        routeObserved: false,
      },
      select: { id: true },
    });

    // And one the sweep had already reported, so the correction path runs from a GATE.
    const reported = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `gate-reported-${process.pid}`,
        event: "message_created",
        status: "DEAD",
        processedAt: new Date(Date.now() - 60_000),
        receivedAt: new Date(Date.now() - 120_000),
        conversationId: convId,
        inboundMessageId: messageId,
      },
      select: { id: true },
    });

    await deliverThrough(convId, messageId, "incoming");
    expect((await statusOf(sibling.id)).status).toBe("PROCESSED");
    expect((await statusOf(reported.id)).status).toBe("PROCESSED");

    // A gate is silence by construction: nobody replied, so the closing line must not say anyone
    // did. Claiming otherwise hands an operator a resolution that never happened.
    expect(await correctionOutcome(convId)).toBe("consumed_late");

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [sibling.id, reported.id] } },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  // NOTE: The same colleague's reply, on an OBSERVER's route. A takeover steps the RESPONDER off
  // the conversation and an observer was never on it, so a job armed for it would answer `not-owed`
  // and report nothing, hiding the observer's own lost ingestion. Terminal like its neighbour,
  // counted apart, and never armed.
  test("a strand on an observer's route owes no takeover and arms none", async () => {
    const convId = 8907;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      humanReplyShape: "composer",
      routeObserved: true,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.observerStrands).toBe(1);
    expect(counts.owed).toBe(0);
    expect(counts.closed).toBe(0);
    expect(counts.lost).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "TAKEOVER_RECOVERY",
          dedupeKey: takeoverRecoveryDedupeKey(rowId),
        },
      }),
    ).toBe(0);
    // No line either: this arm returns before the loss report, the same as its neighbour, and that
    // absence is what the owed-takeover case below proves with a rider row rather than a deadline.

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  // NOTE: THE WORDS ARE A SECOND DEBT, and the row names them. Each of the three colleague's-reply
  // verdicts can sit on a row that also owed a memory append, so the recovery of that append is
  // armed alongside whatever the verdict decided about the CONVERSATION, including on the
  // observer's strand just above.
  test.each([
    ["owed-takeover", { routeObserved: false }, "owed"],
    ["observer-strand", { routeObserved: true }, "observerStrands"],
    ["role-unstated", { claimed: false }, "roleUnstated"],
    ["owed-reply-audio", { event: "message_updated" }, "owedReplyAudio"],
  ] as const)(
    "a %s strand that names the reply arms the recovery of its memory",
    async (_verdict, shape, counter) => {
      const convId =
        counter === "owed"
          ? 8971
          : counter === "observerStrands"
            ? 8972
            : counter === "roleUnstated"
              ? 8973
              : 8979;
      await seedConversation(convId);
      const rowId = await seedStrandedDelivery({
        conversationId: convId,
        ageMs: STALE_MS * 3,
        // Unclaimed AND still PENDING, which is what "nothing ever stated the role" looks like: an
        // unclaimed row that is already PROCESSING is an older build's and reads as `lost`.
        ...("claimed" in shape
          ? { status: "PENDING" as const }
          : { claimedAgoMs: STALE_MS * 3 }),
        humanReplyShape: "composer",
        humanReplyMessageId: 7280 + convId,
        ...("routeObserved" in shape
          ? { routeObserved: shape.routeObserved }
          : {}),
        ...("event" in shape ? { event: shape.event } : {}),
      });

      const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
      expect(counts[counter]).toBe(1);
      expect(
        await suDb.schedulerJob.count({
          where: {
            tenantId,
            kind: "HUMAN_REPLY_RECOVERY",
            dedupeKey: humanReplyRecoveryDedupeKey(rowId),
          },
        }),
      ).toBe(1);
      // The update that brought a voice note owes no takeover: the reply's creation did.
      if (counter === "owedReplyAudio") {
        expect(
          await suDb.schedulerJob.count({
            where: {
              tenantId,
              kind: "TAKEOVER_RECOVERY",
              dedupeKey: takeoverRecoveryDedupeKey(rowId),
            },
          }),
        ).toBe(0);
      }
      // AND THE ROW STAYS OFF THE WORKLIST. `DEAD` is the list of customers who wrote and were never
      // answered, and a colleague's own reply belongs on no such list — recovering its memory must
      // not put it there.
      expect((await statusOf(rowId)).status).toBe("PROCESSED");

      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "HUMAN_REPLY_RECOVERY" },
      });
      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
      await clearFlowLog(suDb, { tenantId });
    },
  );

  // The update that brought a voice note is terminal once closed, and nothing else revisits a
  // PROCESSED row: closed without its recovery, the note would be out of memory for good. The close and
  // the arm are one write, so an arm that fails leaves the row for the next pass.
  test("an owed-reply-audio strand whose recovery cannot be armed stays for the next pass", async () => {
    const convId = 8980;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      humanReplyShape: "composer",
      humanReplyMessageId: 7280 + convId,
      event: "message_updated",
    });
    const before = (await statusOf(rowId)).status;
    const noRecovery = appDb.$extends({
      query: {
        schedulerJob: {
          $allOperations({ args, query }) {
            if (JSON.stringify(args).includes("HUMAN_REPLY_RECOVERY"))
              throw new Error("injected: scheduler unavailable");
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    const failed = await sweepStrandedDeliveries({
      tenantId,
      base: noRecovery,
    });
    expect(failed.owedReplyAudio).toBe(0);
    expect((await statusOf(rowId)).status).toBe(before);

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.owedReplyAudio).toBe(1);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "HUMAN_REPLY_RECOVERY",
          dedupeKey: humanReplyRecoveryDedupeKey(rowId),
        },
      }),
    ).toBe(1);

    await suDb.schedulerJob.deleteMany({
      where: { tenantId, kind: "HUMAN_REPLY_RECOVERY" },
    });
    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    await clearFlowLog(suDb, { tenantId });
  });

  // NOTE: A LINE THAT NAMES NO REPLY gets no job, whatever the tempting reading ("a stranded
  // `message_created`, re-read the message"). `human_reply_message_id` is NULL by construction for
  // our own bot's output, a private note and a reaction, and that is what keeps them out.
  test("a strand that names no reply arms no memory recovery", async () => {
    const convId = 8974;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      humanReplyShape: "composer",
      humanReplyMessageId: null,
    });

    await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId, kind: "HUMAN_REPLY_RECOVERY" },
      }),
    ).toBe(0);

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    await clearFlowLog(suDb, { tenantId });
  });

  // NOTE: The same two strands on an observer whose claim recorded that its route remembers nothing
  // (an observer on an inbox with no responder of ours). Neither is closed as benign on that value:
  // a failed arm writes the same `false` before the row settles, so a strand cannot tell "owed
  // nothing" from "failed". The reply keeps its verdict and its line, which says what the claim
  // recorded instead of asserting a loss; the transcription is still replayed, and the replay
  // settles the harmless kind.
  test("an observer's strands on a route that remembers nothing are still reported and replayed, and the reply's line says what the claim recorded", async () => {
    const replyConv = 8910;
    const transcriptionConv = 8911;
    await seedConversation(replyConv);
    await seedConversation(transcriptionConv);
    const replyRow = await seedStrandedDelivery({
      conversationId: replyConv,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      humanReplyShape: "composer",
      routeObserved: true,
      routeRemembers: false,
    });
    const transcriptionRow = await seedStrandedDelivery({
      conversationId: transcriptionConv,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      event: "message_updated",
      inboundMessageId: 9943,
      routeObserved: true,
      routeRemembers: false,
    });

    const warn = spyOn(logger, "warn");
    let counts: Awaited<ReturnType<typeof sweepStrandedDeliveries>>;
    let said: string[];
    try {
      counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
      said = warn.mock.calls.map((c) => JSON.stringify(c));
    } finally {
      warn.mockRestore();
    }
    expect(counts.observerStrands).toBe(1);
    expect(counts.owedTranscription).toBe(1);
    expect(counts.closed).toBe(0);
    expect(counts.lost).toBe(0);
    expect((await statusOf(replyRow)).status).toBe("PROCESSED");
    expect((await statusOf(transcriptionRow)).status).toBe("DEAD");
    const replyLines = said.filter(
      (c) =>
        c.includes("stranded on an observer's route") &&
        c.includes(`"${replyConv}"`),
    );
    expect(replyLines).toHaveLength(1);
    expect(replyLines[0]).toContain("the route remembers nothing");
    expect(replyLines[0]).not.toContain("never folded it into its memory");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "TAKEOVER_RECOVERY",
          dedupeKey: takeoverRecoveryDedupeKey(replyRow),
        },
      }),
    ).toBe(0);
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(transcriptionRow),
        },
      }),
    ).toBe(1);

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [replyRow, transcriptionRow] } },
    });
  });

  // NOTE: The `message_updated` that carried a voice note's transcription, stranded between the
  // claim and the arm. Wherever no turn runs at creation it is the only readable form of that
  // message, so `no-message` would silently lose what the customer said, and `lost` is wrong the
  // other way: these routes were never going to reply. The row is DEAD because the delivery replay
  // claims from DEAD (it leaves on the next tick); what must not happen is the loss ALERT. A
  // GENUINE LOSS rides along, seeded older so the batch's `received_at` order decides it second:
  // once its line lands, the transcription row's would have too, so one line is a measurement and
  // not a timeout.
  test("a stranded transcription is armed for replay without paging anyone", async () => {
    const transcriptionConv = 8908;
    const lossConv = 8909;
    await seedConversation(transcriptionConv);
    await seedConversation(lossConv);
    const rowId = await seedStrandedDelivery({
      conversationId: transcriptionConv,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      event: "message_updated",
      inboundMessageId: 9941,
    });
    const lossRowId = await seedStrandedDelivery({
      conversationId: lossConv,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: 9942,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.owedTranscription).toBe(1);
    expect(counts.lost).toBe(1);
    expect(counts.closed).toBe(0);
    expect((await statusOf(rowId)).status).toBe("DEAD");
    expect((await statusOf(lossRowId)).status).toBe("DEAD");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
      }),
    ).toBe(1);
    // The rider's line landed; the transcription row's did not, which is the whole assertion.
    expect(await deliveryLinesFor(lossConv, 1)).toBe(1);
    expect(await deliveryLinesFor(transcriptionConv)).toBe(0);

    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [rowId, lossRowId] } },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  // NOTE: The same colleague's reply, on a row the claim never reached: INSERT wrote the shape and
  // not the role, because the claim is what writes it. This pass cannot tell a watcher's route from
  // the responder's, and each guess costs something different, so it does both: the takeover is
  // armed (`recover-takeover` answers `not-owed` where it was not due), and the gap is reported,
  // which reading the row as the responder's would skip.
  test("a reply stranded before its route was named is armed AND reported", async () => {
    const convId = 8872;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 3,
      // Never claimed: nothing stated the role, and nothing could have.
      status: "PENDING",
      humanReplyShape: "composer",
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.roleUnstated).toBe(1);
    // Not folded into either neighbour: `owed` would say the takeover was owed, `closed` would say
    // nothing was outstanding, and this row is the one where neither is known.
    expect(counts.owed).toBe(0);
    expect(counts.observerStrands).toBe(0);
    expect(counts.closed).toBe(0);
    expect(counts.lost).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    // Armed, unlike `observer-strand`, because the responder's route is the common one and refusing
    // there costs a real handover.
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "TAKEOVER_RECOVERY",
          dedupeKey: takeoverRecoveryDedupeKey(rowId),
        },
      }),
    ).toBe(1);

    await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
  });

  // AND THE LINE DOES NOT CLAIM AN ARMING THAT DID NOT HAPPEN. The row is PROCESSED by then and
  // nothing revisits it, so this line is its only record, and it must not tell an operator a
  // takeover was armed on the one reading where they have to act themselves. The arming is refused
  // by a trigger on its scheduler row.
  test("the reply-stranded line says whether the takeover was actually armed", async () => {
    const convId = 8963;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 3,
      status: "PENDING",
      humanReplyShape: "composer",
    });
    const warnings = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const counts = await withTrigger(
        {
          table: "scheduler_jobs",
          event: "INSERT",
          when: `NEW.tenant_id = ${tenantId} AND NEW.kind::text = 'TAKEOVER_RECOVERY'`,
          body: "RAISE EXCEPTION 'takeover not armed';",
        },
        () => sweepStrandedDeliveries({ tenantId, base: appDb }),
      );
      expect(counts.roleUnstated).toBe(1);
      expect((await statusOf(rowId)).status).toBe("PROCESSED");
      const line = warnings.mock.calls
        .map((c) => c.map(String).join(" "))
        .find((m) => m.includes("BEFORE anything named its route"));
      expect(line).toContain("A takeover COULD NOT BE ARMED");
      expect(line).not.toContain("A takeover is armed");
    } finally {
      warnings.mockRestore();
      await suDb.chatwootWebhookDelivery.delete({ where: { id: rowId } });
    }
  });

  test("a strand that owed a takeover is closed, unreported, and armed for recovery", async () => {
    // The row a process death leaves when its delivery carried a COLLEAGUE's reply:
    // `message_created`, no inbound message id, and the payload's shape. Three assertions, each a
    // way the neighbouring verdicts are wrong here: PROCESSED and not DEAD (a colleague's reply
    // belongs on no loss worklist), no line (`writeFlowEvent` DISPATCHES as it writes, so a line
    // would page about a message nobody lost), and the recovery armed. A genuine LOSS rides along,
    // seeded OLDER so the batch's `received_at` order decides it second: once its line lands, a
    // line for the owed row would have too, so reading zero is a measurement and not a timeout.
    const owedConv = 8901;
    const lossConv = 8904;
    await seedConversation(owedConv);
    await seedConversation(lossConv);
    const rowId = await seedStrandedDelivery({
      conversationId: owedConv,
      ageMs: STALE_MS * 3,
      claimedAgoMs: STALE_MS * 3,
      humanReplyShape: "composer",
    });
    const lossRowId = await seedStrandedDelivery({
      conversationId: lossConv,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: 9931,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.owed).toBe(1);
    expect(counts.lost).toBe(1);
    // And not folded into `closed` either: the two are opposite outcomes wearing the same terminal
    // state, and a caller reading `closed` would be told nothing was outstanding.
    expect(counts.closed).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect((await statusOf(lossRowId)).status).toBe("DEAD");

    const job = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "TAKEOVER_RECOVERY",
        dedupeKey: takeoverRecoveryDedupeKey(rowId),
      },
      select: { status: true, payload: true },
    });
    expect(job?.status).toBe("PENDING");
    // A bigint does not survive JSON, so the id is carried as a string and the handler parses it
    // back. Asserted because a payload that says `{}` costs nothing at arming time and loses the
    // recovery at claim time.
    expect(
      (job?.payload as Record<string, unknown> | undefined)?.deliveryRowId,
    ).toBe(String(rowId));
    // No DELIVERY_RECOVERY for the owed row, which is the other half of "not `lost`": that kind
    // spends a model turn, and the reply it would answer was ours. The loss row legitimately has
    // one, so this is asked by dedupe key rather than by count.
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "DELIVERY_RECOVERY",
          dedupeKey: deliveryRecoveryDedupeKey(rowId),
        },
      }),
    ).toBe(0);

    const owedRow = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: owedConv },
      select: { id: true },
    });
    const lossRow = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: lossConv },
      select: { id: true },
    });
    // The control: the loss line, which the sweep wrote after the owed row was decided.
    expect(await deliveryLines(lossRow.id)).toHaveLength(1);
    // And the measurement, taken with no wait of its own.
    expect(
      await flowLogRows(suDb, {
        orderBy: { id: "asc" },
        where: { tenantId, stage: "delivery", conversationId: owedRow.id },
        select: { level: true },
      }),
    ).toHaveLength(0);

    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
    await suDb.chatwootWebhookDelivery.deleteMany({
      where: { id: { in: [rowId, lossRowId] } },
    });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a strand carrying a customer message is a LOSS even when it also owed a takeover", async () => {
    // The other direction of the same column, and the reason the shape is read only from the arm
    // that was already answering benign. A row with an inbound message is a customer nobody
    // answered, whatever else the delivery owed — and the recovery for THAT re-runs the delivery
    // path, which runs the takeover on its way through.
    const convId = 8902;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
      inboundMessageId: 9921,
      humanReplyShape: "composer",
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.lost).toBe(1);
    expect(counts.owed).toBe(0);
    expect((await statusOf(rowId)).status).toBe("DEAD");
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId, kind: "TAKEOVER_RECOVERY" },
      }),
    ).toBe(0);

    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
    await suDb.chatwootWebhookDelivery.deleteMany({ where: { id: rowId } });
    await clearFlowLog(suDb, { tenantId });
  });

  test("a strand that owed nothing is still closed with no recovery at all", async () => {
    // The control the two cases above are measured against: the same row without the column, which
    // is our own reply coming back around and every row an older build wrote. It must keep the
    // behaviour it has — closed, silent, and nothing armed.
    const convId = 8903;
    await seedConversation(convId);
    const rowId = await seedStrandedDelivery({
      conversationId: convId,
      ageMs: STALE_MS * 2,
      claimedAgoMs: STALE_MS * 2,
    });

    const counts = await sweepStrandedDeliveries({ tenantId, base: appDb });
    expect(counts.closed).toBe(1);
    expect(counts.owed).toBe(0);
    expect((await statusOf(rowId)).status).toBe("PROCESSED");
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId, kind: "TAKEOVER_RECOVERY" },
      }),
    ).toBe(0);

    await suDb.chatwootWebhookDelivery.deleteMany({ where: { id: rowId } });
  });

  test("stamps the claim, so the sweep dates the ATTEMPT and not the receipt", async () => {
    // Written by tx1, through the real path. Without it the sweep has only `received_at` to judge a
    // PROCESSING row by, and a redelivery that claims a long-stranded PENDING row would be reported
    // as a lost message the instant it started working.
    const convId = 8809;
    await seedConversation(convId);
    const row = await deliverThrough(convId, 9711, "incoming");
    expect(row.claimedAt).not.toBeNull();
    // At or after the receipt: it is a later event on the same row, never a copy of the receipt.
    const claimedAt = row.claimedAt;
    if (claimedAt === null) throw new Error("the claim was not stamped");
    expect(claimedAt.getTime()).toBeGreaterThanOrEqual(
      row.receivedAt.getTime(),
    );
  });

  test("the ledger records WHAT the delivery owed, at insert (issue #439)", async () => {
    // The bridge the whole recovery stands on, and the one thing no later pass can reconstruct: the
    // ledger deliberately stores no event body, so a delivery stranded before its takeover leaves
    // only what the INSERT wrote. This runs the real receiver on the three shapes an outgoing
    // `message_created` can have and reads the column back.
    const convId = 8905;
    await seedConversation(convId);

    // A colleague typing in the CRM: sender-typed `user`, which needs no inbox to be sure of.
    const composer = await deliverThrough(convId, 9941, "outgoing", {
      sender: { id: 5, name: "Ana", type: "user" },
      deliveryId: `owed-composer-${process.pid}`,
    });
    expect(composer.humanReplyShape).toBe("composer");
    // NOTE: And WHICH message it was, the coordinate the recovery's fence orders by. Written beside
    // the shape and from the same answer, so a row can never say a takeover was owed while leaving
    // the fence blank.
    expect(composer.humanReplyMessageId).toBe(9941);
    // A reply typed on the paired phone, which the fork stores sender-less with the session marker.
    // Stored as a SHAPE and not as a verdict: whether it is a person or an echo of our own reply is
    // a question about the inbox's provider, and the recovery asks that one.
    const device = await deliverThrough(convId, 9942, "outgoing", {
      sender: null,
      contentAttributes: {
        external_created_at: Math.floor(Date.now() / 1000),
        external_sender_name: "WhatsApp",
      },
      deliveryId: `owed-device-${process.pid}`,
    });
    expect(device.humanReplyShape).toBe("device");
    expect(device.humanReplyMessageId).toBe(9942);
    // Our own reply coming back around. Same event, same direction, and nothing owed — the case the
    // classifier has always read as benign and still must.
    const ours = await deliverThrough(convId, 9943, "outgoing", {
      sender: { id: 9, name: "Atendente", type: "agent_bot" },
      deliveryId: `owed-bot-${process.pid}`,
    });
    expect(ours.humanReplyShape).toBeNull();
    // Nothing owed, nothing to order: the message id is recorded only where a takeover was.
    expect(ours.humanReplyMessageId).toBeNull();
    // And the customer's own message, which owes a TURN and not a side effect.
    const incoming = await deliverThrough(convId, 9944, "incoming", {
      deliveryId: `owed-incoming-${process.pid}`,
    });
    expect(incoming.humanReplyShape).toBeNull();
    expect(incoming.humanReplyMessageId).toBeNull();
    expect(incoming.inboundMessageId).toBe(9944);
  });

  async function deliverThrough(
    convId: number,
    messageId: number,
    direction: "incoming" | "outgoing",
    over: {
      event?: string;
      deliveryId?: string;
      // Who holds the conversation, when it is not our bot. A human by default.
      assignee?: { type: string; id: number };
      // Who WROTE the message, when it is not the contact — an operator typing in the composer
      // (`type: "user"`) or our own bot's reply coming back (`type: "agent_bot"`).
      sender?: { id: number; name: string; type: string | null } | null;
      contentAttributes?: Record<string, unknown>;
    } = {},
  ) {
    const n = normalizeChatwootEvent({
      event: over.event ?? "message_created",
      id: messageId,
      private: false,
      content: "oi",
      message_type: direction,
      sender:
        over.sender === undefined
          ? { id: 77, name: "Cliente", type: null }
          : over.sender,
      ...(over.contentAttributes
        ? { content_attributes: over.contentAttributes }
        : {}),
      conversation: {
        id: convId,
        inbox_id: CHATWOOT_INBOX_ID,
        // Held by a human, so the delivery takes the gate's exit and spends no model call. What is
        // asserted is the LEDGER INSERT, which happens before any of that.
        status: "open",
        contact_inbox: { id: 61_000 + convId },
        meta: {
          assignee_type: over.assignee?.type ?? "User",
          assignee: { id: over.assignee?.id ?? 5, name: "Ana" },
          sender: { id: 77, name: "Cliente" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("payload did not normalize");
    const deliveryId =
      over.deliveryId ?? `sweep-real-${process.pid}-${messageId}`;
    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: AGENT_BOT_ID,
      normalized: n,
      base: appDb,
    });
    return suDb.chatwootWebhookDelivery.findFirstOrThrow({
      where: { tenantId, deliveryId },
      select: {
        conversationId: true,
        inboundMessageId: true,
        claimedAt: true,
        receivedAt: true,
        humanReplyShape: true,
        humanReplyMessageId: true,
      },
    });
  }
});
