import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import {
  followUpDedupeKey,
  retireAttendedRedirectFollowUp,
} from "@/modules/channel-redirect/followup";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// A person who takes either half of a redirect episode ends its sequence for good. The stages ask who
// holds the conversations when they run, so a visit that starts and ends between two of them is only
// visible here, on the webhook.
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

const WIDGET_INBOX = 61;
const ENTRY_INBOX = 62;
const WIDGET_CONV = 6100;
const OTHER_WIDGET_CONV = 6101;
const ENTRY_CONV = 6201;
const OTHER_ENTRY_CONV = 6202;

let tenantId = 0n;
let instanceId = 0n;
let deliverySeq = 0;
let stamp = Math.floor(Date.now() / 1000);
const realFetch = globalThis.fetch;

const AGENT = { type: "AgentBot", id: 9, name: "Atendente" };
const PERSON = { type: "User", id: 77, name: "Ana" };

function conversation(
  id: number,
  status: string,
  holder: { type: string; id: number; name: string } | null,
  updatedAt = ++stamp,
) {
  const widget = id === WIDGET_CONV || id === OTHER_WIDGET_CONV;
  return {
    id,
    inbox_id: widget ? WIDGET_INBOX : ENTRY_INBOX,
    status,
    contact_inbox: { id: 61_000 + id },
    meta: {
      ...(holder
        ? {
            assignee_type: holder.type,
            assignee: { id: holder.id, name: holder.name },
          }
        : { assignee_type: null, assignee: null }),
      sender: { id: 61, name: "Lead" },
    },
    channel: widget ? "Channel::WebWidget" : "Channel::Whatsapp",
    last_activity_at: Math.floor(Date.now() / 1000) - 600,
    updated_at: updatedAt,
    ...(widget
      ? {
          redirect_origin_display_id:
            id === WIDGET_CONV ? ENTRY_CONV : OTHER_ENTRY_CONV,
        }
      : {}),
  };
}

async function deliver(
  payload: Record<string, unknown>,
  event: string,
  db?: PrismaClient,
) {
  deliverySeq += 1;
  const n = normalizeChatwootEvent({ event, ...payload });
  if (!n) throw new Error("payload did not normalize");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `ra-${process.pid}-${deliverySeq}`,
      event,
      status: "PENDING",
    },
    select: { id: true },
  });
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: 9,
    normalized: n,
    base: db ?? appDb,
  });
}

const keyOf = (conversationId: number) =>
  followUpDedupeKey(chatwootThreadId(tenantId, instanceId, conversationId));

async function arm(
  conversationId: number,
  originDisplayId: number | undefined,
  status: "PENDING" | "CLAIMED" = "PENDING",
) {
  await suDb.schedulerJob.deleteMany({
    where: { tenantId, dedupeKey: keyOf(conversationId) },
  });
  await suDb.schedulerJob.create({
    data: {
      tenantId,
      kind: "REDIRECT_FOLLOWUP",
      dedupeKey: keyOf(conversationId),
      payload: {
        stage: "whatsapp",
        ...(originDisplayId !== undefined ? { originDisplayId } : {}),
      },
      status,
      runAt: new Date(Date.now() + 600_000),
    },
  });
}

async function ladder(conversationId: number) {
  const row = await suDb.schedulerJob.findFirstOrThrow({
    where: { tenantId, dedupeKey: keyOf(conversationId) },
    select: { status: true, payload: true },
  });
  const cancelled =
    (row.payload as { cancelledAt?: unknown } | null)?.cancelledAt != null;
  return `${row.status}${cancelled ? " cancelled" : ""}`;
}

const STATUS = "conversation_status_changed";
const UPDATED = "conversation_updated";

