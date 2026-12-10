import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import { clearMediaAnnotations } from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { closeLateNotesFoldedIn } from "@/modules/chatwoot/delivery-sweep";
import { turnReadsMedia } from "@/modules/chatwoot/media-reader";
import { admitCustomerMedia } from "@/modules/contact-auth/media-admission";
import { readContactAuthConfig } from "@/modules/contact-auth/settings";
import {
  clearContactAuthState,
  mediaAdmissionKey,
  mediaAlreadyAdmitted,
  rememberMediaAdmission,
} from "@/modules/contact-auth/state";
import { reengageConversation } from "@/modules/conversations/reengage";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// The one admission every reader of a customer's media asks before sending it to a provider
// (`admitCustomerMedia`): its contract on its own, and the operator's re-engage reading through it.
// The vision is on and has no credential, so an attempted read leaves a `vision` stage line without
// a provider (as in reengage-vision.test.ts): counting the lines counts the reads.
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
let agentId = 0n;
let contactId = 0n;
let authKeyId = 0n;
const INBOX = 7;

type Answer = "allowed" | "denied" | "error";
const answers: Answer[] = [];
let authCalls = 0;
// Before answering, it runs what the test puts here: a refusal landing during the round trip.
let duringAsk: (() => Promise<void>) | null = null;
const contactAuthFetch = (async () => {
  authCalls += 1;
  if (duringAsk) await duringAsk();
  const answer = answers.shift() ?? "allowed";
  // The gate's contract: a 401 is a denial, a 5xx is no answer.
  return answer === "error"
    ? new Response("down", { status: 500 })
    : answer === "denied"
      ? new Response("no", { status: 401 })
      : new Response(JSON.stringify({ authorized: true }), { status: 200 });
}) as unknown as typeof fetch;

function ctx(): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function gate() {
  return readContactAuthConfig({
    contactAuth: {
      enabled: true,
      url: "https://203.0.113.9:9443/check",
      credentialRef: `vault:${authKeyId}`,
      handoffEnabled: false,
    },
  });
}

async function seedConversation(convId: number): Promise<bigint> {
  const c = await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: "pending",
      inboxId: inboxDbId,
      contactId,
      threadId: `${tenantId}:${instanceId}:${convId}`,
      lastEventAt: new Date(),
    },
  });
  return c.id;
}

async function markOf(convDbId: bigint): Promise<bigint | null> {
  return (
    await suDb.conversation.findUniqueOrThrow({
      where: { id: convDbId },
      select: { mediaRefusedThroughMessageId: true },
    })
  ).mediaRefusedThroughMessageId;
}

function ask(convId: number, convDbId: bigint, messageId: number) {
  return admitCustomerMedia({
    tenantId,
    instanceId,
    chatwootConversationId: convId,
    conversationDbId: convDbId,
    contactDbId: contactId,
    messageId,
    messageText: null,
    agentId,
    inboxDbId,
    chatwootInboxId: INBOX,
    channelType: "Channel::Whatsapp",
    cfg: gate(),
    base: appDb,
    fetchImpl: contactAuthFetch,
    sleep: async () => {},
  });
}