describe.skipIf(!dbUp)(
  "a webhook that shows a person attending ends the redirect sequence",
  () => {
    beforeAll(async () => {
      globalThis.fetch = (async (
        _input: RequestInfo | URL,
        _init?: RequestInit,
      ) =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch;
      const t = await suDb.tenant.create({
        data: { name: "RA", slug: `redirect-attended-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 31,
        baseUrl: "https://chat.ra.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "Você é prestativa.",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: {
            // Debounce ON so the inbound message ARMS a turn instead of running one: the cross-link
            // runs before the debounce gate, and a live turn here would reach a model provider.
            debounce: { enabled: true },
            channelRedirect: {
              enabled: true,
              entryInboxId: ENTRY_INBOX,
              widgetInboxId: WIDGET_INBOX,
            },
          },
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
          webhookRouteTokenHash: `ra-route-${process.pid}`,
          name: "Atendente",
        },
      });
      for (const chatwootInboxId of [WIDGET_INBOX, ENTRY_INBOX]) {
        await suDb.inbox.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootInboxId,
            name: `inbox-${chatwootInboxId}`,
            agentId: agent.id,
          },
        });
      }
    });

    afterAll(async () => {
      globalThis.fetch = realFetch;
      if (!dbUp) return;
      for (const table of [
        "execution_logs",
        "scheduler_jobs",
        "chatwoot_webhook_deliveries",
        "conversations",
        "contacts",
        "inboxes",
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
      await su?.$disconnect();
      await app?.$disconnect();
    });

    // Both episodes belong to one contact, each half with the agent, both ladders armed.
    beforeEach(async () => {
      for (const id of [
        ENTRY_CONV,
        OTHER_ENTRY_CONV,
        WIDGET_CONV,
        OTHER_WIDGET_CONV,
      ])
        await deliver(conversation(id, "pending", AGENT), UPDATED);
      await arm(WIDGET_CONV, ENTRY_CONV);
      await arm(OTHER_WIDGET_CONV, OTHER_ENTRY_CONV);
    });

    test("a person takes the chat and leaves before the next stage", async () => {
      await deliver(conversation(WIDGET_CONV, "open", PERSON), STATUS);
      await deliver(conversation(WIDGET_CONV, "pending", AGENT), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("DONE cancelled");
      expect(await ladder(OTHER_WIDGET_CONV)).toBe("PENDING");
    });

    test("a person takes the WhatsApp half: only the chat paired with it stops", async () => {
      await deliver(conversation(ENTRY_CONV, "open", PERSON), STATUS);
      await deliver(conversation(ENTRY_CONV, "pending", AGENT), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("DONE cancelled");
      expect(await ladder(OTHER_WIDGET_CONV)).toBe("PENDING");
    });

    test("a person assigned without a status change counts", async () => {
      await deliver(conversation(WIDGET_CONV, "pending", PERSON), UPDATED);
      expect(await ladder(WIDGET_CONV)).toBe("DONE cancelled");
    });

    test("the team's queue counts, whoever it is assigned to", async () => {
      await deliver(conversation(ENTRY_CONV, "open", null), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("DONE cancelled");
    });

    test("a stage already running is retired too", async () => {
      await arm(WIDGET_CONV, ENTRY_CONV, "CLAIMED");
      await deliver(conversation(ENTRY_CONV, "open", PERSON), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("DONE cancelled");
    });

    // The person has left and the customer wrote again, which armed a new sequence: the webhook of the
    // visit arrives only now, behind the one that ended it.
    test.each([WIDGET_CONV, ENTRY_CONV])(
      "a late webhook of a finished visit leaves the new sequence alone (conv %i)",
      async (id) => {
        const visit = conversation(id, "open", PERSON);
        await deliver(conversation(id, "pending", AGENT), STATUS);
        await arm(WIDGET_CONV, ENTRY_CONV);
        await deliver(visit, STATUS);
        expect(await ladder(WIDGET_CONV)).toBe("PENDING");
      },
    );

    // What a delivery saw can be behind the row by the time it gets here: the row decides.
    test("a row that went back to the agent meanwhile keeps its sequence", async () => {
      const retired = await retireAttendedRedirectFollowUp({
        tenantId,
        instanceId,
        conversationId: ENTRY_CONV,
        base: appDb,
      });
      expect(retired).toBe(0);
      expect(await ladder(WIDGET_CONV)).toBe("PENDING");
    });

    test("a conversation with the agent, or resolved, ends nothing", async () => {
      await deliver(conversation(WIDGET_CONV, "pending", AGENT), UPDATED);
      await deliver(conversation(ENTRY_CONV, "resolved", PERSON), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("PENDING");
    });

    test("a ladder that names no WhatsApp half is not guessed at", async () => {
      await arm(WIDGET_CONV, undefined);
      await deliver(conversation(ENTRY_CONV, "open", PERSON), STATUS);
      expect(await ladder(WIDGET_CONV)).toBe("PENDING");
    });
  },
);