describe.skipIf(!dbUp)("the admission of a customer's media", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "CMA", slug: `cma-${process.pid}` },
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
    authKeyId = (
      await suDb.vaultEntry.create({
        data: {
          tenantId,
          name: "auth-key",
          kind: "bearer_token",
          secret: encryptJson("AUTH"),
        },
        select: { id: true },
      })
    ).id;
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
        settings: {
          vision: { enabled: true, provider: "openai" },
          contactAuth: {
            enabled: true,
            url: "https://203.0.113.9:9443/check",
            credentialRef: `vault:${authKeyId}`,
            handoffEnabled: false,
          },
        },
      },
    });
    agentId = agent.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agent.id,
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `cma-route-${process.pid}`,
        name: "Atendente",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX,
        name: "Suporte",
        agentId: agent.id,
        channelType: "Channel::Whatsapp",
      },
    });
    inboxDbId = inbox.id;
    contactId = (
      await suDb.contact.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootContactId: 501,
          name: "Cliente",
          phone: "+5511966665555",
        },
        select: { id: true },
      })
    ).id;
  });

  beforeEach(() => {
    clearMediaAnnotations();
    clearContactAuthState();
    answers.length = 0;
    authCalls = 0;
    duringAsk = null;
  });

  afterAll(async () => {
    clearMediaAnnotations();
    clearContactAuthState();
    if (tenantId) {
      await clearFlowLog(suDb, { tenantId });
      for (const table of [
        "audit_logs",
        "llm_usage",
        "conversations",
        "contacts",
        "inboxes",
        "agents",
        "vault_entries",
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

  test("the gate's allow admits the message and is kept for this agent", async () => {
    const id = await seedConversation(1201);
    answers.push("allowed");
    expect(await ask(1201, id, 11)).toBe(true);
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(tenantId, instanceId, 11, agentId),
      ),
    ).toBe(true);
    expect(await markOf(id)).toBeNull();
  });

  test("an explicit no raises the refusal mark", async () => {
    const id = await seedConversation(1202);
    answers.push("denied");
    expect(await ask(1202, id, 12)).toBe(false);
    expect(await markOf(id)).toBe(12n);
  });

  test("an endpoint that does not answer leaves it undecided and writes nothing", async () => {
    const id = await seedConversation(1203);
    answers.push("error");
    expect(await ask(1203, id, 13)).toBeNull();
    expect(await markOf(id)).toBeNull();
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(tenantId, instanceId, 13, agentId),
      ),
    ).toBe(false);
  });

  test("a refusal that lands during the round trip wins over the allow", async () => {
    const id = await seedConversation(1204);
    answers.push("allowed");
    duringAsk = async () => {
      await suDb.conversation.update({
        where: { id },
        data: { mediaRefusedThroughMessageId: 20 },
      });
    };
    expect(await ask(1204, id, 14)).toBe(false);
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(tenantId, instanceId, 14, agentId),
      ),
    ).toBe(false);
  });

  test("this agent's cached yes answers without asking", async () => {
    const id = await seedConversation(1205);
    rememberMediaAdmission(
      mediaAdmissionKey(tenantId, instanceId, 15, agentId),
    );
    expect(await ask(1205, id, 15)).toBe(true);
    expect(authCalls).toBe(0);
  });

  test("the mark wins over a cached yes", async () => {
    const id = await seedConversation(1206);
    await suDb.conversation.update({
      where: { id },
      data: { mediaRefusedThroughMessageId: 16 },
    });
    rememberMediaAdmission(
      mediaAdmissionKey(tenantId, instanceId, 16, agentId),
    );
    expect(await ask(1206, id, 16)).toBe(false);
    expect(authCalls).toBe(0);
  });

  // A late voice note's refusal decides only once written: a denial whose mark the conversation
  // could not store leaves the note undecided, while any other message stays refused.
  test.each([
    ["a late note", true, null],
    ["any other message", false, false],
  ] as const)(
    "a denial whose mark cannot be written: %s",
    async (_label, lateNote, expected) => {
      const convId = lateNote ? 1220 : 1221;
      const id = await seedConversation(convId);
      await suDb.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cma_refusal_fails_${convId}() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'injected'; END $$ LANGUAGE plpgsql`);
      await suDb.$executeRawUnsafe(`CREATE TRIGGER cma_refusal_fails_${convId} BEFORE UPDATE OF media_refused_through_message_id
        ON conversations FOR EACH ROW WHEN (NEW.chatwoot_conversation_id = ${convId}) EXECUTE FUNCTION cma_refusal_fails_${convId}()`);
      answers.push("denied");
      try {
        expect(
          await admitCustomerMedia({
            tenantId,
            instanceId,
            chatwootConversationId: convId,
            conversationDbId: id,
            contactDbId: contactId,
            messageId: 21,
            messageText: null,
            agentId,
            inboxDbId,
            chatwootInboxId: INBOX,
            channelType: "Channel::Whatsapp",
            cfg: gate(),
            base: appDb,
            fetchImpl: contactAuthFetch,
            sleep: async () => {},
            lateNote,
          }),
        ).toBe(expected);
        expect(await markOf(id)).toBeNull();
      } finally {
        await suDb.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS cma_refusal_fails_${convId} ON conversations`,
        );
        await suDb.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS cma_refusal_fails_${convId}()`,
        );
      }
    },
  );

  // The operator's click asks the gate for the tail first: its explicit no is the contact's
  // refusal, and raises the mark through the tail's newest message as a live refusal does. No
  // answer writes nothing, and neither does an endpoint's no to an ask without the text it is sent.
  // The agent's rule reads no text, so its no still raises the mark.
  test.each([
    ["refuses", "denied", 2n, false, false, 1230],
    ["does not answer", "error", null, false, false, 1231],
    [
      "refuses an ask without the text it is sent",
      "denied",
      null,
      true,
      false,
      1232,
    ],
    [
      "refuses by the agent's rule, the endpoint sent text",
      "denied",
      2n,
      true,
      true,
      1233,
    ],
  ] as const)(
    "the re-engage's own gate %s: the tail's media is not read",
    async (_label, turnGate, expectedMark, includeMessageText, byRule, convId) => {
      const id = await seedConversation(convId);
      const before = await suDb.agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { settings: true },
      });
      const settings = before.settings as Record<
        string,
        Record<string, unknown>
      >;
      if (includeMessageText)
        await suDb.agent.update({
          where: { id: agentId },
          data: {
            settings: {
              ...settings,
              contactAuth: {
                ...settings.contactAuth,
                includeMessageText: true,
                ...(byRule
                  ? { rule: { kind: "label", label: "nenhuma-conversa-tem" } }
                  : {}),
              },
            } as never,
          },
        });
      await clearFlowLog(suDb, { tenantId });
      if (!byRule) answers.push(turnGate);
      const image = (n: number) => ({
        id: n,
        content: "",
        message_type: 0,
        private: false,
        attachments: [
          {
            id: 10 + n,
            file_type: "image",
            data_url: `https://chat.example.com/a/${10 + n}.png`,
          },
        ],
      });
      const client = {
        getMessages: async () => ({ payload: [image(1), image(2)] }),
        sendMessage: async () => ({}),
        toggleTyping: async () => ({}),
      } as unknown as ChatwootClient;
      const res = await reengageConversation(
        ctx(),
        id,
        {
          makeModel: () => new FakeListChatModel({ responses: ["Certo."] }),
          makeClient: async () => client,
          checkpointer: new MemorySaver(),
          contactAuthFetch,
        },
        appDb,
      );
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: before.settings as never },
      });
      expect(res.outcome).toBe("not-authorized");
      const reads = await flowLogRows(suDb, {
        where: { tenantId, conversationId: id, stage: "vision" },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      expect(reads.length).toBe(0);
      expect(await markOf(id)).toBe(expectedMark);
    },
  );
  // An endpoint sent each message's text that finds no identity to ask about refuses the contact,
  // not the missing text: that no raises the mark like any other.
  test("the re-engage's gate finds no identity on an ask that sends text: the mark is raised", async () => {
    const id = await seedConversation(1234);
    const anonymous = await suDb.contact.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootContactId: 502,
        name: "Sem contato",
      },
      select: { id: true },
    });
    await suDb.conversation.update({
      where: { id },
      data: { contactId: anonymous.id },
    });
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    const settings = before.settings as Record<string, Record<string, unknown>>;
    await suDb.agent.update({
      where: { id: agentId },
      data: {
        settings: {
          ...settings,
          contactAuth: { ...settings.contactAuth, includeMessageText: true },
        } as never,
      },
    });
    const image = (n: number) => ({
      id: n,
      content: "",
      message_type: 0,
      private: false,
      attachments: [
        {
          id: 10 + n,
          file_type: "image",
          data_url: `https://chat.example.com/a/${10 + n}.png`,
        },
      ],
    });
    const client = {
      getMessages: async () => ({ payload: [image(1), image(2)] }),
      sendMessage: async () => ({}),
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    try {
      const res = await reengageConversation(
        ctx(),
        id,
        {
          makeModel: () => new FakeListChatModel({ responses: ["Certo."] }),
          makeClient: async () => client,
          checkpointer: new MemorySaver(),
          contactAuthFetch,
        },
        appDb,
      );
      expect(res.outcome).toBe("not-authorized");
      expect(authCalls).toBe(0);
      expect(await markOf(id)).toBe(2n);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: before.settings as never },
      });
    }
  });
  // A turn's gate records its refusal where the election cannot be read: in doubt the refusal is
  // kept, as a live refusal keeps it. A reader in doubt still reads nothing.
  test("an unreadable election counts as reading only where a refusal is recorded", async () => {
    const down = new Proxy(
      {},
      {
        get: () => {
          throw new Error("database down");
        },
      },
    ) as PrismaClient;
    expect(await turnReadsMedia(tenantId, inboxDbId, 1240, agentId, down)).toBe(
      false,
    );
    expect(
      await turnReadsMedia(tenantId, inboxDbId, 1240, agentId, down, true),
    ).toBe(true);
  });
  // A turn that heard a late voice note closes only that note's row put back for its recovery, on
  // the turn's own route: a reading in flight, another route's memory, a creation or another
  // message keep their own close.
  test.each([
    ["the note's row, dead, on this route", {}, "PROCESSED"],
    ["a row being read", { status: "PROCESSING" as const }, "PROCESSING"],
    ["another bot's route", { routeAgentBotId: 98 }, "DEAD"],
    ["a watcher's route", { routeObserved: true }, "DEAD"],
    ["the message's creation", { event: "message_created" }, "DEAD"],
    ["an update that is no late note", { lateMediaUnread: null }, "DEAD"],
    ["another message", { inboundMessageId: 32 }, "DEAD"],
  ] as const)(
    "a turn that heard a late note closes: %s",
    async (label, over, expected) => {
      const row = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `cma-late-${process.pid}-${label}`,
          event: "message_updated",
          status: "DEAD",
          conversationId: 1250,
          inboundMessageId: 31,
          routeAgentBotId: 9,
          lateMediaUnread: true,
          payload: "body",
          ...over,
        },
        select: { id: true },
      });
      try {
        await closeLateNotesFoldedIn({
          tenantId,
          instanceId,
          conversationId: 1250,
          routeAgentBotId: 9,
          messageIds: [31],
          base: appDb,
        });
        const after = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: row.id },
          select: { status: true, turnCovered: true, payload: true },
        });
        expect(after.status).toBe(expected);
        expect(after.payload).toBe(expected === "PROCESSED" ? null : "body");
        expect(after.turnCovered).toBe(expected === "PROCESSED" ? true : null);
      } finally {
        await suDb.chatwootWebhookDelivery.delete({ where: { id: row.id } });
      }
    },
  );
});
