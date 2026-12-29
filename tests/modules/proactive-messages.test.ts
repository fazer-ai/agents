import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  type BaseMessage,
  HumanMessage,
  RemoveMessage,
} from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { ingestMessageIntoThread } from "@/graph/ingest";
import { INGEST_ID_WINDOW } from "@/graph/ingest-dedup";
import { armIngest, ingestHandler } from "@/graph/ingest-job";
import {
  isProactiveRecord,
  proactiveRecordMessage,
  proactiveRecordOpen,
} from "@/graph/markers";
import { loadAgentConfig } from "@/graph/prepare";
import { readTurnClaim } from "@/graph/thread-claim";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  ChatwootApiError,
  type ChatwootClient,
} from "@/modules/chatwoot/client";
import { mirrorChatwootEvent } from "@/modules/chatwoot/mirror";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import { ensureConversationRef } from "@/modules/integrations/conversation-ref";
import { createIntegrationInstance } from "@/modules/integrations/service";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import {
  proactiveMessageCreate,
  proactiveMessageDispatches,
  proactiveMessageUpdate,
} from "@/modules/mcp/proactive-messages";
import type { ProactiveChannel } from "@/modules/proactive-messages/channel";
import {
  chatwootProactiveChannel,
  PROACTIVE_AT_ATTRIBUTE,
} from "@/modules/proactive-messages/chatwoot-channel";
import { CustomerHolds } from "@/modules/proactive-messages/customer-hold";
import type { ProactiveDefinitionWrite } from "@/modules/proactive-messages/definition";
import {
  observeProactiveDelivery,
  PROACTIVE_MESSAGE_KIND,
  PROACTIVE_TURN_WAIT_MAX_MS,
  type ProactiveDispatchDeps,
  runProactiveDispatch,
} from "@/modules/proactive-messages/dispatch";
import { PROACTIVE_PROMPT_SECTION } from "@/modules/proactive-messages/record";
import {
  createProactiveDefinition,
  deleteProactiveDefinition,
  getProactiveDefinition,
  listProactiveDispatches,
  proactiveMessagesInUse,
  updateProactiveDefinition,
} from "@/modules/proactive-messages/service";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import type { TemplateDefinition } from "@/modules/service-window/service";
import { DEFAULT_SIGNATURE_HEADER } from "@/modules/webhooks/inbound/auth";
import {
  processInboundDelivery,
  receiveInbound,
} from "@/modules/webhooks/inbound/service";
import { testReception } from "@/modules/webhooks/inbound/test-reception";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { until } from "../utils/poll";

// A proactive message end to end (docs/proactive-messages.md): an external system fires a key and a
// phone through the GENERIC receptor, and the template goes out on the conversation Chatwoot would
// put the customer's reply in, past the same gates as a nudge, with a record in the agent's history.
// Real database, the real Chatwoot adapter over an in-memory Chatwoot.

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

const holdConnection = async () => {
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  return client;
};
const testHolds = new CustomerHolds({ connect: holdConnection });

const SLUG = `proactive-${process.pid}`;
const SECRET = "proactive-hmac-secret";
const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

const TEMPLATE: TemplateDefinition = {
  name: "lembrete_consulta",
  language: "pt_BR",
  category: "UTILITY",
  parameterFormat: "NAMED",
  header: null,
  body: "Olá {{nome}}, sua consulta é amanhã às {{horario}}.",
  footer: null,
  buttons: [
    { type: "QUICK_REPLY", text: "Confirmar", url: null },
    { type: "QUICK_REPLY", text: "Remarcar", url: null },
  ],
  examples: { header: [], body: ["Ana", "14:30"], buttons: [] },
};

// An in-memory Chatwoot account: contacts by phone, their conversations, the messages sent.
interface FakeConversation {
  id: number;
  inboxId: number;
  contactId: number;
  status: string;
  assigneeId: number | null;
  sourceId?: string;
  canReply?: boolean;
  // No message yet, so the listing does not say the source id.
  empty?: boolean;
  customAttributes?: Record<string, unknown>;
}
// Ids keep growing across resets, as Chatwoot's do: a message id names one message of the account.
let nextChatwootId = 5000;
function fakeChatwoot() {
  const state = {
    get nextId() {
      return nextChatwootId;
    },
    set nextId(v: number) {
      nextChatwootId = v;
    },
    contacts: new Map<string, number>(),
    // The contacts a dispatch created, by phone, with the name it gave them.
    createdNames: new Map<string, string | null | undefined>(),
    pairings: new Map<string, number>(),
    conversations: [] as FakeConversation[],
    sent: [] as Array<{
      conversationId: number;
      messageId: number;
      payload: Record<string, unknown>;
    }>,
    lockToSingle: false,
    // The pairings the contact answers, when not derived from the numbers and conversations.
    sourceIds: null as string[] | null,
    templates: [TEMPLATE],
    sendFails: null as string | Error | null,
    // Chatwoot writes the message and the answer is lost on the way back.
    sendLandsThenThrows: null as string | null,
    // Chatwoot answers the send with no message id.
    sendAnswersNoId: false,
    // Chatwoot's report of a changed conversation, the only thing that names its pairing, never comes.
    noPairing: false,
    // Runs before that report reaches the mirror, which the write that caused it does not wait for.
    beforeReport: null as (() => Promise<void>) | null,
    attributeWrites: [] as Array<{
      conversationId: number;
      attributes: Record<string, unknown>;
      asAdmin: boolean;
    }>,
    // The conversation cannot be read back.
    readFails: false,
    // What the inbox answers of itself, for a channel whose reply window is a setting of it.
    inbox: {} as Record<string, unknown>,
    // Runs before each look at whether a conversation takes a text.
    onCanReply: null as (() => void) | null,
    // Runs before each read-back of a conversation.
    onRead: null as (() => Promise<void>) | null,
    // Runs while the templates are read, the slow call a definition write validates with.
    onTemplates: null as (() => Promise<void>) | null,
    // Runs before each listing of a contact's conversations, with how many there were so far.
    beforeList: null as ((calls: number) => void) | null,
    listCalls: 0,
    // Runs between the look for a contact and its create.
    beforeCreate: null as ((phone: string) => Promise<void> | void) | null,
    // Runs between the listing of a contact's conversations and the opening of one.
    beforeOpen: null as ((contactId: number) => Promise<void>) | null,
    // Runs after Chatwoot took a template and before its answer reaches the dispatch.
    onSent: null as
      | ((sent: {
          conversationId: number;
          messageId: number;
          content: string;
          sendId: string | null;
        }) => Promise<void>)
      | null,
  };
  const pairing = (contactId: number, inboxId: number) => {
    const key = `${contactId}:${inboxId}`;
    let id = state.pairings.get(key);
    if (id === undefined) {
      id = state.nextId++;
      state.pairings.set(key, id);
    }
    return id;
  };
  const post = async (
    conversationId: number,
    payload: Record<string, unknown>,
  ) => {
    if (state.sendFails)
      throw typeof state.sendFails === "string"
        ? new Error(state.sendFails)
        : state.sendFails;
    const messageId = state.nextId++;
    state.sent.push({ conversationId, messageId, payload });
    await state.onSent?.({
      conversationId,
      messageId,
      content: String(payload.content ?? ""),
      sendId: typeof payload.sendId === "string" ? payload.sendId : null,
    });
    if (state.sendLandsThenThrows) throw new Error(state.sendLandsThenThrows);
    return state.sendAnswersNoId ? {} : { id: messageId };
  };
  const client = {
    getInbox: async () => state.inbox,
    getConversation: async (conversationId: number) => {
      state.onCanReply?.();
      const c = state.conversations.find((x) => x.id === conversationId);
      return { id: conversationId, can_reply: c?.canReply ?? true };
    },
    sendMessage: (
      conversationId: number,
      content: string,
      opts: { sendId?: string } = {},
    ) => post(conversationId, { content, sendId: opts.sendId }),
    findContactIdByPhone: async (phone: string) =>
      state.contacts.get(phone) ?? null,
    createContactInInbox: async (p: {
      inboxId: number;
      phone: string;
      name?: string | null;
    }) => {
      await state.beforeCreate?.(p.phone);
      // As Chatwoot refuses a phone another contact of the account holds.
      if (state.contacts.has(p.phone))
        throw new ChatwootApiError(422, "POST /contacts");
      const id = state.nextId++;
      state.contacts.set(p.phone, id);
      state.createdNames.set(p.phone, p.name);
      return id;
    },
    setConversationCustomAttributes: async (
      conversationId: number,
      attributes: Record<string, unknown>,
      opts: { asAdmin?: boolean } = {},
    ) => {
      const asAdmin = opts.asAdmin === true;
      state.attributeWrites.push({ conversationId, attributes, asAdmin });
      const c = state.conversations.find((x) => x.id === conversationId);
      if (!c || state.noPairing) return;
      const report = async () => {
        await state.beforeReport?.();
        // The body Chatwoot posts to the bot, taken in by the code that takes in the real one.
        const reported = normalizeChatwootEvent({
          event: "conversation_updated",
          id: c.id,
          inbox_id: c.inboxId,
          status: c.status,
          custom_attributes: attributes,
          contact_inbox: {
            id: pairing(c.contactId, c.inboxId),
            contact_id: c.contactId,
            inbox_id: c.inboxId,
          },
          messages: [],
          updated_at: Date.now() / 1000,
        });
        if (!reported) throw new Error("the report could not be read");
        await mirrorChatwootEvent(tenantId, instanceId, reported, appDb);
      };
      if (state.beforeReport) void report();
      else await report();
    },
    listContactConversations: async (contactId: number) => {
      state.beforeList?.(++state.listCalls);
      return state.conversations
        .filter((c) => c.contactId === contactId)
        .map((c) => ({
          id: c.id,
          inboxId: c.inboxId,
          status: c.status,
          canReply: c.canReply ?? null,
          sourceId: c.empty ? null : (c.sourceId ?? null),
          customAttributes: c.customAttributes ?? {},
        }));
    },
    // Every pairing of the contact on the inbox, a merged contact's of both numbers included.
    listContactSourceIds: async (contactId: number) =>
      state.sourceIds ?? [
        ...new Set([
          ...[...state.contacts]
            .filter(([, id]) => id === contactId)
            .map(([phone]) => phone.slice(1)),
          ...state.conversations.flatMap((c) =>
            c.contactId === contactId && c.sourceId ? [c.sourceId] : [],
          ),
        ]),
      ],
    inboxLocksToSingleConversation: async () => state.lockToSingle,
    createConversation: async (p: {
      inboxId: number;
      contactId: number;
      sourceId?: string;
      status?: string;
      customAttributes?: Record<string, unknown>;
    }) => {
      await state.beforeOpen?.(p.contactId);
      const last = state.conversations
        .filter((x) => x.contactId === p.contactId && x.inboxId === p.inboxId)
        .at(-1);
      if (state.lockToSingle && last)
        return {
          ...last,
          canReply: null,
          sourceId: last.empty ? null : (last.sourceId ?? null),
        };
      const c: FakeConversation = {
        id: state.nextId++,
        inboxId: p.inboxId,
        contactId: p.contactId,
        status: p.status ?? "open",
        assigneeId: null,
        ...(p.sourceId ? { sourceId: p.sourceId } : {}),
        customAttributes: p.customAttributes,
      };
      state.conversations.push(c);
      return { id: c.id, inboxId: c.inboxId, status: c.status, canReply: null };
    },
    listTemplateDefinitions: async () => {
      await state.onTemplates?.();
      return state.templates;
    },
    getMessages: async (conversationId: number) => {
      await state.onRead?.();
      if (state.readFails) throw new Error("read timed out");
      return {
        payload: state.sent
          .filter((m) => m.conversationId === conversationId)
          .map((m) => ({
            id: m.messageId,
            content: String(m.payload.content ?? ""),
            message_type: 1,
            created_at: 1_765_000_000,
            content_attributes: { fazer_ai_send_id: m.payload.sendId },
          })),
      };
    },
    sendTemplate: post,
  };
  return { state, client: client as unknown as ChatwootClient };
}

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let otherAgentId = 0n;
let inboxDbId = 0n;
let baileysInboxId = 0n;
let otherAgentInboxId = 0n;
let genericId = 0n;
let route = "";
let definitionId = 0n;
const CW_INBOX = 77;
const ctx = (): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

let cw = fakeChatwoot();
const channelFor = (p: { tenantId: bigint; agentId: bigint }) =>
  chatwootProactiveChannel({
    ...p,
    deps: {
      base: appDb,
      makeClient: async () => cw.client,
      // One look when no report is coming.
      ...(cw.state.noPairing ? { pairingWaitMs: 0 } : {}),
      holds: testHolds,
    },
  });
const serviceDeps = () => ({
  base: appDb,
  channel: (a: bigint) => channelFor({ tenantId, agentId: a }),
});

const post = async (body: Record<string, unknown>) => {
  const raw = JSON.stringify(body);
  return receiveInbound({
    routeToken: route,
    rawBody: raw,
    getHeader: (n) =>
      n.toLowerCase() === DEFAULT_SIGNATURE_HEADER ? sign(raw) : null,
    base: appDb,
  });
};

const dispatchDeps = (
  extra: Partial<ProactiveDispatchDeps> = {},
): ProactiveDispatchDeps => ({
  channel: channelFor,
  turnDeadline: () => Date.now(),
  ...extra,
});

// The receptor's ack, then the dispatch the route runs detached, here awaited.
async function fire(
  body: Record<string, unknown>,
  deps: Partial<ProactiveDispatchDeps> = {},
) {
  const r = await post(body);
  if (r.deliveryId !== undefined && r.tenantId !== undefined)
    await processInboundDelivery({
      deliveryId: r.deliveryId,
      tenantId: r.tenantId,
      base: appDb,
      deps: { proactive: dispatchDeps(deps) },
    });
  return r;
}

const dispatchOf = (eventId: string) =>
  suDb.proactiveDispatch.findFirstOrThrow({ where: { tenantId, eventId } });

const event = (eventId: string, extra: Record<string, unknown> = {}) => ({
  event_id: eventId,
  kind: "proactive_message",
  message: "lembrete",
  to: { phone: "+55 21 99999-0001" },
  data: { patient: "Ana", time: "14:30" },
  ...extra,
});

function principal(): VerifiedToken {
  return {
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  };
}

const definitionInput = (
  over: Partial<ProactiveDefinitionWrite> = {},
): ProactiveDefinitionWrite => ({
  key: "lembrete",
  name: "Lembrete de consulta",
  inboxId: String(inboxDbId),
  description: "Lembra o paciente da consulta de amanhã.",
  template: {
    name: "lembrete_consulta",
    language: "pt_BR",
    category: "UTILITY",
    bodyFields: ["patient", "time"],
    headerFields: [],
    buttonFields: ["", ""],
  },
  options: [
    { index: 0, text: "Confirmar", behavior: { type: "agent" } },
    { index: 1, text: "Remarcar", behavior: { type: "agent" } },
  ],
  ...over,
});

describe.skipIf(!dbUp)("proactive messages", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({ data: { name: SLUG, slug: SLUG } });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 1,
      baseUrl: `https://${SLUG}.test.local`,
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const mkAgent = async (name: string) =>
      (
        await suDb.agent.create({
          data: {
            tenantId,
            name,
            systemPrompt: "x",
            modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
            settings: {},
          },
        })
      ).id;
    agentId = await mkAgent("Atendente");
    otherAgentId = await mkAgent("Outro");
    const mkInbox = async (cwInbox: number, agent: bigint, provider: string) =>
      (
        await suDb.inbox.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootInboxId: cwInbox,
            name: `Inbox ${cwInbox}`,
            channelType: "Channel::Whatsapp",
            provider,
            agentId: agent,
          },
        })
      ).id;
    inboxDbId = await mkInbox(CW_INBOX, agentId, "whatsapp_cloud");
    baileysInboxId = await mkInbox(78, agentId, "baileys");
    otherAgentInboxId = await mkInbox(79, otherAgentId, "whatsapp_cloud");
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId,
        chatwootAgentBotId: 11,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `${SLUG}-bot`,
        name: "bot",
      },
    });
    const v = await suDb.vaultEntry.create({
      data: { tenantId, name: "p-hmac", secret: encryptJson(SECRET) },
      select: { id: true },
    });
    const g = await createIntegrationInstance(
      ctx(),
      {
        catalogType: "GENERIC",
        name: "Sistema da clínica",
        inboundAuthStrategy: "HMAC_SHA256",
        inboundSecretRef: `vault:${v.id}`,
      },
      appDb,
    );
    genericId = g.id;
    route = g.routeToken as string;
    await suDb.webhookSubscription.create({
      data: {
        tenantId,
        url: "https://hooks.example/p",
        events: ["proactive_message.failed"],
      },
    });
  });

  afterAll(async () => {
    await settleFlowEvents();
    if (tenantId) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const failedEvents = () =>
    suDb.outboundWebhookDelivery.findMany({
      where: { tenantId, event: "proactive_message.failed" },
      orderBy: { id: "asc" },
      select: { payload: true },
    });

  // ── the definition ──

  test("a definition is saved against the inbox's approved template, and its options by button", async () => {
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput(),
      serviceDeps(),
    );
    definitionId = BigInt(def.id);
    expect(def).toMatchObject({
      key: "lembrete",
      inboxSupportsTemplates: true,
      answerWindowHours: 168,
      options: [
        { index: 0, text: "Confirmar", behavior: { type: "agent" } },
        { index: 1, text: "Remarcar", behavior: { type: "agent" } },
      ],
    });
    const audit = await suDb.auditLog.count({
      where: { tenantId, action: "proactive_message.create" },
    });
    expect(audit).toBe(1);
  });

  test("proactive messages are in use where the workspace has a definition, and another's does not count", async () => {
    const other = await suDb.tenant.create({
      data: { slug: `${SLUG}-in-use`, name: "in use" },
    });
    try {
      const read = (id: bigint) =>
        proactiveMessagesInUse({ ...ctx(), tenantId: id }, appDb);
      expect([await read(tenantId), await read(other.id)]).toEqual([
        true,
        false,
      ]);
    } finally {
      await suDb.tenant.delete({ where: { id: other.id } });
    }
  });

  test("the key is unique across the workspace's agents, and a repeat is refused by name", async () => {
    await expect(
      createProactiveDefinition(
        ctx(),
        otherAgentId,
        definitionInput({ inboxId: String(otherAgentInboxId) }),
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      translationKey: "errors.proactiveKeyTaken",
    });
  });

  test("a fixed action on a tool the workspace does not have is refused, and one on a tool it has is saved", async () => {
    const action = (toolId: string) => ({
      type: "action" as const,
      tool: { kind: "http" as const, id: toolId },
      args: { appointment: "{{data.patient}}" },
      handoffTeamId: null,
      labels: [],
      resolve: false,
      retry: { enabled: true, attempts: 3, windowSeconds: 60 },
      onFailure: { labels: [], handoffTeamId: null },
      reply: { success: "Confirmada!", failure: "Não deu.", field: null },
    });
    await expect(
      createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({
          key: "acao-sem-ferramenta",
          options: [
            { index: 0, text: "Confirmar", behavior: action("999999") },
          ],
        }),
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      translationKey: "errors.proactiveOptionToolMissing",
    });
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "confirmar",
        label: "Confirmar consulta",
        method: "POST",
        urlTemplate: "https://agenda.example/confirm",
        allowedHosts: ["agenda.example"],
      },
    });
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({
        key: "acao-com-ferramenta",
        options: [
          { index: 0, text: "Confirmar", behavior: action(String(tool.id)) },
        ],
      }),
      serviceDeps(),
    );
    expect(def.options[0]?.behavior).toEqual(action(String(tool.id)));
    await deleteProactiveDefinition(ctx(), BigInt(def.id), appDb);
  });

  test("through MCP an action left without retry takes the default, and one that names it keeps its retry and failure steps", async () => {
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "confirmar_mcp_retry",
        label: "Confirmar consulta",
        method: "POST",
        urlTemplate: "https://agenda.example/confirm",
        allowedHosts: ["agenda.example"],
      },
    });
    const action = (extra: Record<string, unknown>) => ({
      tool_kind: "http" as const,
      tool_id: String(tool.id),
      reply_success: "Confirmada!",
      reply_failure: "Não deu.",
      ...extra,
    });
    const mcpDeps = { base: appDb, makeClient: async () => cw.client };
    const created = await proactiveMessageCreate(
      principal(),
      {
        agent_id: String(agentId),
        key: "mcp_retry",
        name: "Pelo MCP",
        inbox_id: String(inboxDbId),
        template: {
          name: "lembrete_consulta",
          language: "pt_BR",
          category: "UTILITY",
          body_fields: ["patient", "time"],
          button_fields: ["", ""],
        },
        options: [
          {
            index: 0,
            text: "Confirmar",
            behavior: "action",
            action: action({}),
          },
        ],
        dry_run: false,
      },
      mcpDeps,
    );
    expect(created).toMatchObject({ ok: true });
    const row = () =>
      suDb.proactiveMessageDefinition.findFirstOrThrow({
        where: { tenantId, key: "mcp_retry" },
      });
    const first = await row();
    expect(
      (first.options as Array<{ behavior: Record<string, unknown> }>)[0]
        ?.behavior,
    ).toMatchObject({
      retry: { enabled: true, attempts: 3, windowSeconds: 60 },
      onFailure: { labels: [], handoffTeamId: null },
    });
    const updated = await proactiveMessageUpdate(
      principal(),
      {
        proactive_message_id: String(first.id),
        options: [
          {
            index: 0,
            text: "Confirmar",
            behavior: "action",
            action: action({
              retry: { attempts: 2, window_seconds: 30 },
              on_failure: { labels: ["pendente"], handoff_team_id: 22 },
            }),
          },
          {
            index: 1,
            text: "Remarcar",
            behavior: "action",
            action: action({ retry: { enabled: false } }),
          },
        ],
        dry_run: false,
      },
      mcpDeps,
    );
    expect(updated).toMatchObject({ ok: true });
    const opts = (await row()).options as Array<{
      behavior: Record<string, unknown>;
    }>;
    expect(opts[0]?.behavior).toMatchObject({
      retry: { enabled: true, attempts: 2, windowSeconds: 30 },
      onFailure: { labels: ["pendente"], handoffTeamId: 22 },
    });
    expect(opts[1]?.behavior).toMatchObject({
      retry: { enabled: false, attempts: 3, windowSeconds: 60 },
    });
    // What the next update leaves out of the two stays as stored.
    for (const [on_failure, onFailure] of [
      [{ labels: ["outra"] }, { labels: ["outra"], handoffTeamId: 22 }],
      [{ handoff_team_id: null }, { labels: ["outra"], handoffTeamId: null }],
    ] as const) {
      await proactiveMessageUpdate(
        principal(),
        {
          proactive_message_id: String(first.id),
          options: [
            {
              index: 0,
              text: "Confirmar",
              behavior: "action",
              action: action({
                on_failure: { ...on_failure } as Parameters<
                  typeof action
                >[0]["on_failure"],
              }),
            },
          ],
          dry_run: false,
        },
        mcpDeps,
      );
      expect(
        ((await row()).options as Array<{ behavior: object }>)[0]?.behavior,
      ).toMatchObject({
        retry: { enabled: true, attempts: 2, windowSeconds: 30 },
        onFailure,
      });
    }
    await deleteProactiveDefinition(ctx(), first.id, appDb);
  });

  test("moving a definition to another Chatwoot account keeps no team of the old one", async () => {
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "confirmar_time",
        label: "Confirmar consulta",
        method: "POST",
        urlTemplate: "https://agenda.example/confirm",
        allowedHosts: ["agenda.example"],
      },
    });
    const behavior = (team: number | null) => ({
      type: "action" as const,
      tool: { kind: "http" as const, id: String(tool.id) },
      args: {},
      handoffTeamId: team,
      labels: [],
      resolve: false,
      reply: { success: "Confirmada!", failure: "Não deu.", field: null },
    });
    const other = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 2,
      baseUrl: `https://${SLUG}.test.local`,
    });
    const otherAccountInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: other.id,
        chatwootInboxId: CW_INBOX,
        name: "Inbox da outra conta",
        channelType: "Channel::Whatsapp",
        provider: "whatsapp_cloud",
        agentId,
      },
    });
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({
        key: "acao-com-time",
        options: [{ index: 0, text: "Confirmar", behavior: behavior(4) }],
      }),
      serviceDeps(),
    );
    await expect(
      updateProactiveDefinition(
        ctx(),
        BigInt(def.id),
        { inboxId: String(otherAccountInbox.id) },
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      translationKey: "errors.proactiveOptionTeamOtherAccount",
    });
    // A text drops the options, so there is no team to carry over.
    const otherAccountApi = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: other.id,
        chatwootInboxId: CW_INBOX + 1,
        name: "API da outra conta",
        channelType: "Channel::Api",
        agentId,
      },
    });
    const toText = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({
        key: "acao-vira-texto",
        options: [{ index: 0, text: "Confirmar", behavior: behavior(4) }],
      }),
      serviceDeps(),
    );
    expect(
      await updateProactiveDefinition(
        ctx(),
        BigInt(toText.id),
        { inboxId: String(otherAccountApi.id), text: "Oi {{data.patient}}" },
        serviceDeps(),
      ),
    ).toMatchObject({
      inboxId: String(otherAccountApi.id),
      template: null,
      options: [],
    });
    await deleteProactiveDefinition(ctx(), BigInt(toText.id), appDb);
    // The options sent again, without the old team, are what the move needs.
    const moved = await updateProactiveDefinition(
      ctx(),
      BigInt(def.id),
      {
        inboxId: String(otherAccountInbox.id),
        options: [{ index: 0, text: "Confirmar", behavior: behavior(null) }],
      },
      serviceDeps(),
    );
    expect(moved.inboxId).toBe(String(otherAccountInbox.id));
    // A team only the failure hands over to is a team of the old account too.
    const back = await updateProactiveDefinition(
      ctx(),
      BigInt(def.id),
      {
        inboxId: String(inboxDbId),
        options: [
          {
            index: 0,
            text: "Confirmar",
            behavior: {
              ...behavior(null),
              onFailure: { labels: [], handoffTeamId: 9 },
            },
          },
        ],
      },
      serviceDeps(),
    );
    await expect(
      updateProactiveDefinition(
        ctx(),
        BigInt(back.id),
        { inboxId: String(otherAccountInbox.id) },
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      translationKey: "errors.proactiveOptionTeamOtherAccount",
    });
    await deleteProactiveDefinition(ctx(), BigInt(def.id), appDb);
  });

  // An editor opened before the upgrade, or a client that does not know the fields.
  test("a save whose options leave out the retry or the failure's steps keeps the stored ones", async () => {
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "confirmar_guardado",
        label: "Confirmar consulta",
        method: "POST",
        urlTemplate: "https://agenda.example/confirm",
        allowedHosts: ["agenda.example"],
      },
    });
    const behavior = {
      type: "action" as const,
      tool: { kind: "http" as const, id: String(tool.id) },
      args: {},
      handoffTeamId: null,
      labels: [],
      resolve: false,
      reply: { success: "Confirmada!", failure: "Não deu.", field: null },
    };
    const stored = {
      retry: { enabled: false, attempts: 2, windowSeconds: 30 },
      onFailure: { labels: ["falhou"], handoffTeamId: 9 },
    };
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({
        key: "acao-guardada",
        options: [
          { index: 0, text: "Confirmar", behavior: { ...behavior, ...stored } },
        ],
      }),
      serviceDeps(),
    );
    const save = async (sent: Record<string, unknown>) => {
      const dto = await updateProactiveDefinition(
        ctx(),
        BigInt(def.id),
        {
          options: [
            { index: 0, text: "Confirmar", behavior: { ...behavior, ...sent } },
          ],
        },
        serviceDeps(),
      );
      const b = dto.options[0]?.behavior;
      return b?.type === "action"
        ? { retry: b.retry, onFailure: b.onFailure }
        : null;
    };
    expect(await save({})).toEqual(stored);
    expect(await save({ retry: { attempts: 4 } })).toEqual({
      ...stored,
      retry: { enabled: false, attempts: 4, windowSeconds: 30 },
    });
    expect(await save({ onFailure: { labels: [] } })).toEqual({
      retry: { enabled: false, attempts: 4, windowSeconds: 30 },
      onFailure: { labels: [], handoffTeamId: 9 },
    });
    // The settings follow the button, also when the template now brings it in another place.
    const swapped = await updateProactiveDefinition(
      ctx(),
      BigInt(def.id),
      {
        options: [
          { index: 0, text: "Remarcar", behavior },
          { index: 1, text: "Confirmar", behavior },
        ],
      },
      {
        ...serviceDeps(),
        channel: (a: bigint) => ({
          ...channelFor({ tenantId, agentId: a }),
          templates: async () => {
            throw new Error("down");
          },
        }),
      },
    );
    expect(
      swapped.options.map((o) =>
        o.behavior.type === "action" ? o.behavior.onFailure.handoffTeamId : 0,
      ),
    ).toEqual([null, 9]);
    expect(await save({ onFailure: { labels: [], handoffTeamId: 9 } })).toEqual(
      {
        retry: { enabled: false, attempts: 4, windowSeconds: 30 },
        onFailure: { labels: [], handoffTeamId: 9 },
      },
    );
    // The team kept is the old account's, and this inbox is another one's.
    const other = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 3,
      baseUrl: `https://${SLUG}.test.local`,
    });
    const elsewhere = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: other.id,
        chatwootInboxId: CW_INBOX,
        name: "Inbox de uma terceira conta",
        channelType: "Channel::Whatsapp",
        provider: "whatsapp_cloud",
        agentId,
      },
    });
    const move = (sent: Record<string, unknown>) =>
      updateProactiveDefinition(
        ctx(),
        BigInt(def.id),
        {
          inboxId: String(elsewhere.id),
          options: [
            { index: 0, text: "Confirmar", behavior: { ...behavior, ...sent } },
          ],
        },
        serviceDeps(),
      );
    await expect(move({})).rejects.toMatchObject({
      translationKey: "errors.proactiveOptionTeamOtherAccount",
    });
    const moved = await move({ onFailure: { handoffTeamId: null } });
    expect(moved.inboxId).toBe(String(elsewhere.id));
    // What is sent is written, the default's own values included.
    const defaults = {
      retry: { enabled: true, attempts: 3, windowSeconds: 60 },
      onFailure: { labels: [], handoffTeamId: null },
    };
    expect(await save(defaults)).toEqual(defaults);
    await deleteProactiveDefinition(ctx(), BigInt(def.id), appDb);
  });

  test("an option's text is the approved button's at its index, and no two options share one", async () => {
    await expect(
      createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({
          key: "trocados",
          options: [
            { index: 0, text: "Remarcar", behavior: { type: "agent" } },
            { index: 1, text: "Confirmar", behavior: { type: "agent" } },
          ],
        }),
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      translationKey: "errors.proactiveOptionTextMismatch",
    });
    await expect(
      createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({
          key: "repetidos",
          options: [
            { index: 0, text: "Confirmar", behavior: { type: "agent" } },
            { index: 1, text: " Confirmar ", behavior: { type: "agent" } },
          ],
        }),
        // A channel that cannot read templates now: the uniqueness still holds.
        {
          ...serviceDeps(),
          channel: (a: bigint) => ({
            ...channelFor({ tenantId, agentId: a }),
            templates: async () => {
              throw new Error("down");
            },
          }),
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      translationKey: "errors.proactiveOptionTextRepeated",
    });
  });

  test("another agent's inbox is refused, and a template the inbox does not have is refused", async () => {
    await expect(
      createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({ key: "x1", inboxId: String(otherAgentInboxId) }),
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      translationKey: "errors.proactiveInboxNotAgents",
    });
    await expect(
      createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({
          key: "x2",
          template: {
            ...(definitionInput().template as NonNullable<
              ProactiveDefinitionWrite["template"]
            >),
            bodyFields: ["patient"],
          },
        }),
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      translationKey: "errors.serviceWindowTemplateBodyCount",
    });
  });

  test("a template on an inbox that sends texts is saved, marked so the editor warns", async () => {
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "sem_modelo", inboxId: String(baileysInboxId) }),
      serviceDeps(),
    );
    expect(def).toMatchObject({
      inboxSupportsTemplates: false,
      canSend: false,
    });
  });

  test("the MCP preview writes nothing, and the apply goes through the same checks", async () => {
    const args = {
      agent_id: String(agentId),
      key: "mcp_key",
      name: "Pelo MCP",
      inbox_id: String(inboxDbId),
      template: {
        name: "lembrete_consulta",
        language: "pt_BR",
        category: "UTILITY",
        body_fields: ["patient", "time"],
        button_fields: ["", ""],
      },
    };
    const mcpDeps = { base: appDb, makeClient: async () => cw.client };
    const preview = await proactiveMessageCreate(principal(), args, mcpDeps);
    expect(preview).toMatchObject({ ok: true, data: { dryRun: true } });
    expect(
      await suDb.proactiveMessageDefinition.count({
        where: { tenantId, key: "mcp_key" },
      }),
    ).toBe(0);
    const dup = await proactiveMessageCreate(
      principal(),
      { ...args, key: "lembrete" },
      mcpDeps,
    );
    expect(dup).toMatchObject({ ok: false });
  });

  // ── synchronous refusals ──

  test("a missing data field is refused at once, recorded, and nothing is sent", async () => {
    cw = fakeChatwoot();
    const r = await fire(event("ev-missing", { data: { patient: "Ana" } }));
    expect(r.outcome).toBe("refused");
    expect(r.proactive).toMatchObject({
      status: "refused",
      reason: "missing_field: time",
    });
    expect(r.deliveryId).toBeUndefined();
    expect(cw.state.sent).toEqual([]);
    expect((await dispatchOf("ev-missing")).status).toBe("refused");
  });

  test("an unknown key, an invalid phone and a template on an inbox that sends texts are refused before anything is sent", async () => {
    cw = fakeChatwoot();
    expect(
      (await fire(event("ev-unknown", { message: "nao_existe" }))).proactive,
    ).toMatchObject({ status: "refused", reason: "unknown_key" });
    expect(
      (await fire(event("ev-phone", { to: { phone: "12" } }))).proactive,
    ).toMatchObject({ status: "refused", reason: "invalid_phone" });
    expect(
      (await fire(event("ev-inbox", { message: "sem_modelo" }))).proactive,
    ).toMatchObject({ status: "refused", reason: "unsupported_inbox" });
    expect(cw.state.sent).toEqual([]);
    expect(cw.state.contacts.size).toBe(0);
  });

  // ── the dispatch ──

  let firstMessageId = 0;
  test("a phone with no contact gets a contact and a conversation, the template with both variables, and the agent's history the record", async () => {
    cw = fakeChatwoot();
    const r = await fire(event("ev-new"));
    expect(r.outcome).toBe("queued");
    // Named with its phone, `+` included, which Chatwoot replaces with the WhatsApp profile name on the
    // first reply. Never with the `nome` of the data, which may be of another person.
    expect([...cw.state.createdNames]).toEqual([
      ["+5521999990001", "+5521999990001"],
    ]);
    expect(cw.state.conversations).toHaveLength(1);
    const [sent] = cw.state.sent;
    expect(sent?.conversationId).toBe(cw.state.conversations[0]?.id);
    const tp = sent?.payload as {
      processedParams: { body: Record<string, string> };
      content: string;
    };
    expect(tp.processedParams.body).toEqual({ nome: "Ana", horario: "14:30" });
    expect(tp.content).toContain("Olá Ana, sua consulta é amanhã às 14:30.");
    firstMessageId = sent?.messageId ?? 0;

    const row = await dispatchOf("ev-new");
    expect(row).toMatchObject({
      status: "sent",
      chatwootMessageId: firstMessageId,
      definitionId,
    });
    expect(row.answerUntil && row.sentAt).toBeTruthy();
    expect(
      (row.answerUntil as Date).getTime() - (row.sentAt as Date).getTime(),
    ).toBe(168 * 3_600_000);
    // Counted as our side speaking, so the proactive limit sees it.
    expect(
      await suDb.agentTurnDelivery.count({
        where: {
          tenantId,
          conversationId: row.conversationId as bigint,
          proactive: true,
        },
      }),
    ).toBe(1);

    // The record reaches the agent's thread through the ordinary ingestion job.
    const contactInboxId = cw.state.pairings.values().next().value as number;
    const [job] = (
      await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
    ).filter((j) => j.kind === "INGEST_MESSAGE");
    expect(job).toBeDefined();
    const saver = new MemorySaver();
    expect((await ingestHandler(job as never, appDb, saver)).outcome).toBe(
      "done",
    );
    const state = await buildThreadStateGraph(saver).getState({
      configurable: {
        thread_id: contactInboxThreadId(tenantId, instanceId, contactInboxId),
      },
    });
    const messages = ((state.values as { messages?: BaseMessage[] }).messages ??
      []) as BaseMessage[];
    expect(messages).toHaveLength(1);
    const record = messages[0] as BaseMessage;
    expect(isProactiveRecord(record)).toBe(true);
    expect(record.id).toBe(`ingest:${firstMessageId}`);
    expect(String(record.content)).toContain(
      "Olá Ana, sua consulta é amanhã às 14:30.",
    );
    expect(String(record.content)).toContain("Não foi escrita por você");
    // The job carried the text encrypted, never in its JSON payload.
    expect(JSON.stringify((job as { payload: unknown }).payload)).not.toContain(
      "Ana",
    );
    expect(
      decryptJson<string>((job as { payloadSecret: string }).payloadSecret),
    ).toContain("Lembrete de consulta");
  });

  test("the same event_id twice sends once, and the replay answers the first dispatch", async () => {
    const before = cw.state.sent.length;
    const r = await fire(event("ev-new"));
    expect(r.outcome).toBe("duplicate");
    expect(r.proactive?.status).toBe("sent");
    expect(cw.state.sent.length).toBe(before);
  });

  test("the same event_id fired at once from several requests is accepted once", async () => {
    const body = event("ev-race", { to: { phone: "+5521999990009" } });
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => post(body)));
    expect(answers.map((a) => a.outcome).sort()).toEqual([
      "duplicate",
      "duplicate",
      "duplicate",
      "duplicate",
      "queued",
    ]);
    expect(
      await suDb.proactiveDispatch.count({
        where: { tenantId, eventId: "ev-race" },
      }),
    ).toBe(1);
    const accepted = answers.find((a) => a.outcome === "queued");
    if (accepted?.deliveryId !== undefined && accepted.tenantId !== undefined)
      await processInboundDelivery({
        deliveryId: accepted.deliveryId,
        tenantId: accepted.tenantId,
        base: appDb,
        deps: { proactive: dispatchDeps() },
      });
    expect((await dispatchOf("ev-race")).status).toBe("sent");
  });

  test("a contact with an open conversation held by a person gets it there, nothing else changed", async () => {
    cw = fakeChatwoot();
    const contactId = 9100;
    cw.state.contacts.set("+5521999990002", contactId);
    cw.state.conversations.push(
      {
        id: 9200,
        inboxId: CW_INBOX,
        contactId,
        status: "resolved",
        assigneeId: null,
      },
      { id: 9201, inboxId: CW_INBOX, contactId, status: "open", assigneeId: 3 },
    );
    await fire(event("ev-held", { to: { phone: "+5521999990002" } }));
    expect(cw.state.sent.map((s) => s.conversationId)).toEqual([9201]);
    expect(cw.state.conversations).toHaveLength(2);
    expect(cw.state.conversations[1]).toMatchObject({
      status: "open",
      assigneeId: 3,
    });
    expect((await dispatchOf("ev-held")).chatwootConversationId).toBe(9201);
  });

  test("on an inbox locked to one conversation, the last one is used even when resolved", async () => {
    cw = fakeChatwoot();
    cw.state.lockToSingle = true;
    const contactId = 9300;
    cw.state.contacts.set("+5521999990003", contactId);
    cw.state.conversations.push(
      {
        id: 9301,
        inboxId: CW_INBOX,
        contactId,
        status: "resolved",
        assigneeId: null,
      },
      { id: 9302, inboxId: 1, contactId, status: "open", assigneeId: null },
    );
    await fire(event("ev-lock", { to: { phone: "+5521999990003" } }));
    expect(cw.state.sent.map((s) => s.conversationId)).toEqual([9301]);
  });

  test("over the proactive limit nothing is sent, the outcome says so and the limit's line is written", async () => {
    cw = fakeChatwoot();
    await suDb.agent.update({
      where: { id: agentId },
      data: { settings: { limits: { maxProactivePerDay: 1 } } },
    });
    try {
      await fire(event("ev-limit-1", { to: { phone: "+5521999990004" } }));
      await fire(event("ev-limit-2", { to: { phone: "+5521999990004" } }));
      expect(cw.state.sent).toHaveLength(1);
      const row = await dispatchOf("ev-limit-2");
      expect(row).toMatchObject({
        status: "not_sent",
        reason: "proactive_limit",
      });
      const status = await post({
        event_id: "ev-limit-2",
        kind: "proactive_message.status",
      });
      expect(status).toMatchObject({
        outcome: "status",
        proactive: { status: "not_sent", reason: "proactive_limit" },
      });
      const lines = await flowLogRows(suDb, {
        where: {
          tenantId,
          stage: "proactive_limit",
          conversationId: row.conversationId,
        },
        orderBy: { id: "asc" },
        select: { detail: true },
      });
      expect(lines.length).toBeGreaterThan(0);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: {} },
      });
    }
  });

  test("a test-mode agent sends nothing to a contact outside the test gate, and creates nothing", async () => {
    cw = fakeChatwoot();
    await suDb.agent.update({ where: { id: agentId }, data: { mode: "test" } });
    try {
      await fire(event("ev-test", { to: { phone: "+5521999990005" } }));
      expect(cw.state.sent).toEqual([]);
      expect(cw.state.contacts.size).toBe(0);
      expect(await dispatchOf("ev-test")).toMatchObject({
        status: "not_sent",
        reason: "test_mode",
      });
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });

  test("a test-mode agent reaches a conversation where the test was switched on", async () => {
    cw = fakeChatwoot();
    const contactId = 9400;
    cw.state.contacts.set("+5521999990006", contactId);
    cw.state.conversations.push({
      id: 9401,
      inboxId: CW_INBOX,
      contactId,
      status: "open",
      assigneeId: null,
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 9401,
        inboxId: inboxDbId,
        contactInboxId: 9402,
        status: "open",
        threadId: `${tenantId}:${instanceId}:9401`,
        testActivatedAt: new Date(),
      },
    });
    await suDb.agent.update({ where: { id: agentId }, data: { mode: "test" } });
    try {
      await fire(event("ev-test-on", { to: { phone: "+5521999990006" } }));
      expect(cw.state.sent.map((s) => s.conversationId)).toEqual([9401]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });

  test("a number without WhatsApp ends failed, readable by event_id, and the failure event is delivered", async () => {
    cw = fakeChatwoot();
    await fire(event("ev-nowa", { to: { phone: "+5521999990007" } }));
    const sent = cw.state.sent[0];
    expect(sent).toBeDefined();
    const matched = await observeProactiveDelivery({
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootMessageId: sent?.messageId as number,
      status: null,
      externalError: "131026: Message undeliverable",
      base: appDb,
    });
    expect(matched).toBe(true);
    const status = await post({
      event_id: "ev-nowa",
      kind: "proactive_message.status",
    });
    expect(status.proactive).toMatchObject({
      status: "failed",
      reason: "channel_error:131026",
    });
    const events = (await failedEvents()).map(
      (e) => (e.payload as { data: Record<string, unknown> }).data,
    );
    // The subscriber reads the channel's code, never its sentence, which can quote the customer.
    expect(events).toContainEqual({
      event_id: "ev-nowa",
      key: "lembrete",
      status: "failed",
      reason: "channel_error:131026",
    });
    // A late `delivered` does not walk a failure back.
    await observeProactiveDelivery({
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootMessageId: sent?.messageId as number,
      status: "delivered",
      externalError: null,
      base: appDb,
    });
    expect((await dispatchOf("ev-nowa")).status).toBe("failed");
  });

  test("delivery statuses only move forward", async () => {
    const row = await dispatchOf("ev-new");
    const at = (status: string) =>
      observeProactiveDelivery({
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: row.chatwootMessageId as number,
        status,
        externalError: null,
        base: appDb,
      });
    await at("read");
    await at("delivered");
    expect((await dispatchOf("ev-new")).status).toBe("read");
  });

  test("a message that is no dispatch's template is left to the reply path", async () => {
    expect(
      await observeProactiveDelivery({
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: 123456789,
        status: null,
        externalError: "131000: x",
        base: appDb,
      }),
    ).toBe(false);
  });

  test("a dispatch whose link to its inbound delivery was never written gets it with the send", async () => {
    cw = fakeChatwoot();
    const r = await post(
      event("ev-unlinked", { to: { phone: "+5521999990041" } }),
    );
    // What a stop between saving the delivery and linking it leaves.
    await suDb.proactiveDispatch.updateMany({
      where: { tenantId, eventId: "ev-unlinked" },
      data: { inboundDeliveryId: null },
    });
    await processInboundDelivery({
      deliveryId: r.deliveryId as bigint,
      tenantId,
      base: appDb,
      deps: { proactive: dispatchDeps() },
    });
    expect(cw.state.sent).toHaveLength(1);
    expect(await dispatchOf("ev-unlinked")).toMatchObject({
      status: "sent",
      inboundDeliveryId: r.deliveryId as bigint,
    });
  });

  test("a run that finds the dispatch already claimed sends nothing, and the dispatch ends failed", async () => {
    cw = fakeChatwoot();
    const row = await suDb.proactiveDispatch.create({
      data: {
        tenantId,
        integrationInstanceId: genericId,
        definitionId,
        definitionKey: "lembrete",
        eventId: "ev-interrupted",
        status: "sending",
      },
    });
    const status = await runProactiveDispatch({
      tenantId,
      dispatchId: row.id,
      deliveryId: 1n,
      phone: "+5521999990008",
      data: { patient: "Ana", time: "14:30" },
      base: appDb,
      deps: dispatchDeps(),
    });
    expect(status).toBe("failed");
    expect(cw.state.sent).toEqual([]);
    expect((await dispatchOf("ev-interrupted")).reason).toBe("interrupted");
  });

  test("the console's dispatch list shows the definition's recent dispatches with status and reason", async () => {
    const list = await listProactiveDispatches(ctx(), definitionId, 50, appDb);
    const byEvent = new Map(list.map((d) => [d.eventId, d]));
    expect(byEvent.get("ev-missing")).toMatchObject({
      status: "refused",
      reason: "missing_field: time",
    });
    expect(byEvent.get("ev-new")?.status).toBe("read");
    const viaMcp = await proactiveMessageDispatches(
      principal(),
      { proactive_message_id: String(definitionId) },
      { base: appDb },
    );
    expect(viaMcp).toMatchObject({ ok: true });
  });

  test("the system prompt explains the mechanism only for an agent with a definition", async () => {
    const load = (a: bigint) =>
      runScopedOn(appDb, ctx(), (db) =>
        loadAgentConfig(db, {
          tenantId,
          instanceId,
          conversationId: 0,
          agentId: a,
          threadId: `${tenantId}:${instanceId}:0`,
        }),
      );
    const withDefs = await load(agentId);
    expect(withDefs?.systemPrompt).toContain(PROACTIVE_PROMPT_SECTION);
    const bare = await suDb.agent.create({
      data: {
        tenantId,
        name: "Sem mensagens",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        settings: {},
      },
    });
    const without = await load(bare.id);
    expect(without?.systemPrompt).not.toContain("<mensagens-automaticas>");
  });

  test("renaming a key to one already taken is refused", async () => {
    const other = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "segundo" }),
      serviceDeps(),
    );
    await expect(
      updateProactiveDefinition(
        ctx(),
        BigInt(other.id),
        { key: "lembrete" },
        serviceDeps(),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  // ── what holds around a send ──

  const eventIdsOf = async (eventId: string) =>
    (await failedEvents()).filter(
      (e) =>
        (e.payload as { data: { event_id: string } }).data.event_id === eventId,
    );

  test("a save over a revision that is no longer the stored one writes nothing and says so, and one that names none still writes", async () => {
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "revisao" }),
      serviceDeps(),
    );
    const id = BigInt(def.id);
    const save = (
      name: string,
      expectedUpdatedAt?: Date,
      over: Partial<ProactiveDefinitionWrite> = {},
    ) =>
      updateProactiveDefinition(ctx(), id, { name, ...over }, serviceDeps(), {
        expectedUpdatedAt,
      });
    const first = await save("Da primeira", def.updatedAt);
    expect(first.updatedAt.getTime()).not.toBe(def.updatedAt.getTime());
    // The second form was opened before the first save. What else is wrong with it is not the news.
    await expect(
      save("Da segunda", def.updatedAt, { key: "lembrete" }),
    ).rejects.toMatchObject({
      statusCode: 409,
      translationKey: "errors.proactiveDefinitionChanged",
      field: "expectedUpdatedAt",
    });
    const stored = await getProactiveDefinition(ctx(), id, appDb);
    expect(stored).toEqual(first);
    // The first form goes on from what its save answered, and a caller that names no revision writes.
    await save("De novo a primeira", first.updatedAt);
    expect((await save("Sem revisão")).name).toBe("Sem revisão");
  });

  test("an update that names one field keeps every other one as stored", async () => {
    cw = fakeChatwoot();
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "parcial", answerWindowHours: 48 }),
      serviceDeps(),
    );
    const renamed = await updateProactiveDefinition(
      ctx(),
      BigInt(def.id),
      { name: "Novo nome" },
      serviceDeps(),
    );
    expect(renamed).toMatchObject({
      name: "Novo nome",
      description: def.description,
      answerWindowHours: 48,
      options: def.options,
    });
    const viaMcp = await proactiveMessageUpdate(
      principal(),
      { proactive_message_id: def.id, name: "Outro nome", dry_run: false },
      { base: appDb, makeClient: async () => cw.client },
    );
    expect(viaMcp).toMatchObject({ ok: true });
    const row = await suDb.proactiveMessageDefinition.findUniqueOrThrow({
      where: { id: BigInt(def.id) },
    });
    expect(row).toMatchObject({
      name: "Outro nome",
      description: def.description,
      answerWindowHours: 48,
    });
    expect(row.options).toEqual(def.options as unknown as typeof row.options);
  });

  test("a monitoring agent sends nothing, whatever definitions it kept", async () => {
    cw = fakeChatwoot();
    await suDb.agent.update({
      where: { id: agentId },
      data: { mode: "monitoring" },
    });
    try {
      await fire(event("ev-monitoring", { to: { phone: "+5521999990011" } }));
      expect(cw.state.sent).toEqual([]);
      expect(cw.state.contacts.size).toBe(0);
      expect(await dispatchOf("ev-monitoring")).toMatchObject({
        status: "not_sent",
        reason: "agent_monitoring",
      });
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });

  test("an inbox now answered by another agent stands the old definition down", async () => {
    cw = fakeChatwoot();
    await suDb.inbox.update({
      where: { id: inboxDbId },
      data: { agentId: otherAgentId },
    });
    try {
      await fire(event("ev-rebound", { to: { phone: "+5521999990012" } }));
      expect(cw.state.sent).toEqual([]);
      expect(cw.state.contacts.size).toBe(0);
      expect(await dispatchOf("ev-rebound")).toMatchObject({
        status: "not_sent",
        reason: "inbox_rebound",
      });
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { agentId },
      });
    }
  });

  test("a binding that changes while the dispatch waits for a turn stands it down before the send", async () => {
    cw = fakeChatwoot();
    try {
      await fire(
        event("ev-rebound-late", { to: { phone: "+5521999990013" } }),
        {
          waitForTurn: async () => {
            await suDb.inbox.update({
              where: { id: inboxDbId },
              data: { agentId: otherAgentId },
            });
            return true;
          },
        },
      );
      expect(cw.state.sent).toEqual([]);
      expect(await dispatchOf("ev-rebound-late")).toMatchObject({
        status: "not_sent",
        reason: "inbox_rebound",
      });
    } finally {
      await suDb.inbox.update({
        where: { id: inboxDbId },
        data: { agentId },
      });
    }
  });

  test("a send whose record cannot be armed stays sent, and a later run arms the record it owes", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990014";
    const data = { patient: "Ana", time: "14:30" };
    const r = await post(event("ev-record", { to: { phone }, data }));
    const deliveryId = r.deliveryId as bigint;
    await expect(
      processInboundDelivery({
        deliveryId,
        tenantId,
        base: appDb,
        deps: {
          proactive: dispatchDeps({
            arm: async () => {
              throw new Error("queue down");
            },
          }),
        },
      }),
    ).rejects.toThrow("queue down");
    const row = await dispatchOf("ev-record");
    expect(row.status).toBe("sent");
    expect(row.recordSecret).not.toBeNull();
    expect(cw.state.sent).toHaveLength(1);
    expect(await eventIdsOf("ev-record")).toEqual([]);

    // The inbound delivery is left to the sweep, which runs it again once its claim is stale.
    const delivery = await suDb.inboundDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
    });
    expect(delivery.status).toBe("PROCESSING");
    await suDb.inboundDelivery.update({
      where: { id: delivery.id },
      data: { claimedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const armed: Array<Record<string, unknown>> = [];
    await processInboundDelivery({
      deliveryId: delivery.id,
      tenantId,
      base: appDb,
      deps: {
        proactive: dispatchDeps({
          arm: async (a) => {
            armed.push(a as unknown as Record<string, unknown>);
          },
        }),
      },
    });
    const again = (await dispatchOf("ev-record")).status;
    expect(again).toBe("sent");
    expect(cw.state.sent).toHaveLength(1);
    expect(armed).toHaveLength(1);
    expect(armed[0]).toMatchObject({
      role: "proactive_record",
      messageId: row.chatwootMessageId,
    });
    expect(String(armed[0]?.text)).toContain("Olá Ana");
    const after = await dispatchOf("ev-record");
    expect(after.recordArmedAt).not.toBeNull();
    // Still owed until the ingestion that writes it into the thread runs.
    expect(after.recordSecret).not.toBeNull();
    expect(after.recordIngestedAt).toBeNull();
  });

  test("a turn still running when the wait ends stands the send down, and the wait stays inside the claim", async () => {
    cw = fakeChatwoot();
    let deadline = 0;
    await fire(event("ev-turn", { to: { phone: "+5521999990015" } }), {
      turnDeadline: () => Date.now() + 10 * 60_000,
      waitForTurn: async (_owner, _base, d) => {
        deadline = d;
        return false;
      },
    });
    expect(cw.state.sent).toEqual([]);
    expect(await dispatchOf("ev-turn")).toMatchObject({
      status: "not_sent",
      reason: "turn_in_flight",
    });
    expect(deadline).toBeGreaterThan(0);
    expect(deadline).toBeLessThanOrEqual(
      Date.now() + PROACTIVE_TURN_WAIT_MAX_MS,
    );
  });

  test("a dispatch taken over while it waited sends nothing and keeps the other run's ending", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990016";
    await fire(event("ev-taken", { to: { phone } }), {
      waitForTurn: async () => {
        const d = await dispatchOf("ev-taken");
        await runProactiveDispatch({
          tenantId,
          dispatchId: d.id,
          deliveryId: d.inboundDeliveryId as bigint,
          phone,
          data: { patient: "Ana", time: "14:30" },
          base: appDb,
          deps: dispatchDeps(),
        });
        return true;
      },
    });
    expect(cw.state.sent).toEqual([]);
    expect(await dispatchOf("ev-taken")).toMatchObject({
      status: "failed",
      reason: "interrupted",
    });
    expect(await eventIdsOf("ev-taken")).toHaveLength(1);
  });

  test("a test-mode agent sends to the conversation the gate judged, even when it is resolved meanwhile", async () => {
    cw = fakeChatwoot();
    const contactId = 9500;
    cw.state.contacts.set("+5521999990017", contactId);
    cw.state.conversations.push({
      id: 9501,
      inboxId: CW_INBOX,
      contactId,
      status: "open",
      assigneeId: null,
    });
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 9501,
        inboxId: inboxDbId,
        contactInboxId: 9502,
        status: "open",
        threadId: `${tenantId}:${instanceId}:9501`,
        testActivatedAt: new Date(),
      },
    });
    cw.state.beforeList = (calls) => {
      if (calls > 1)
        for (const c of cw.state.conversations)
          if (c.id === 9501) c.status = "resolved";
    };
    await suDb.agent.update({ where: { id: agentId }, data: { mode: "test" } });
    try {
      await fire(event("ev-test-same", { to: { phone: "+5521999990017" } }));
      expect(cw.state.sent.map((s) => s.conversationId)).toEqual([9501]);
      expect(cw.state.conversations).toHaveLength(1);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "production" },
      });
    }
  });

  test("a failure reported before the send learned the message id ends the dispatch failed, and is no reply to resend", async () => {
    cw = fakeChatwoot();
    const matched: boolean[] = [];
    cw.state.onSent = async (sent) => {
      const m = await observeProactiveDelivery({
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: sent.messageId,
        sendId: sent.sendId,
        status: null,
        externalError: "131026: Message undeliverable",
        base: appDb,
      });
      matched.push(m);
    };
    await fire(event("ev-early", { to: { phone: "+5521999990018" } }));
    expect(matched).toEqual([true]);
    const row = await dispatchOf("ev-early");
    expect(row).toMatchObject({
      status: "failed",
      reason: "131026: Message undeliverable",
      chatwootMessageId: cw.state.sent[0]?.messageId,
    });
    expect(row.recordSecret).toBeNull();
    expect(row.recordArmedAt).toBeNull();
    expect(await eventIdsOf("ev-early")).toHaveLength(1);
  });

  test("a send names itself before the POST, and the template carries that name to Chatwoot", async () => {
    cw = fakeChatwoot();
    await fire(event("ev-sendid", { to: { phone: "+5521999990020" } }));
    const row = await dispatchOf("ev-sendid");
    expect(row.status).toBe("sent");
    expect(row.sendId).toMatch(new RegExp(`^proactive:${row.id}:`));
    expect(cw.state.sent[0]?.payload.sendId).toBe(row.sendId);
  });

  test("a second dispatch to the same thread does not send while the first one's template is on its way, and the first one's failure stays its own", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990021";
    cw.state.onSent = async (a) => {
      cw.state.onSent = null;
      // The second dispatch runs while the first one still waits for Chatwoot's answer, and the first
      // one's failure arrives before that answer.
      await fire(event("ev-twin-b", { to: { phone } }));
      await observeProactiveDelivery({
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootMessageId: a.messageId,
        sendId: a.sendId,
        status: null,
        externalError: "131026: Message undeliverable",
        base: appDb,
      });
    };
    await fire(event("ev-twin-a", { to: { phone } }));
    expect(cw.state.sent).toHaveLength(1);
    expect(await dispatchOf("ev-twin-a")).toMatchObject({
      status: "failed",
      reason: "131026: Message undeliverable",
      answerUntil: null,
    });
    expect(await dispatchOf("ev-twin-b")).toMatchObject({
      status: "not_sent",
      reason: "turn_in_flight",
    });
  });

  // What the dispatch read before the turn wait, changed while it waits: nothing is sent.
  const changedDuringWait = async (
    eventId: string,
    phone: string,
    change: () => Promise<void>,
    undo: () => Promise<void>,
  ) => {
    try {
      await fire(event(eventId, { to: { phone } }), {
        waitForTurn: async () => {
          await change();
          return true;
        },
      });
    } finally {
      await undo();
    }
    expect(cw.state.sent).toEqual([]);
    return dispatchOf(eventId);
  };

  test("an agent switched to test mode while the dispatch waits sends nothing", async () => {
    cw = fakeChatwoot();
    const row = await changedDuringWait(
      "ev-to-test",
      "+5521999990022",
      () =>
        suDb.agent
          .update({ where: { id: agentId }, data: { mode: "test" } })
          .then(() => {}),
      () =>
        suDb.agent
          .update({ where: { id: agentId }, data: { mode: "production" } })
          .then(() => {}),
    );
    expect(row).toMatchObject({ status: "not_sent", reason: "mode_changed" });
  });

  test("a definition moved to another of the agent's inboxes while its inbox went to another agent sends nothing", async () => {
    cw = fakeChatwoot();
    const row = await changedDuringWait(
      "ev-swap",
      "+5521999990023",
      async () => {
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { agentId: otherAgentId },
        });
        await suDb.proactiveMessageDefinition.update({
          where: { id: definitionId },
          data: { inboxId: baileysInboxId },
        });
      },
      async () => {
        await suDb.proactiveMessageDefinition.update({
          where: { id: definitionId },
          data: { inboxId: inboxDbId },
        });
        await suDb.inbox.update({
          where: { id: inboxDbId },
          data: { agentId },
        });
      },
    );
    expect(row).toMatchObject({
      status: "not_sent",
      reason: "binding_changed",
    });
  });

  test("a definition edited while the dispatch waits sends nothing", async () => {
    cw = fakeChatwoot();
    const before = await suDb.proactiveMessageDefinition.findUniqueOrThrow({
      where: { id: definitionId },
      select: { description: true },
    });
    const row = await changedDuringWait(
      "ev-edited",
      "+5521999990024",
      () =>
        suDb.proactiveMessageDefinition
          .update({
            where: { id: definitionId },
            data: { description: "outra descrição" },
          })
          .then(() => {}),
      () =>
        suDb.proactiveMessageDefinition
          .update({
            where: { id: definitionId },
            data: { description: before.description },
          })
          .then(() => {}),
    );
    expect(row).toMatchObject({
      status: "not_sent",
      reason: "definition_changed",
    });
  });

  test("a test conversation switched off while the dispatch waits sends nothing", async () => {
    cw = fakeChatwoot();
    const contactId = 9600;
    cw.state.contacts.set("+5521999990025", contactId);
    cw.state.conversations.push({
      id: 9601,
      inboxId: CW_INBOX,
      contactId,
      status: "open",
      assigneeId: null,
    });
    const mirror = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 9601,
        inboxId: inboxDbId,
        contactInboxId: 9602,
        status: "open",
        threadId: `${tenantId}:${instanceId}:9601`,
        testActivatedAt: new Date(),
      },
    });
    await suDb.agent.update({ where: { id: agentId }, data: { mode: "test" } });
    const row = await changedDuringWait(
      "ev-test-off",
      "+5521999990025",
      () =>
        suDb.conversation
          .update({ where: { id: mirror.id }, data: { testActivatedAt: null } })
          .then(() => {}),
      () =>
        suDb.agent
          .update({ where: { id: agentId }, data: { mode: "production" } })
          .then(() => {}),
    );
    expect(row).toMatchObject({
      status: "not_sent",
      reason: "conversation_changed",
    });
  });

  // ── what a send leaves behind ──

  const armedLog = () => {
    const armed: Array<Record<string, unknown>> = [];
    return {
      armed,
      arm: async (a: unknown) => {
        armed.push(a as Record<string, unknown>);
      },
    };
  };

  test("a send whose answer is lost after Chatwoot wrote it is read back by its send id, sent, and its record queued", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    const { armed, arm } = armedLog();
    await fire(event("ev-lost-answer", { to: { phone: "+5521999990030" } }), {
      arm,
    });
    expect(cw.state.sent).toHaveLength(1);
    const row = await dispatchOf("ev-lost-answer");
    expect(row).toMatchObject({
      status: "sent",
      chatwootMessageId: cw.state.sent[0]?.messageId,
    });
    expect(armed).toHaveLength(1);
    expect(await eventIdsOf("ev-lost-answer")).toEqual([]);
  });

  test("a send that cannot be read back ends send_unconfirmed, and the channel's later report under its send id makes it sent", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    cw.state.readFails = true;
    await fire(event("ev-unconfirmed", { to: { phone: "+5521999990031" } }));
    // The end of its window is already there: a report can still open it, and the content retention
    // holds what it needs until then.
    expect((await dispatchOf("ev-unconfirmed"))?.answerUntil).toBeInstanceOf(
      Date,
    );
    expect(await dispatchOf("ev-unconfirmed")).toMatchObject({
      status: "failed",
      reason: "send_unconfirmed",
    });
    const landed = cw.state.sent[0];
    const { armed, arm } = armedLog();
    await observeProactiveDelivery({
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootMessageId: landed?.messageId as number,
      sendId: landed?.payload.sendId as string,
      status: null,
      externalError: null,
      base: appDb,
      arm,
    });
    expect(await dispatchOf("ev-unconfirmed")).toMatchObject({
      status: "sent",
      chatwootMessageId: landed?.messageId,
    });
    expect(armed).toHaveLength(1);
  });

  test("a definition edited between the receptor's answer and the send is not sent", async () => {
    cw = fakeChatwoot();
    const r = await post(
      event("ev-accepted-rev", { to: { phone: "+5521999990032" } }),
    );
    const before = await suDb.proactiveMessageDefinition.findUniqueOrThrow({
      where: { id: definitionId },
      select: { description: true },
    });
    await suDb.proactiveMessageDefinition.update({
      where: { id: definitionId },
      data: { description: "outra mensagem" },
    });
    try {
      await processInboundDelivery({
        deliveryId: r.deliveryId as bigint,
        tenantId,
        base: appDb,
        deps: { proactive: dispatchDeps() },
      });
    } finally {
      await suDb.proactiveMessageDefinition.update({
        where: { id: definitionId },
        data: { description: before.description },
      });
    }
    expect(cw.state.sent).toEqual([]);
    expect(await dispatchOf("ev-accepted-rev")).toMatchObject({
      status: "not_sent",
      reason: "definition_changed",
    });
  });

  test("the template goes out and its record is queued with the thread taken, and the thread is free after", async () => {
    cw = fakeChatwoot();
    const held: boolean[] = [];
    const ownerOf = () => {
      const contactInboxId = cw.state.pairings.values().next().value as number;
      return {
        tenantId,
        instanceId,
        contactInboxId,
        graphThreadId: contactInboxThreadId(
          tenantId,
          instanceId,
          contactInboxId,
        ),
      };
    };
    cw.state.onSent = async () => {
      held.push((await readTurnClaim(ownerOf(), appDb)).held);
    };
    await fire(event("ev-thread-taken", { to: { phone: "+5521999990033" } }), {
      arm: async () => {
        held.push((await readTurnClaim(ownerOf(), appDb)).held);
      },
    });
    expect(held).toEqual([true, true]);
    expect((await readTurnClaim(ownerOf(), appDb)).held).toBe(false);
  });

  test("a contact-inbox pairing that changes while the dispatch waits sends nothing", async () => {
    cw = fakeChatwoot();
    const contactId = 9700;
    cw.state.contacts.set("+5521999990034", contactId);
    cw.state.pairings.set(`${contactId}:${CW_INBOX}`, 9702);
    cw.state.conversations.push({
      id: 9701,
      inboxId: CW_INBOX,
      contactId,
      status: "open",
      assigneeId: null,
    });
    const mirror = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: 9701,
        inboxId: inboxDbId,
        contactInboxId: 9702,
        status: "open",
        threadId: `${tenantId}:${instanceId}:9701`,
      },
    });
    const row = await changedDuringWait(
      "ev-repaired",
      "+5521999990034",
      () =>
        suDb.conversation
          .update({ where: { id: mirror.id }, data: { contactInboxId: 9703 } })
          .then(() => {}),
      async () => {},
    );
    expect(row).toMatchObject({
      status: "not_sent",
      reason: "conversation_changed",
    });
  });

  test("a customer who has never written gets the message once Chatwoot reports the conversation opened for them", async () => {
    cw = fakeChatwoot();
    let reported: () => void = () => {};
    const report = new Promise<void>((resolve) => {
      reported = resolve;
    });
    cw.state.beforeReport = () => report;
    const { armed, arm } = armedLog();
    const phone = "+5521999990080";
    const fired = fire(event("ev-first-contact", { to: { phone } }), { arm });
    await until(
      "the conversation is asked about",
      () => cw.state.attributeWrites.length > 0,
    );
    expect(cw.state.sent).toEqual([]);
    reported();
    await fired;
    const conversationId = cw.state.conversations[0]?.id as number;
    expect(cw.state.attributeWrites).toEqual([
      {
        conversationId,
        attributes: { [PROACTIVE_AT_ATTRIBUTE]: expect.any(String) },
        // The client that locates carries no bot token.
        asAdmin: true,
      },
    ]);
    expect(await dispatchOf("ev-first-contact")).toMatchObject({
      status: "sent",
      chatwootConversationId: conversationId,
    });
    expect(armed).toHaveLength(1);
    // Known from here on: the next message asks nothing.
    await fire(event("ev-second-contact", { to: { phone } }));
    expect((await dispatchOf("ev-second-contact")).status).toBe("sent");
    expect(cw.state.attributeWrites).toHaveLength(1);
  });

  // A write waits for whoever else can look before it: another writer beside it, or nobody within
  // the time a look takes.
  const besides = () => {
    let writers = 0;
    return async () => {
      writers++;
      const alone = Bun.nanoseconds() + 200e6;
      await until(
        "another writer, or none",
        () => writers > 1 || Bun.nanoseconds() > alone,
      );
    };
  };
  // One dispatch channel per process of the app: each has a hold of its own.
  const channelOfProcess = () => {
    const holds = new CustomerHolds({ connect: holdConnection });
    return (p: { tenantId: bigint; agentId: bigint }) =>
      chatwootProactiveChannel({
        ...p,
        deps: { base: appDb, makeClient: async () => cw.client, holds },
      });
  };
  test.each([
    ["a number that is new, in one process", "new", 1, 194],
    ["a number that is new, across two processes", "new", 2, 195],
    [
      "a contact with only a resolved conversation, across two",
      "resolved",
      2,
      196,
    ],
    ["a contact that has another number too", "merged", 1, 197],
    [
      "a contact that has another number too, in a single-conversation inbox",
      "merged-lock",
      2,
      198,
    ],
  ] as const)(
    "messages sent at once for %s all go out in one conversation",
    async (_, customer, processes, n) => {
      cw = fakeChatwoot();
      const phone = `+5521999990${n}`;
      if (customer === "merged" || customer === "merged-lock") {
        cw.state.contacts.set(phone, 9900);
        cw.state.sourceIds = [phone.slice(1), "5521888880197"];
        cw.state.lockToSingle = customer === "merged-lock";
      }
      if (customer === "resolved") {
        cw.state.contacts.set(phone, 9900);
        cw.state.conversations.push({
          id: 9901,
          inboxId: CW_INBOX,
          contactId: 9900,
          status: "resolved",
          assigneeId: null,
        });
      }
      cw.state.beforeCreate = besides();
      cw.state.beforeOpen = besides();
      const channels = Array.from({ length: processes }, channelOfProcess);
      const ids = [0, 1, 2, 3].map((i) => `ev-once-${n}-${i}`);
      await Promise.all(
        ids.map((id, i) =>
          fire(event(id, { to: { phone } }), {
            channel: channels[i % processes],
            turnDeadline: () => Date.now() + 10_000,
          }),
        ),
      );
      const rows = await Promise.all(ids.map(dispatchOf));
      expect(rows.map((r) => [r.status, r.reason])).toEqual(
        ids.map(() => ["sent", null]),
      );
      expect(new Set(rows.map((r) => r.chatwootConversationId)).size).toBe(1);
      expect(
        cw.state.conversations.filter((c) => c.status !== "resolved"),
      ).toHaveLength(1);
    },
  );

  test("a contact somebody else creates between the look and the create is the one used", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990190";
    cw.state.beforeCreate = (p) => {
      cw.state.contacts.set(p, 9950);
    };
    await fire(event("ev-phone-taken", { to: { phone } }));
    expect(await dispatchOf("ev-phone-taken")).toMatchObject({
      status: "sent",
      reason: null,
    });
    expect(cw.state.conversations.map((c) => c.contactId)).toEqual([9950]);
  });

  test("a message for one customer does not wait for another's", async () => {
    cw = fakeChatwoot();
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const slow = "+5521999990191";
    cw.state.beforeCreate = (p) => (p === slow ? held : undefined);
    const channel = channelOfProcess();
    const first = fire(event("ev-slow", { to: { phone: slow } }), { channel });
    await until("the first holds its customer", async () => {
      const row = await suDb.proactiveDispatch.findFirst({
        where: { tenantId, eventId: "ev-slow" },
      });
      return row?.status === "sending";
    });
    await fire(event("ev-other", { to: { phone: "+5521999990192" } }), {
      channel,
    });
    expect((await dispatchOf("ev-other")).status).toBe("sent");
    expect((await dispatchOf("ev-slow")).status).toBe("sending");
    release();
    await first;
    expect((await dispatchOf("ev-slow")).status).toBe("sent");
  });

  test("a customer let go is free for another process while the first still holds someone else", async () => {
    const one = new CustomerHolds({ connect: holdConnection });
    const other = new CustomerHolds({ connect: holdConnection, waitMs: 0 });
    let release = () => {};
    const busy = one.run(
      "held",
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    await one.run("let-go", async () => {});
    const taken: string[] = [];
    const connection = await holdConnection();
    try {
      for (const key of ["held", "let-go"]) {
        const got = await connection.query<{ ok: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
          [`proactive-customer:${key}`],
        );
        if (got.rows[0]?.ok) taken.push(key);
      }
      expect(taken).toEqual(["let-go"]);
      // Past the wait it goes on without the hold.
      expect(await other.run("held", async () => "went on")).toBe("went on");
    } finally {
      release();
      await busy;
      await connection.end();
    }
  });

  test("a customer with a conversation open is not held", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990189";
    cw.state.contacts.set(phone, 9960);
    cw.state.conversations.push({
      id: 9961,
      inboxId: CW_INBOX,
      contactId: 9960,
      status: "open",
      assigneeId: null,
    });
    let opened = 0;
    const holds = new CustomerHolds({
      connect: () => {
        opened++;
        return holdConnection();
      },
    });
    const channel = (p: { tenantId: bigint; agentId: bigint }) =>
      chatwootProactiveChannel({
        ...p,
        deps: { base: appDb, makeClient: async () => cw.client, holds },
      });
    await fire(event("ev-known", { to: { phone } }), { channel });
    expect(await dispatchOf("ev-known")).toMatchObject({
      status: "sent",
      chatwootConversationId: 9961,
    });
    expect(opened).toBe(0);
  });

  test("the messages queued for one customer spend one wait together", async () => {
    const connection = await holdConnection();
    await connection.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
      "proactive-customer:elsewhere",
    ]);
    let tries = 0;
    const holds = new CustomerHolds({
      waitMs: 250,
      connect: async () => {
        const inner = await holdConnection();
        return {
          end: () => inner.end(),
          query: ((text: string, values: unknown[]) => {
            if (text.includes("try_advisory")) tries++;
            return inner.query(text, values);
          }) as typeof inner.query,
        };
      },
    });
    try {
      const perRun: number[] = [];
      await Promise.all(
        [0, 1, 2].map(() =>
          holds.run("elsewhere", async () => {
            perRun.push(tries);
          }),
        ),
      );
      // The first waits it out. The others find the wait spent and try once each.
      const [first = 0, second, third] = perRun;
      expect(first).toBeGreaterThan(1);
      expect([second, third]).toEqual([first + 1, first + 2]);
    } finally {
      await connection.end();
    }
  });

  test("a hold that cannot be taken does not stop the message", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990193";
    const down = new CustomerHolds({
      connect: async () => {
        throw new Error("no connection");
      },
    });
    const channel = (p: { tenantId: bigint; agentId: bigint }) =>
      chatwootProactiveChannel({
        ...p,
        deps: { base: appDb, makeClient: async () => cw.client, holds: down },
      });
    await fire(event("ev-no-hold", { to: { phone } }), { channel });
    expect((await dispatchOf("ev-no-hold")).status).toBe("sent");
  });

  // A conversation the mirror holds with no pairing, for an agent in test.
  test.each([
    ["switched on", new Date(), "sent", 1],
    ["off", null, "not_sent", 0],
  ] as const)(
    "a test conversation with no pairing is asked about only where the test is %s",
    async (_, testActivatedAt, status, writes) => {
      cw = fakeChatwoot();
      const id = 9810 + writes;
      const phone = `+552199999008${1 + writes}`;
      cw.state.contacts.set(phone, id + 10);
      cw.state.conversations.push({
        id,
        inboxId: CW_INBOX,
        contactId: id + 10,
        status: "open",
        assigneeId: null,
      });
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: id,
          inboxId: inboxDbId,
          status: "open",
          threadId: `${tenantId}:${instanceId}:${id}`,
          testActivatedAt,
        },
      });
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "test" },
      });
      try {
        await fire(event(`ev-test-pairing-${writes}`, { to: { phone } }));
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { mode: "production" },
        });
      }
      expect((await dispatchOf(`ev-test-pairing-${writes}`)).status).toBe(
        status,
      );
      expect(cw.state.attributeWrites).toHaveLength(writes);
      expect(cw.state.sent).toHaveLength(writes);
    },
  );

  test("a conversation whose contact-inbox pairing cannot be learned is not sent to", async () => {
    cw = fakeChatwoot();
    cw.state.noPairing = true;
    await fire(event("ev-no-pairing", { to: { phone: "+5521999990035" } }));
    expect(cw.state.sent).toEqual([]);
    expect(await dispatchOf("ev-no-pairing")).toMatchObject({
      status: "not_sent",
      reason: "pairing_unavailable",
    });
    // Tried again, it takes up the conversation the first try left, and opens no other.
    const conversationId = cw.state.conversations[0]?.id as number;
    cw.state.noPairing = false;
    await fire(event("ev-no-pairing-2", { to: { phone: "+5521999990035" } }));
    expect(cw.state.conversations).toHaveLength(1);
    expect(await dispatchOf("ev-no-pairing-2")).toMatchObject({
      status: "sent",
      chatwootConversationId: conversationId,
    });
  });

  test("a send Chatwoot answers without a message id keeps its record owed, and the report under its send id queues it", async () => {
    cw = fakeChatwoot();
    cw.state.sendAnswersNoId = true;
    const first = armedLog();
    await fire(event("ev-no-id", { to: { phone: "+5521999990036" } }), {
      arm: first.arm,
    });
    const row = await dispatchOf("ev-no-id");
    expect(row).toMatchObject({ status: "sent", chatwootMessageId: null });
    expect(row.recordSecret).not.toBeNull();
    expect(first.armed).toEqual([]);
    const landed = cw.state.sent[0];
    const later = armedLog();
    await observeProactiveDelivery({
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootMessageId: landed?.messageId as number,
      sendId: landed?.payload.sendId as string,
      status: null,
      externalError: null,
      base: appDb,
      arm: later.arm,
    });
    expect(later.armed).toHaveLength(1);
    expect(later.armed[0]).toMatchObject({ messageId: landed?.messageId });
  });

  // Runs `run` with the writes `when` describes refused by the database, all of them or only the first.
  const refusingWrites = async (
    table: string,
    when: string,
    run: () => unknown,
    opts?: { once?: boolean },
  ) => {
    await suDb.$executeRawUnsafe("CREATE SEQUENCE refused_writes");
    await suDb.$executeRawUnsafe("GRANT USAGE ON refused_writes TO PUBLIC");
    await suDb.$executeRawUnsafe(
      `CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('refused_writes') <= ${opts?.once ? 1 : 1_000_000} THEN RAISE EXCEPTION 'write refused'; END IF; RETURN NEW; END $$`,
    );
    await suDb.$executeRawUnsafe(
      `CREATE TRIGGER refuse_write BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse_write()`,
    );
    try {
      await run();
    } finally {
      await suDb.$executeRawUnsafe("DROP FUNCTION refuse_write() CASCADE");
      await suDb.$executeRawUnsafe("DROP SEQUENCE refused_writes");
    }
  };
  const LIMIT_ONE = { limits: { maxProactivePerDay: 1 } };
  const withSettings = async (settings: object, run: () => Promise<void>) => {
    await suDb.agent.update({ where: { id: agentId }, data: { settings } });
    try {
      await run();
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: {} },
      });
    }
  };
  const report = (
    landed: { messageId: number; sendId: string | null },
    status: string | null,
    externalError: string | null = null,
    arm?: ProactiveDispatchDeps["arm"],
  ) =>
    observeProactiveDelivery({
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootMessageId: landed.messageId,
      sendId: landed.sendId,
      status,
      externalError,
      base: appDb,
      ...(arm ? { arm } : {}),
    });

  // How the first send ended, and whether the day's only message was spent on it.
  test.each([
    ["landed and lost its answer", { lands: "hang up" }, "sent", null, true],
    [
      "lost its answer and could not be read back",
      { lands: "hang up", readFails: true },
      "failed",
      "send_unconfirmed",
      true,
    ],
    [
      "timed out and was not found",
      { fails: new Error("The operation timed out.") },
      "failed",
      "send_unconfirmed",
      true,
    ],
    [
      "a proxy answered 502 for and was not found",
      { fails: new ChatwootApiError(502, "/messages") },
      "failed",
      "send_unconfirmed",
      true,
    ],
    [
      "Chatwoot gave up on, asking for it again, and was not found",
      {
        fails: new ChatwootApiError(503, "/messages", undefined, {
          retryAfter: true,
        }),
      },
      "failed",
      expect.stringMatching(/^channel_error: .*503/),
      false,
    ],
    [
      "Chatwoot gave up on and could not be read back",
      {
        fails: new ChatwootApiError(503, "/messages", undefined, {
          retryAfter: true,
        }),
        readFails: true,
      },
      "failed",
      "send_unconfirmed",
      true,
    ],
    [
      "Chatwoot refused",
      { fails: new ChatwootApiError(422, "/messages"), readFails: true },
      "failed",
      expect.stringMatching(/^channel_error: .*422/),
      false,
    ],
  ] as Array<
    [
      string,
      { lands?: string; fails?: Error; readFails?: boolean },
      string,
      string | null,
      boolean,
    ]
  >)(
    "with a limit of one a day, after a send that %s",
    async (n, how, first, reason, spent) => {
      cw = fakeChatwoot();
      // Its letters, not its length: two of the names are as long as each other.
      const id = `ev-count-${n.replaceAll(" ", "-")}`;
      const phone = `+55219999${[...n].reduce((s, c) => s + c.charCodeAt(0), 90_000)}`;
      // What makes the read-back prove an absence instead of finding an empty conversation.
      cw.state.onRead = async () => {
        const conversationId = cw.state.conversations[0]?.id as number;
        if (cw.state.sent.length === 0)
          cw.state.sent.push({ conversationId, messageId: 1, payload: {} });
      };
      await withSettings(LIMIT_ONE, async () => {
        cw.state.sendLandsThenThrows = how.lands ?? null;
        cw.state.sendFails = how.fails ?? null;
        cw.state.readFails = how.readFails ?? false;
        await fire(event(`${id}-a`, { to: { phone } }));
        expect(await dispatchOf(`${id}-a`)).toMatchObject({
          status: first,
          reason,
        });
        const before = cw.state.sent.length;
        cw.state.sendLandsThenThrows = null;
        cw.state.sendFails = null;
        cw.state.readFails = false;
        await fire(event(`${id}-b`, { to: { phone } }));
        expect(cw.state.sent.length - before).toBe(spent ? 0 : 1);
        expect((await dispatchOf(`${id}-b`)).reason).toBe(
          spent ? "proactive_limit" : null,
        );
      });
    },
  );

  test("a send proven never written by the second look, the first having failed, does not count", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = new ChatwootApiError(503, "/messages", undefined, {
      retryAfter: true,
    });
    let looks = 0;
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      findSent: async () => {
        looks += 1;
        if (looks === 1) throw new Error("the database is gone");
        return { known: true as const, id: null };
      },
    });
    const phone = "+5521999990090";
    await withSettings(LIMIT_ONE, async () => {
      await fire(event("ev-second-look-a", { to: { phone } }), { channel });
      expect((await dispatchOf("ev-second-look-a")).reason).toMatch(/503/);
      cw.state.sendFails = null;
      await fire(event("ev-second-look-b", { to: { phone } }));
    });
    expect(looks).toBe(2);
    expect((await dispatchOf("ev-second-look-b")).status).toBe("sent");
  });

  // A contact two were merged into, the newer conversation being of the other number. The agent knows
  // the pairing of neither, and only the one the message goes to is asked about.
  test.each([
    [false, "ev-merged", "+5521999990091", 9831, "sent"],
    [true, "ev-merged-single", "+5521999990092", 9841, "sent"],
    [true, "ev-merged-other", "+5521999990093", null, "failed"],
    [false, "ev-merged-opens", "+5521999990095", null, "sent"],
  ] as const)(
    "with single conversation %p, %s reaches only a conversation of its own number",
    async (lock, id, phone, own, status) => {
      cw = fakeChatwoot();
      cw.state.lockToSingle = lock;
      const contactId = 9800;
      cw.state.contacts.set(phone, contactId);
      const base = { inboxId: CW_INBOX, contactId, assigneeId: null };
      if (own)
        cw.state.conversations.push({
          ...base,
          id: own,
          status: "open",
          sourceId: phone.slice(1),
        });
      cw.state.conversations.push({
        ...base,
        id: 9850,
        status: "open",
        sourceId: "5521988887777",
      });
      await fire(event(id, { to: { phone } }));
      const opened = cw.state.conversations.find(
        (c) => c.id !== own && c.id !== 9850,
      );
      const target = own ?? opened?.id;
      const reached = status === "sent" && target ? [target] : [];
      expect(opened !== undefined).toBe(status === "sent" && own === null);
      expect(cw.state.attributeWrites.map((w) => w.conversationId)).toEqual(
        reached,
      );
      expect(cw.state.sent.map((s) => s.conversationId)).toEqual(reached);
      expect(reached).toHaveLength(status === "sent" ? 1 : 0);
      expect(await dispatchOf(id)).toMatchObject({
        status,
        reason: status === "sent" ? null : "conversation_unavailable",
      });
    },
  );

  // The other number's conversation is the one an unreported send left with no message, so nothing in
  // Chatwoot's listing says whose it is.
  test.each([
    ["not known", false, true, "ev-empty-own", "+5521999990100", "sent"],
    ["known", false, true, "ev-empty-own-known", "+5521999990101", "sent"],
    ["not known", false, false, "ev-empty-only", "+5521999990102", "sent"],
    ["known", false, false, "ev-empty-only-known", "+5521999990103", "sent"],
    ["not known", true, true, "ev-empty-single", "+5521999990104", "sent"],
    ["known", true, false, "ev-empty-other", "+5521999990105", "failed"],
  ] as const)(
    "a merged contact's conversation with no message, its pairing %s, single conversation %p, own one %p: %s never reaches the other number",
    async (pairingKnown, lock, hasOwn, id, phone, status) => {
      cw = fakeChatwoot();
      cw.state.lockToSingle = lock;
      const contactId = Number(phone.slice(-6));
      const [own, other] = [contactId * 10 + 1, contactId * 10 + 2];
      cw.state.contacts.set(phone, contactId);
      const base = { inboxId: CW_INBOX, contactId, assigneeId: null };
      if (hasOwn)
        cw.state.conversations.push({
          ...base,
          id: own,
          status: "open",
          sourceId: phone.slice(1),
        });
      cw.state.conversations.push({
        ...base,
        id: other,
        status: "pending",
        sourceId: "5521988887777",
        empty: true,
      });
      if (pairingKnown === "known")
        await suDb.conversation.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: other,
            inboxId: inboxDbId,
            contactInboxId: contactId,
            status: "pending",
            threadId: `${tenantId}:${instanceId}:${other}`,
          },
        });
      await fire(event(id, { to: { phone } }));
      const reached = cw.state.sent.map((s) => s.conversationId);
      expect(reached).not.toContain(other);
      expect(reached).toHaveLength(status === "sent" ? 1 : 0);
      if (hasOwn) expect(reached).toEqual([own]);
      expect(cw.state.attributeWrites.map((w) => w.conversationId)).toEqual(
        reached,
      );
      expect(await dispatchOf(id)).toMatchObject({
        status,
        reason: status === "sent" ? null : "conversation_unavailable",
      });
    },
  );

  // The contact's number was changed, or it had none in this inbox before a merge.
  test.each([
    ["ev-only-other", "+5521999990116", {}],
    // Opened for this number, on a pairing that is no longer of it.
    [
      "ev-only-other-stamped",
      "+5521999990117",
      { fazer_ai_proactive_to: "+5521999990117" },
    ],
  ])(
    "%s: a conversation with no message is not used when the contact's only pairing is another number",
    async (id, phone, customAttributes) => {
      cw = fakeChatwoot();
      const contactId = Number(phone.slice(-6));
      cw.state.contacts.set(phone, contactId);
      cw.state.sourceIds = ["5521888880116"];
      cw.state.conversations.push({
        id: contactId * 10,
        inboxId: CW_INBOX,
        contactId,
        status: "pending",
        assigneeId: null,
        sourceId: "5521888880116",
        empty: true,
        customAttributes,
      });
      await fire(event(id, { to: { phone } }));
      expect(cw.state.sent).toHaveLength(1);
      expect(cw.state.sent[0]?.conversationId).not.toBe(contactId * 10);
    },
  );

  // On the official API a contact can have a WhatsApp user id beside the number, its own or, after a
  // merge, another person's. The conversation of the id is newer in every case.
  test.each([
    ["ev-user-id-open", "+5521999990110", "open", false, false, "own"],
    ["ev-user-id-resolved", "+5521999990111", "resolved", false, false, "new"],
    ["ev-user-id-none", "+5521999990112", null, false, false, "new"],
    ["ev-user-id-lock-own", "+5521999990113", "resolved", true, false, "own"],
    ["ev-user-id-lock", "+5521999990114", null, true, false, "none"],
    ["ev-user-id-only", "+5521999990115", null, false, true, "id"],
  ] as const)(
    "%s: the conversation of a WhatsApp user id is used only when the contact has no other identity",
    async (id, phone, own, lock, onlyId, target) => {
      cw = fakeChatwoot();
      cw.state.lockToSingle = lock;
      const contactId = Number(phone.slice(-6));
      cw.state.contacts.set(phone, contactId);
      if (onlyId) cw.state.sourceIds = ["BR.1234567890"];
      const base = { inboxId: CW_INBOX, contactId, assigneeId: null };
      const ownId = contactId * 10 + 1;
      const userId = contactId * 10 + 2;
      if (own)
        cw.state.conversations.push({
          ...base,
          id: ownId,
          status: own,
          sourceId: phone.slice(1),
        });
      cw.state.conversations.push({
        ...base,
        id: userId,
        status: "open",
        sourceId: "BR.1234567890",
      });
      await fire(event(id, { to: { phone } }));
      const sent = cw.state.sent.map((s) => s.conversationId);
      if (target === "none") expect(sent).toEqual([]);
      else if (target === "new") {
        expect(sent).toHaveLength(1);
        expect([ownId, userId]).not.toContain(sent[0] as number);
      } else expect(sent).toEqual([target === "own" ? ownId : userId]);
    },
  );

  test.each([
    ["an ordinary event took", "ev-old-key", { kind: "agent_nudge" }],
    [
      "another dispatch took",
      "ev-other-key",
      { kind: PROACTIVE_MESSAGE_KIND, dispatchId: "1" },
    ],
    ["nobody took", "ev-own-key", null],
  ])("an event whose key %s is sent, once", async (_, id, payload) => {
    cw = fakeChatwoot();
    if (payload)
      await suDb.inboundDelivery.create({
        data: {
          tenantId,
          integrationInstanceId: genericId,
          externalId: "x",
          dedupeKey: `proactive:${id}`,
          payload,
          status: "PROCESSED",
        },
      });
    const body = event(id, { to: { phone: "+5521999990094" } });
    await fire(body);
    const row = await dispatchOf(id);
    expect(row.status).toBe("sent");
    // A crash that lost the link: the replay finds the same row instead of writing another.
    await suDb.proactiveDispatch.update({
      where: { id: row.id },
      data: { status: "queued", inboundDeliveryId: null },
    });
    await post(body);
    expect((await dispatchOf(id)).inboundDeliveryId).toBe(
      row.inboundDeliveryId,
    );
    expect(cw.state.sent).toHaveLength(1);
  });

  test("a template written after it was looked for and not found is sent on the channel's report, with its record", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = "The operation timed out.";
    cw.state.onRead = async () => {
      const conversationId = cw.state.conversations[0]?.id as number;
      cw.state.sent.push({ conversationId, messageId: 1, payload: {} });
    };
    await fire(event("ev-late-write", { to: { phone: "+5521999990071" } }));
    const row = await dispatchOf("ev-late-write");
    expect(row).toMatchObject({ status: "failed", reason: "send_unconfirmed" });
    const { armed, arm } = armedLog();
    const messageId = cw.state.nextId++;
    await report({ messageId, sendId: row.sendId }, "delivered", null, arm);
    expect(await dispatchOf("ev-late-write")).toMatchObject({
      status: "delivered",
      chatwootMessageId: messageId,
    });
    expect(armed).toHaveLength(1);
  });

  test("a send that lost its answer after its dispatch was deleted counts, landed or not being unknown", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    cw.state.onSent = async () => {
      cw.state.onSent = null;
      await suDb.proactiveDispatch.deleteMany({
        where: { tenantId, eventId: "ev-gone-a" },
      });
    };
    const phone = "+5521999990066";
    await withSettings(LIMIT_ONE, async () => {
      await fire(event("ev-gone-a", { to: { phone } }));
      cw.state.sendLandsThenThrows = null;
      await fire(event("ev-gone-b", { to: { phone } }));
    });
    expect(cw.state.sent).toHaveLength(1);
    expect((await dispatchOf("ev-gone-b")).reason).toBe("proactive_limit");
  });

  test("a send that lost its answer is read back, and its record queued, with the thread still taken", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    const held: boolean[] = [];
    const look = async () => {
      const contactInboxId = cw.state.pairings.values().next().value as number;
      const owner = {
        tenantId,
        instanceId,
        contactInboxId,
        graphThreadId: contactInboxThreadId(
          tenantId,
          instanceId,
          contactInboxId,
        ),
      };
      held.push((await readTurnClaim(owner, appDb)).held);
    };
    cw.state.onRead = look;
    await fire(event("ev-lost-held", { to: { phone: "+5521999990051" } }), {
      arm: look,
    });
    await look();
    expect(held).toEqual([true, true, false]);
  });

  // The first attempt at ending the send fails, by either road. The second one reads a lost answer
  // back, and needs no read for one that came.
  test.each([
    ["its lost answer could not be settled", "hang up"],
    ["the write of its answer failed", null],
  ] as const)(
    "a send is settled again, and its record queued, with the thread still taken when %s",
    async (_, lands) => {
      cw = fakeChatwoot();
      cw.state.sendLandsThenThrows = lands;
      const seen: string[] = [];
      const look = async (at: string) => {
        const contactInboxId = cw.state.pairings.values().next()
          .value as number;
        const graphThreadId = contactInboxThreadId(
          tenantId,
          instanceId,
          contactInboxId,
        );
        const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
        const { held } = await readTurnClaim(owner, appDb);
        seen.push(`${at} ${held ? "held" : "free"}`);
      };
      const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
        ...channelFor(p),
        findSent: async (...a: Parameters<ProactiveChannel["findSent"]>) => {
          await look("read");
          if (seen.length === 1) throw new Error("the database is gone");
          return channelFor(p).findSent(...a);
        },
      });
      const id = `ev-held-again-${lands === null}`;
      const phone = `+552199999007${lands === null ? 2 : 3}`;
      const send = () =>
        fire(event(id, { to: { phone } }), {
          channel,
          arm: () => look("record"),
        });
      if (lands === null)
        await refusingWrites(
          "proactive_dispatches",
          "NEW.status = 'sent'",
          send,
          { once: true },
        );
      else await send();
      expect(await dispatchOf(id)).toMatchObject({
        status: "sent",
        chatwootMessageId: cw.state.sent[0]?.messageId,
      });
      await look("after");
      expect(seen).toEqual([
        ...(lands === null ? [] : ["read held", "read held"]),
        "record held",
        "after free",
      ]);
    },
  );

  test("a refused send gives its count back also when its end could not be written at first", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = new ChatwootApiError(422, "/messages");
    const phone = "+5521999990079";
    await withSettings(LIMIT_ONE, async () => {
      await refusingWrites(
        "proactive_dispatches",
        "NEW.status = 'failed'",
        () => fire(event("ev-refused-a", { to: { phone } })),
        { once: true },
      );
      expect((await dispatchOf("ev-refused-a")).reason).toMatch(
        /^channel_error: .*422/,
      );
      cw.state.sendFails = null;
      await fire(event("ev-refused-b", { to: { phone } }));
      expect((await dispatchOf("ev-refused-b")).status).toBe("sent");
    });
  });

  test("a send that timed out is unconfirmed too when it is the second attempt that does not find it", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = "The operation timed out.";
    let looks = 0;
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      findSent: async () => {
        looks += 1;
        if (looks === 1) throw new Error("the database is gone");
        return { known: true as const, id: null };
      },
    });
    await fire(event("ev-second-look", { to: { phone: "+5521999990076" } }), {
      channel,
    });
    expect(looks).toBe(2);
    expect(await dispatchOf("ev-second-look")).toMatchObject({
      status: "failed",
      reason: "send_unconfirmed",
    });
  });

  test("a send that could not be settled twice is left to a later run, which settles it", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    let looks = 0;
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      findSent: async () => {
        looks += 1;
        throw new Error("the database is gone");
      },
    });
    await expect(
      fire(event("ev-twice", { to: { phone: "+5521999990074" } }), { channel }),
    ).rejects.toThrow("the database is gone");
    expect(looks).toBe(2);
    const row = await dispatchOf("ev-twice");
    expect(row.status).toBe("sending");
    // By then the request is long over, so not finding the message is enough to say it failed.
    const status = await runProactiveDispatch({
      tenantId,
      dispatchId: row.id,
      deliveryId: row.inboundDeliveryId as bigint,
      phone: "+5521999990074",
      data: {},
      base: appDb,
      deps: dispatchDeps({
        channel: (p) => ({
          ...channelFor(p),
          findSent: async () => ({ known: true as const, id: null }),
        }),
      }),
    });
    expect(status).toBe("failed");
    expect((await dispatchOf("ev-twice")).reason).toBe("interrupted");
  });

  test("a thread that could not be released does not have the send settled a third time", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = "The operation timed out.";
    let looks = 0;
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      findSent: async () => {
        looks += 1;
        if (looks <= 2) throw new Error("the database is gone");
        return { known: true as const, id: null };
      },
    });
    await refusingWrites(
      "agent_threads",
      "NEW.turn_holders < OLD.turn_holders",
      () =>
        expect(
          fire(event("ev-no-release", { to: { phone: "+5521999990077" } }), {
            channel,
          }),
        ).rejects.toThrow("the database is gone"),
    );
    expect(looks).toBe(2);
    expect((await dispatchOf("ev-no-release")).status).toBe("sending");
  });

  test("a send that failed before the request went out ends with its reason and does not count", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990078";
    // No bot of this agent on the account: the client the send goes through cannot be made.
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      sendTemplate: channelFor({ ...p, agentId: 0n }).sendTemplate,
    });
    await withSettings(LIMIT_ONE, async () => {
      await fire(event("ev-no-bot-a", { to: { phone } }), { channel });
      expect(await dispatchOf("ev-no-bot-a")).toMatchObject({
        status: "failed",
        reason: expect.stringMatching(/^channel_error: .*no bot/),
      });
      await fire(event("ev-no-bot-b", { to: { phone } }));
      expect((await dispatchOf("ev-no-bot-b")).status).toBe("sent");
    });
  });

  test("a dispatch over the limit whose end could not be written is not one whose send is unconfirmed", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990075";
    await withSettings(LIMIT_ONE, async () => {
      await fire(event("ev-over-a", { to: { phone } }));
      // Nothing was posted, so nothing depends on reading the conversation.
      cw.state.readFails = true;
      await refusingWrites(
        "proactive_dispatches",
        "NEW.status = 'not_sent'",
        () => fire(event("ev-over-b", { to: { phone } })),
      );
      expect(cw.state.sent).toHaveLength(1);
      expect((await dispatchOf("ev-over-b")).reason).toStartWith(
        "channel_error: ",
      );
    });
  });

  test("a record that could not be queued after a lost answer leaves the send counted and the delivery to be run again", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    let asked = 0;
    const phone = "+5521999990052";
    await withSettings(LIMIT_ONE, async () => {
      await expect(
        fire(event("ev-lost-owed", { to: { phone } }), {
          arm: async () => {
            asked += 1;
            throw new Error("queue down");
          },
        }),
      ).rejects.toThrow("queue down");
      expect(asked).toBe(1);
      expect(await dispatchOf("ev-lost-owed")).toMatchObject({
        status: "sent",
        recordArmedAt: null,
      });
      cw.state.sendLandsThenThrows = null;
      await fire(event("ev-lost-owed-2", { to: { phone } }));
      expect(cw.state.sent).toHaveLength(1);
    });
  });

  test("a dispatch that could not be settled after a lost answer keeps its count, and ends on the next look", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    const phone = "+5521999990053";
    let looks = 0;
    const channel = (p: { tenantId: bigint; agentId: bigint }) => ({
      ...channelFor(p),
      findSent: async (...a: Parameters<ProactiveChannel["findSent"]>) => {
        looks += 1;
        if (looks === 1) throw new Error("the database is gone");
        return channelFor(p).findSent(...a);
      },
    });
    await withSettings(LIMIT_ONE, async () => {
      await fire(event("ev-unsettled", { to: { phone } }), { channel });
      expect(looks).toBe(2);
      expect((await dispatchOf("ev-unsettled")).status).toBe("sent");
      cw.state.sendLandsThenThrows = null;
      await fire(event("ev-unsettled-2", { to: { phone } }));
      expect(cw.state.sent).toHaveLength(1);
    });
  });

  // The channel's report arrives while the POST is still waiting.
  test.each([
    ["delivered", null, "delivered", null],
    ["sent", null, "sent", null],
    ["no status", null, "sent", null],
    ["failed", "131026: Undeliverable", "failed", "131026: Undeliverable"],
  ] as const)(
    "a report of %s during the send is what the dispatch ends with, answered or not",
    async (status, error, ends, reason) => {
      for (const [i, lost] of [false, true].entries()) {
        cw = fakeChatwoot();
        const id = `ev-early-${status}-${lost}`;
        cw.state.sendLandsThenThrows = lost ? "socket hang up" : null;
        cw.state.readFails = lost;
        const { armed, arm } = armedLog();
        cw.state.onSent = async (sent) => {
          await report(
            sent,
            status === "no status" ? null : status,
            error,
            arm,
          );
        };
        await fire(
          event(id, {
            to: { phone: `+552199999${id.length}${i}${status.length}` },
          }),
          { arm },
        );
        const row = await dispatchOf(id);
        expect(row).toMatchObject({
          status: ends,
          reason,
          chatwootMessageId: cw.state.sent[0]?.messageId,
        });
        expect(await eventIdsOf(id)).toHaveLength(ends === "failed" ? 1 : 0);
        expect(armed).toHaveLength(ends === "failed" ? 0 : 1);
      }
    },
  );

  test("a report during the read-back is what the dispatch ends with, over an unreadable conversation and over an absence", async () => {
    for (const readFails of [true, false]) {
      cw = fakeChatwoot();
      cw.state.sendLandsThenThrows = "socket hang up";
      cw.state.readFails = readFails;
      const id = `ev-report-midway-${readFails}`;
      const { armed, arm } = armedLog();
      cw.state.onRead = async () => {
        const [landed] = cw.state.sent;
        if (!landed) return;
        await report(
          {
            messageId: landed.messageId,
            sendId: landed.payload.sendId as string,
          },
          "delivered",
          null,
          arm,
        );
        // Another message in its place: the read proves this one absent.
        landed.payload = {};
      };
      await fire(
        event(id, {
          to: { phone: readFails ? "+5521999990054" : "+5521999990055" },
        }),
        { arm },
      );
      expect(await dispatchOf(id)).toMatchObject({
        status: "delivered",
        reason: null,
      });
      expect(await eventIdsOf(id)).toEqual([]);
      expect(armed).toHaveLength(1);
    }
  });

  test("a report during the send that could not queue the record leaves it to the send, answered or not", async () => {
    for (const lost of [false, true]) {
      cw = fakeChatwoot();
      cw.state.sendLandsThenThrows = lost ? "socket hang up" : null;
      const id = `ev-early-unarmed-${lost}`;
      const { armed, arm } = armedLog();
      cw.state.onSent = async (sent) => {
        await report(sent, "delivered", null, async () => {
          throw new Error("queue down");
        });
      };
      await fire(
        event(id, {
          to: { phone: lost ? "+5521999990061" : "+5521999990062" },
        }),
        { arm },
      );
      expect((await dispatchOf(id)).status).toBe("delivered");
      expect(armed).toHaveLength(1);
    }
  });

  test("a record that cannot be queued when a dispatch left behind is settled leaves the delivery to be run again", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990063";
    await fire(event("ev-left-behind", { to: { phone } }), armedLog());
    const row = await dispatchOf("ev-left-behind");
    await suDb.proactiveDispatch.update({
      where: { id: row.id },
      data: { status: "sending", recordArmedAt: null },
    });
    await expect(
      runProactiveDispatch({
        tenantId,
        dispatchId: row.id,
        deliveryId: row.inboundDeliveryId as bigint,
        phone,
        data: {},
        base: appDb,
        deps: dispatchDeps({
          arm: async () => {
            throw new Error("queue down");
          },
        }),
      }),
    ).rejects.toThrow("queue down");
    expect((await dispatchOf("ev-left-behind")).status).toBe("sent");
  });

  test("a send nobody confirmed queues no record on a later look, its message id known or not", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    cw.state.readFails = true;
    const phone = "+5521999990065";
    await fire(event("ev-unconf-look", { to: { phone } }));
    const row = await dispatchOf("ev-unconf-look");
    await suDb.proactiveDispatch.update({
      where: { id: row.id },
      data: { chatwootMessageId: cw.state.sent[0]?.messageId as number },
    });
    const { armed, arm } = armedLog();
    await runProactiveDispatch({
      tenantId,
      dispatchId: row.id,
      deliveryId: row.inboundDeliveryId as bigint,
      phone,
      data: {},
      base: appDb,
      deps: dispatchDeps({ arm }),
    });
    expect(armed).toEqual([]);
  });

  test("a refusal of a send already reported as unconfirmed says why, and tells the subscribers once", async () => {
    cw = fakeChatwoot();
    cw.state.sendLandsThenThrows = "socket hang up";
    cw.state.readFails = true;
    await fire(event("ev-unconf-ref", { to: { phone: "+5521999990056" } }));
    const landed = cw.state.sent[0];
    await report(
      {
        messageId: landed?.messageId as number,
        sendId: landed?.payload.sendId as string,
      },
      "failed",
      "131026: Undeliverable",
    );
    expect(await dispatchOf("ev-unconf-ref")).toMatchObject({
      status: "failed",
      reason: "131026: Undeliverable",
      recordSecret: null,
    });
    expect(await eventIdsOf("ev-unconf-ref")).toHaveLength(1);
  });

  // The agent's history after the channel refused a message it had taken, by where its record was.
  test.each(["queued", "written", "moved by a compaction"] as const)(
    "a send refused later no longer reads as received, its record %s",
    async (where) => {
      cw = fakeChatwoot();
      const n = where.length;
      const id = `ev-refused-${n}`;
      const saver = new MemorySaver();
      const work = async () => {
        const row = await dispatchOf(id);
        for (const j of await claimDueTrafficJobs(
          500,
          appDb,
          new Date(),
          tenantId,
        ))
          if (
            j.kind === "INGEST_MESSAGE" &&
            j.payload.recordDispatchId === String(row.id)
          )
            await ingestHandler(j as never, appDb, saver);
      };
      await fire(event(id, { to: { phone: `+55219999903${n}` } }));
      const row = await dispatchOf(id);
      const contactInboxId = cw.state.pairings.values().next().value as number;
      const thread = {
        configurable: {
          thread_id: contactInboxThreadId(tenantId, instanceId, contactInboxId),
        },
      };
      const graph = buildThreadStateGraph(saver);
      const history = async () =>
        ((await graph.getState(thread)).values as { messages?: BaseMessage[] })
          .messages ?? [];
      if (where !== "queued") {
        await work();
        expect(String((await history())[0]?.content)).toContain(
          "Texto que o cliente recebeu",
        );
      }
      if (where === "moved by a compaction") {
        const [kept] = await history();
        await graph.updateState(
          thread,
          {
            messages: [
              new RemoveMessage({ id: kept?.id as string }),
              new HumanMessage({
                id: "ingest:1",
                content: kept?.content ?? "",
                additional_kwargs: kept?.additional_kwargs ?? {},
              }),
              new HumanMessage({ id: "ingest:2", content: "oi" }),
              proactiveRecordMessage(
                1,
                "outro envio",
                { dispatchId: "0", answerUntil: null },
                "ingest:3",
              ),
              // What the customer's tap on this very message ran.
              proactiveRecordMessage(
                1,
                "toque",
                { dispatchId: String(row.id), answerUntil: null, tap: true },
                "ingest:4",
              ),
            ],
          },
          THREAD_STATE_NODE,
        );
      }
      const before = (await history()).length;
      await report(
        { messageId: row.chatwootMessageId as number, sendId: null },
        "failed",
        "131026: Undeliverable",
      );
      await work();
      const after = await history();
      expect(after).toHaveLength(where === "queued" ? 1 : before);
      if (where === "moved by a compaction")
        expect(after.slice(2).map((m) => m.content)).toEqual([
          "outro envio",
          "toque",
        ]);
      const [record] = after;
      expect(isProactiveRecord(record as BaseMessage)).toBe(true);
      expect(String(record?.content)).toContain("O cliente não a recebeu");
      expect(String(record?.content)).toContain("Lembrete de consulta");
      expect(after.map((m) => String(m.content)).join()).not.toContain(
        "Texto que o cliente recebeu",
      );
      // Nothing answers it, so the compaction need not keep it.
      expect(proactiveRecordOpen(record as BaseMessage, new Date())).toBe(
        false,
      );
      expect((await dispatchOf(id)).recordIngestedAt).not.toBeNull();
    },
  );

  test("a refusal and the record that says so are written together or not at all", async () => {
    cw = fakeChatwoot();
    await fire(event("ev-ref-owed", { to: { phone: "+5521999990064" } }));
    const row = await dispatchOf("ev-ref-owed");
    const landed = {
      messageId: row.chatwootMessageId as number,
      sendId: row.sendId,
    };
    const jobs = async () =>
      (
        await suDb.schedulerJob.findMany({
          where: { tenantId, kind: "INGEST_MESSAGE" },
        })
      )
        .map((j) => j.payload as Record<string, unknown>)
        .filter((p) => p.recordDispatchId === String(row.id))
        .map((p) => p.role);
    const bound = await suDb.inbox.findMany({
      where: { tenantId, agentId },
      select: { id: true },
    });
    // Queued, and then the transaction it was queued in is lost.
    await expect(
      report(landed, "failed", "131026: Undeliverable", async (a) => {
        await armIngest(a);
        throw new Error("connection lost");
      }),
    ).rejects.toThrow("connection lost");
    expect((await dispatchOf("ev-ref-owed")).status).toBe("sent");
    expect(await jobs()).toEqual(["proactive_record"]);
    // The definition's own agent answers for the record, whatever the inbox is bound to by now.
    await suDb.inbox.updateMany({
      where: { tenantId, agentId },
      data: { agentId: null },
    });
    try {
      await report(landed, "failed", "131026: Undeliverable");
    } finally {
      await suDb.inbox.updateMany({
        where: { id: { in: bound.map((i) => i.id) } },
        data: { agentId },
      });
    }
    expect((await dispatchOf("ev-ref-owed")).status).toBe("failed");
    expect(await jobs()).toEqual(["proactive_refused_record"]);
    // Another report of the same refusal queues nothing more.
    const { armed, arm } = armedLog();
    await report(landed, "failed", "131026: Undeliverable", arm);
    expect(armed).toEqual([]);
  });

  test("a send refused while its record is being queued is recorded as refused", async () => {
    cw = fakeChatwoot();
    const texts: string[] = [];
    const record = async (a: { text: string }) => {
      texts.push(a.text);
    };
    let refusal: Promise<unknown> | undefined;
    await fire(event("ev-ref-arming", { to: { phone: "+5521999990057" } }), {
      arm: async (a) => {
        const row = await dispatchOf("ev-ref-arming");
        refusal = report(
          { messageId: row.chatwootMessageId as number, sendId: null },
          "failed",
          "131026: Undeliverable",
          record,
        );
        await until("the refusal to wait for the row", async () => {
          const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query ILIKE '%proactive_dispatches%'`;
          return (w?.n ?? 0n) > 0n;
        });
        await record(a);
      },
    });
    await refusal;
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("O cliente não a recebeu");
    expect((await dispatchOf("ev-ref-arming")).status).toBe("failed");
  });

  test("a refusal corrects the history of a send whose definition was deleted, and one a summary took is left alone", async () => {
    cw = fakeChatwoot();
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "apagada", name: "Apagada" }),
      serviceDeps(),
    );
    await fire(
      event("ev-ref-deleted", {
        message: "apagada",
        to: { phone: "+5521999990058" },
      }),
      armedLog(),
    );
    const row = await dispatchOf("ev-ref-deleted");
    await deleteProactiveDefinition(ctx(), BigInt(def.id), appDb);
    const { armed, arm } = armedLog();
    await report(
      { messageId: row.chatwootMessageId as number, sendId: null },
      "failed",
      "131026: Undeliverable",
      arm as never,
    );
    expect(armed).toHaveLength(1);
    expect(armed[0]).toMatchObject({
      agentId,
      messageId: row.chatwootMessageId,
      record: { dispatchId: String(row.id), refused: true },
    });
    expect(String(armed[0]?.text)).toContain("apagada");

    // Folded in and no longer in the thread: nothing is written back.
    const saver = new MemorySaver();
    const contactInboxId = cw.state.pairings.values().next().value as number;
    const key = {
      tenantId,
      chatwootInstanceId: instanceId,
      contactInboxId,
    };
    await suDb.agentThread.upsert({
      where: { tenantId_chatwootInstanceId_contactInboxId: key },
      create: {
        ...key,
        threadId: contactInboxThreadId(tenantId, instanceId, contactInboxId),
        recentAgentMessageIds: [row.chatwootMessageId as number],
      },
      update: { recentAgentMessageIds: [row.chatwootMessageId as number] },
    });
    const correct = () =>
      ingestMessageIntoThread({
        ...(armed[0] as unknown as Parameters<
          typeof ingestMessageIntoThread
        >[0]),
        base: appDb,
        checkpointer: saver,
      });
    await correct();
    // Out of the thread's window of ids by now, which says nothing was lost.
    await suDb.agentThread.update({
      where: { tenantId_chatwootInstanceId_contactInboxId: key },
      data: {
        recentAgentMessageIds: Array.from(
          { length: INGEST_ID_WINDOW },
          (_, i) => (row.chatwootMessageId as number) + 1 + i,
        ),
      },
    });
    await correct();
    expect(
      await flowLogRows(suDb, {
        where: { conversationId: row.conversationId, stage: "memory" },
        orderBy: { id: "asc" },
      }),
    ).toEqual([]);
    const left = (
      await buildThreadStateGraph(saver).getState({
        configurable: {
          thread_id: contactInboxThreadId(tenantId, instanceId, contactInboxId),
        },
      })
    ).values as { messages?: BaseMessage[] };
    expect(left.messages ?? []).toEqual([]);
  });

  test("two edits of a definition at once: the later write is refused rather than putting back the other's field", async () => {
    cw = fakeChatwoot();
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({ key: "concorrente", answerWindowHours: 24 }),
      serviceDeps(),
    );
    cw.state.onTemplates = async () => {
      cw.state.onTemplates = null;
      await updateProactiveDefinition(
        ctx(),
        BigInt(def.id),
        { description: "editada pela outra aba" },
        serviceDeps(),
      );
    };
    await expect(
      updateProactiveDefinition(
        ctx(),
        BigInt(def.id),
        { answerWindowHours: 48 },
        serviceDeps(),
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      translationKey: "errors.proactiveDefinitionChanged",
    });
    expect(
      await suDb.proactiveMessageDefinition.findUniqueOrThrow({
        where: { id: BigInt(def.id) },
        select: { description: true, answerWindowHours: true },
      }),
    ).toEqual({ description: "editada pela outra aba", answerWindowHours: 24 });
  });

  test("an ordinary event whose id reads like a proactive key does not take the proactive message's place", async () => {
    cw = fakeChatwoot();
    const minted = await ensureConversationRef({
      tenantId,
      integrationInstanceId: genericId,
      threadId: contactInboxThreadId(tenantId, instanceId, 9900),
      base: appDb,
    });
    if (!minted.ok) throw new Error("the conversation ref was not minted");
    const ordinary = await post({
      event_id: "proactive:ev-namespace",
      conversation_ref: minted.ref,
      text: "evento comum",
    });
    expect(ordinary.outcome).toBe("queued");
    await fire(event("ev-namespace", { to: { phone: "+5521999990037" } }));
    expect(await dispatchOf("ev-namespace")).toMatchObject({ status: "sent" });
    expect(cw.state.sent).toHaveLength(1);
  });

  test.each([
    ["another event's row", {}, true],
    [
      "another event's row, its content cleared since",
      { payload: {}, contentClearedAt: new Date() },
      true,
    ],
    ["a row that is gone", null, true],
    ["its own row", "own", false],
    ["its own row, its content cleared since", "own cleared", false],
  ] as const)(
    "a replay of a queued event whose dispatch names %s",
    async (what, link, sends) => {
      cw = fakeChatwoot();
      const id = `ev-link-${what.replace(/\W+/g, "-")}`;
      const phone = "+5521999990041";
      const body = event(id, { to: { phone } });
      const first = await post(body);
      const own = first.deliveryId as bigint;
      if (link === "own cleared")
        await suDb.inboundDelivery.update({
          where: { id: own },
          data: { payload: {}, contentClearedAt: new Date() },
        });
      else if (link !== "own") {
        // What an earlier release left: an ordinary event held the key, and the dispatch was tied to it.
        await suDb.inboundDelivery.update({
          where: { id: own },
          data: {
            payload: { text: "evento comum" },
            receivedAt: new Date(Date.now() - 3_600_000),
            status: "PROCESSED",
            ...(link ?? {}),
          },
        });
        if (link === null)
          await suDb.inboundDelivery.delete({ where: { id: own } });
      }
      // Tied at the reception already: a stop before the send must not leave the old link.
      const received = await post(body);
      expect((await dispatchOf(id)).inboundDeliveryId).toBe(
        received.deliveryId as bigint,
      );
      const replay = await fire(body);
      expect(replay.outcome).toBe("duplicate");
      const row = await dispatchOf(id);
      if (sends) {
        expect(row.status).toBe("sent");
        expect(cw.state.sent).toHaveLength(1);
        expect(row.inboundDeliveryId).not.toBe(own);
        await fire(body);
        expect(cw.state.sent).toHaveLength(1);
      } else expect(row.inboundDeliveryId).toBe(own);
    },
  );

  test("a channel exception's sentence stays on the dispatch, and the subscriber reads only a code", async () => {
    cw = fakeChatwoot();
    cw.state.sendFails = Object.assign(new ChatwootApiError(422, "/messages"), {
      message: "(#131026) undeliverable to +5521999990038",
    });
    await fire(event("ev-pii", { to: { phone: "+5521999990038" } }));
    expect((await dispatchOf("ev-pii")).reason).toContain("+5521999990038");
    // Nobody can answer it, so no window holds its data back from the content retention.
    expect((await dispatchOf("ev-pii")).answerUntil).toBeNull();
    const data = (await eventIdsOf("ev-pii")).map(
      (e) => (e.payload as { data: Record<string, unknown> }).data,
    );
    expect(data).toEqual([
      expect.objectContaining({ reason: "channel_error:131026" }),
    ]);
    expect(JSON.stringify(data)).not.toContain("99990038");
  });

  test("a record ingestion a worker of an earlier release dropped is queued again, and the dispatch owes it until it is written", async () => {
    cw = fakeChatwoot();
    const phone = "+5521999990039";
    const data = { patient: "Ana", time: "14:30" };
    await fire(event("ev-old-worker", { to: { phone }, data }));
    const row = await dispatchOf("ev-old-worker");
    const ofThis = (j: { kind: string; payload: Record<string, unknown> }) =>
      j.kind === "INGEST_MESSAGE" &&
      j.payload.recordDispatchId === String(row.id);
    // The earlier release's worker reads no `proactive_record`, answers done, and the job is deleted.
    const dropped = (
      await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
    ).filter(ofThis);
    expect(dropped).toHaveLength(1);
    await suDb.schedulerJob.deleteMany({
      where: { id: { in: dropped.map((j) => j.id) } },
    });
    expect((await dispatchOf("ev-old-worker")).recordSecret).not.toBeNull();
    await suDb.proactiveDispatch.update({
      where: { id: row.id },
      data: { recordArmedAt: new Date(Date.now() - 11 * 60_000) },
    });
    await runProactiveDispatch({
      tenantId,
      dispatchId: row.id,
      deliveryId: 1n,
      phone,
      data,
      base: appDb,
      deps: dispatchDeps(),
    });
    const [again] = (
      await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
    ).filter(ofThis);
    expect(again).toBeDefined();
    expect(
      (await ingestHandler(again as never, appDb, new MemorySaver())).outcome,
    ).toBe("done");
    const after = await dispatchOf("ev-old-worker");
    expect(after.recordIngestedAt).not.toBeNull();
    expect(after.recordSecret).toBeNull();
  });

  test("a test reception never fires a proactive message, dry run or not", async () => {
    cw = fakeChatwoot();
    const body = JSON.stringify(
      event("ev-probe", { to: { phone: "+5521999990019" } }),
    );
    const r = await testReception(
      ctx(),
      genericId,
      {
        body,
        headers: { [DEFAULT_SIGNATURE_HEADER]: sign(body) },
        dryRun: false,
      },
      appDb,
      { process: { proactive: dispatchDeps() } },
    );
    expect(r.outcome).toBe("ignored");
    expect(cw.state.sent).toEqual([]);
    expect(
      await suDb.proactiveDispatch.count({
        where: { tenantId, eventId: "ev-probe" },
      }),
    ).toBe(0);
  });

  test("delivered and read reported at once end read", async () => {
    for (let i = 0; i < 5; i++) {
      const messageId = 80_000 + i;
      await suDb.proactiveDispatch.create({
        data: {
          tenantId,
          integrationInstanceId: genericId,
          definitionId,
          definitionKey: "lembrete",
          eventId: `ev-race-status-${i}`,
          status: "sent",
          chatwootInstanceId: instanceId,
          chatwootMessageId: messageId,
        },
      });
      const at = (status: string) =>
        observeProactiveDelivery({
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootMessageId: messageId,
          status,
          externalError: null,
          base: appDb,
        });
      await Promise.all([at("delivered"), at("read")]);
      expect((await dispatchOf(`ev-race-status-${i}`)).status).toBe("read");
    }
  });
  test("options saved unchecked while the templates could not be read are checked again before a send, and a swapped pair is not sent", async () => {
    cw = fakeChatwoot();
    const unreadable = {
      ...serviceDeps(),
      channel: (a: bigint) => ({
        ...channelFor({ tenantId, agentId: a }),
        templates: async () => {
          throw new Error("down");
        },
      }),
    };
    const def = await createProactiveDefinition(
      ctx(),
      agentId,
      definitionInput({
        key: "trocado-sem-checagem",
        options: [
          { index: 0, text: "Remarcar", behavior: { type: "agent" } },
          { index: 1, text: "Confirmar", behavior: { type: "agent" } },
        ],
      }),
      unreadable,
    );
    const before = cw.state.sent.length;
    await fire(event("ev-trocado", { message: "trocado-sem-checagem" }));
    const row = await dispatchOf("ev-trocado");
    expect(row.status).toBe("failed");
    expect(row.reason ?? "").toContain("template_unusable");
    expect(cw.state.sent.length).toBe(before);
    await deleteProactiveDefinition(ctx(), BigInt(def.id), appDb);
  });

  // ── a text, on an inbox that needs no approved template ──

  describe("a text", () => {
    const TEXT = "Oi {{data.patient}}, seu pedido sai às {{data.time}}.";
    const FILLED = "Oi Ana, seu pedido sai às 14:30.";
    let nextInbox = 200;
    // An inbox of the agent on a channel, with a text definition on it keyed as asked.
    const textOn = async (
      key: string,
      channelType: string,
      provider: string | null = null,
      text = TEXT,
    ) => {
      cw = fakeChatwoot();
      const chatwootInboxId = nextInbox++;
      const inbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId,
          name: key,
          channelType,
          provider,
          agentId,
        },
      });
      const def = await createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({
          key,
          inboxId: String(inbox.id),
          template: undefined,
          text,
          options: [],
        }),
        serviceDeps(),
      );
      return { chatwootInboxId, inboxId: inbox.id, def };
    };
    const known = (
      phone: string,
      inboxId: number,
      over: Partial<FakeConversation> = {},
    ) => {
      const contactId = cw.state.nextId++;
      cw.state.contacts.set(phone, contactId);
      const c: FakeConversation = {
        id: cw.state.nextId++,
        inboxId,
        contactId,
        status: "open",
        assigneeId: null,
        ...over,
      };
      cw.state.conversations.push(c);
      return c;
    };

    test("on an API inbox a phone with no contact gets a conversation, the filled text once, and the agent's history the record", async () => {
      const { def } = await textOn("t-api", "Channel::Api");
      expect(def).toMatchObject({
        text: TEXT,
        template: null,
        inboxContent: "text",
        inboxSupportsTemplates: false,
        canSend: true,
      });
      const body = event("ev-t-api", {
        message: "t-api",
        to: { phone: "+5521999991001" },
      });
      expect((await fire(body)).outcome).toBe("queued");
      expect((await fire(body)).outcome).toBe("duplicate");
      expect(cw.state.sent).toHaveLength(1);
      const sent = cw.state.sent[0];
      expect(sent?.payload.content).toBe(FILLED);
      expect(String(sent?.payload.sendId)).toStartWith("proactive:");
      const row = await dispatchOf("ev-t-api");
      expect(row).toMatchObject({
        status: "sent",
        chatwootMessageId: sent?.messageId,
      });
      const records = (
        await claimDueTrafficJobs(50, appDb, new Date(), tenantId)
      )
        .filter((j) => j.kind === "INGEST_MESSAGE")
        .map((j) => decryptJson<string>(j.payloadSecret as string));
      expect(records.some((r) => r.includes(FILLED))).toBe(true);
    });

    test("a new conversation of an API inbox contact stays under the pairing the contact had", async () => {
      const { chatwootInboxId } = await textOn("t-pair", "Channel::Api");
      known("+5521999991002", chatwootInboxId, {
        status: "resolved",
        // A random id that reads like a phone is not one here.
        sourceId: "5511888887777",
      });
      await fire(
        event("ev-t-pair", {
          message: "t-pair",
          to: { phone: "+5521999991002" },
        }),
      );
      expect((await dispatchOf("ev-t-pair")).status).toBe("sent");
      expect(cw.state.conversations.at(-1)?.sourceId).toBe("5511888887777");
    });

    test("on a session WhatsApp the contact saved without the 9 is the one written to", async () => {
      const { chatwootInboxId } = await textOn(
        "t-baileys",
        "Channel::Whatsapp",
        "baileys",
      );
      const c = known("+552199999999", chatwootInboxId, {
        sourceId: "552199999999",
      });
      await fire(
        event("ev-t-baileys", {
          message: "t-baileys",
          to: { phone: "+5521999999999" },
        }),
      );
      expect(cw.state.sent.map((s) => s.conversationId)).toEqual([c.id]);
      expect(cw.state.contacts.size).toBe(1);
    });

    test("on a session WhatsApp a pairing keyed by LID is the customer's, open or resolved", async () => {
      const lid = "123456789012345";
      const { chatwootInboxId } = await textOn(
        "t-lid",
        "Channel::Whatsapp",
        "baileys",
      );
      const c = known("+5521999999999", chatwootInboxId, { sourceId: lid });
      const go = async (id: string) => {
        await fire(
          event(id, { message: "t-lid", to: { phone: "+5521999999999" } }),
        );
        return (await dispatchOf(id)).status;
      };
      expect(await go("ev-t-lid-1")).toBe("sent");
      expect(cw.state.sent.map((s) => s.conversationId)).toEqual([c.id]);
      c.status = "resolved";
      expect(await go("ev-t-lid-2")).toBe("sent");
      expect(cw.state.conversations).toHaveLength(2);
      expect(cw.state.conversations.at(-1)?.sourceId).toBe(lid);
    });

    test("a person saved as two contacts, one per spelling, is written to where they already talk", async () => {
      for (const [key, channelType, provider, inbox] of [
        ["t-two-session", "Channel::Whatsapp", "baileys", {}],
        ["t-two-api", "Channel::Api", null, {}],
        [
          "t-two-window",
          "Channel::Api",
          null,
          { additional_attributes: { agent_reply_time_window: "24" } },
        ],
        ["t-two-twilio", "Channel::TwilioSms", null, { medium: "whatsapp" }],
      ] as const) {
        const { chatwootInboxId } = await textOn(key, channelType, provider);
        cw.state.inbox = inbox;
        cw.state.contacts.set("+5521999999999", cw.state.nextId++);
        const c = known("+552199999999", chatwootInboxId, { canReply: true });
        await fire(
          event(`ev-${key}`, {
            message: key,
            to: { phone: "+5521999999999" },
          }),
        );
        expect((await dispatchOf(`ev-${key}`)).status).toBe("sent");
        expect(cw.state.sent.map((s) => s.conversationId)).toEqual([c.id]);
        expect(cw.state.conversations).toHaveLength(1);
      }
    });

    test("a new conversation of a person saved as two contacts goes to the contact of their newest one", async () => {
      for (const [key, channelType, provider] of [
        ["t-newest-session", "Channel::Whatsapp", "baileys"],
        ["t-newest-api", "Channel::Api", null],
      ] as const) {
        const { chatwootInboxId } = await textOn(key, channelType, provider);
        known("+5521999999999", chatwootInboxId, {
          status: "resolved",
          sourceId: "5521999999999",
        });
        const last = known("+552199999999", chatwootInboxId, {
          status: "resolved",
          sourceId: "123456789012345",
        });
        await fire(
          event(`ev-${key}`, {
            message: key,
            to: { phone: "+5521999999999" },
          }),
        );
        expect((await dispatchOf(`ev-${key}`)).status).toBe("sent");
        expect(cw.state.conversations).toHaveLength(3);
        expect(cw.state.conversations.at(-1)).toMatchObject({
          contactId: last.contactId,
          sourceId: "123456789012345",
        });
      }
    });

    test("two dispatches at once in the two spellings of a new number open one conversation", async () => {
      await textOn("t-spell", "Channel::Api");
      cw.state.beforeCreate = besides();
      const channel = channelOfProcess();
      await Promise.all(
        ["+5521999999999", "+552199999999"].map((phone, i) =>
          fire(
            event(`ev-t-spell-${i}`, { message: "t-spell", to: { phone } }),
            {
              channel,
              turnDeadline: () => Date.now() + 10_000,
            },
          ),
        ),
      );
      expect(cw.state.sent).toHaveLength(2);
      expect(cw.state.contacts.size).toBe(1);
      expect(cw.state.conversations).toHaveLength(1);
    });

    test("a test agent reaches a resolved conversation under test where nothing can be opened", async () => {
      const { chatwootInboxId, inboxId } = await textOn(
        "t-test-resolved",
        "Channel::Instagram",
      );
      const c = known("+5521999999999", chatwootInboxId, {
        status: "resolved",
        canReply: true,
      });
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: c.id,
          inboxId,
          status: "resolved",
          threadId: `${tenantId}:${instanceId}:${c.id}`,
          testActivatedAt: new Date(),
        },
      });
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "test" },
      });
      try {
        await fire(
          event("ev-t-test-resolved", {
            message: "t-test-resolved",
            to: { phone: "+5521999999999" },
          }),
        );
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { mode: "production" },
        });
      }
      expect((await dispatchOf("ev-t-test-resolved")).status).toBe("sent");
    });

    test("a value of the data with Liquid in it reaches the customer as written", async () => {
      await textOn("t-liquid", "Channel::Api");
      await fire(
        event("ev-t-liquid", {
          message: "t-liquid",
          to: { phone: "+5521999991004" },
          data: { patient: "{{contact.name}}", time: "14:30" },
        }),
      );
      const raw = String(cw.state.sent[0]?.payload.content);
      expect(raw).not.toBe("Oi {{contact.name}}, seu pedido sai às 14:30.");
      expect(raw).toContain("contact.name");
    });

    test("where the channel only answers, nothing is opened, and a text goes out only inside the window", async () => {
      const cases = [
        ["t-insta", "Channel::Instagram", {}],
        [
          "t-api-window",
          "Channel::Api",
          { additional_attributes: { agent_reply_time_window: "24" } },
        ],
        ["t-twilio-wa", "Channel::TwilioSms", { medium: "whatsapp" }],
      ] as const;
      for (const [key, channelType, inbox] of cases) {
        const { chatwootInboxId } = await textOn(key, channelType);
        cw.state.inbox = inbox;
        const go = async (n: number) => {
          await fire(
            event(`ev-${key}-${n}`, {
              message: key,
              to: { phone: "+5521999991005" },
            }),
          );
          return dispatchOf(`ev-${key}-${n}`);
        };
        expect(await go(1)).toMatchObject({
          status: "not_sent",
          reason: "no_conversation",
        });
        expect(cw.state.contacts.size).toBe(0);
        // Resolved is no reason to miss the customer where another cannot be opened.
        const c = known("+5521999991005", chatwootInboxId, {
          canReply: false,
          status: "resolved",
        });
        expect(await go(2)).toMatchObject({
          status: "not_sent",
          reason: "reply_window_closed",
        });
        expect(cw.state.sent).toEqual([]);
        c.canReply = true;
        expect((await go(3)).status).toBe("sent");
        expect(cw.state.sent.map((s) => s.conversationId)).toEqual([c.id]);
        expect(cw.state.conversations).toHaveLength(1);
      }
    });

    test("where nothing can be opened, a conversation inside the window is used over one outside it", async () => {
      const phone = "+5521999999999";
      const other = "+552199999999";
      const go = async (key: string, n: number) => {
        await fire(event(`ev-${key}-${n}`, { message: key, to: { phone } }));
        return dispatchOf(`ev-${key}-${n}`);
      };
      for (const [key, channelType, inbox, spelling] of [
        ["t-hidden-same", "Channel::Instagram", {}, phone],
        [
          "t-hidden-api",
          "Channel::Api",
          { additional_attributes: { agent_reply_time_window: "24" } },
          other,
        ],
        [
          "t-hidden-twilio",
          "Channel::TwilioSms",
          { medium: "whatsapp" },
          other,
        ],
      ] as const) {
        const { chatwootInboxId } = await textOn(key, channelType);
        cw.state.inbox = inbox;
        const stale = known(phone, chatwootInboxId, { canReply: false });
        const live = known(spelling, chatwootInboxId, {
          canReply: true,
          status: "resolved",
          ...(spelling === phone ? { contactId: stale.contactId } : {}),
        });
        cw.state.contacts.set(phone, stale.contactId);
        expect((await go(key, 1)).status).toBe("sent");
        // Inside the window too, the open one is the one the customer is talking in.
        stale.canReply = true;
        expect((await go(key, 2)).status).toBe("sent");
        expect(cw.state.sent.map((s) => s.conversationId)).toEqual([
          live.id,
          stale.id,
        ]);
        stale.canReply = false;
        live.canReply = false;
        expect(await go(key, 3)).toMatchObject({
          status: "not_sent",
          reason: "reply_window_closed",
        });
        expect(cw.state.conversations).toHaveLength(2);
      }
    });

    test("a definition a rollback left with both contents sends the template, and its next save drops the text", async () => {
      const def = await createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({ key: "t-both" }),
        serviceDeps(),
      );
      const id = BigInt(def.id);
      await suDb.proactiveMessageDefinition.update({
        where: { id },
        data: { text: TEXT },
      });
      expect(await getProactiveDefinition(ctx(), id, appDb)).toMatchObject({
        text: null,
        canSend: true,
      });
      cw = fakeChatwoot();
      const fired = await fire(event("ev-t-both", { message: "t-both" }));
      expect(fired.outcome).toBe("queued");
      expect((await dispatchOf("ev-t-both")).status).toBe("sent");
      await updateProactiveDefinition(
        ctx(),
        id,
        { description: "Outra." },
        serviceDeps(),
      );
      const row = await suDb.proactiveMessageDefinition.findUniqueOrThrow({
        where: { id },
      });
      expect(row.text).toBeNull();
      expect(row.template).not.toBeNull();
      // One whose template this version cannot read sends nothing, not the older text.
      await suDb.proactiveMessageDefinition.update({
        where: { id },
        data: { text: TEXT, template: { unread: true } },
      });
      expect(
        (await fire(event("ev-t-both-2", { message: "t-both" }))).outcome,
      ).toBe("refused");
    });

    test("on every kind of inbox a conversation held by a person gets the text as it gets a template, and stays theirs", async () => {
      for (const [key, channelType, provider, inbox] of [
        ["t-held-api", "Channel::Api", null, {}],
        [
          "t-held-window",
          "Channel::Api",
          null,
          { additional_attributes: { agent_reply_time_window: "24" } },
        ],
        ["t-held-session", "Channel::Whatsapp", "baileys", {}],
        ["t-held-sms", "Channel::Sms", null, {}],
        ["t-held-insta", "Channel::Instagram", null, {}],
      ] as const) {
        const { chatwootInboxId } = await textOn(key, channelType, provider);
        cw.state.inbox = inbox;
        const c = known("+5521999999999", chatwootInboxId, {
          status: "open",
          assigneeId: 3,
          canReply: true,
        });
        await fire(
          event(`ev-${key}`, {
            message: key,
            to: { phone: "+5521999999999" },
          }),
        );
        expect((await dispatchOf(`ev-${key}`)).status).toBe("sent");
        expect(cw.state.sent.map((s) => s.conversationId)).toEqual([c.id]);
        expect(cw.state.conversations).toHaveLength(1);
        expect(c).toMatchObject({ status: "open", assigneeId: 3 });
      }
    });

    test("a window that closes while the dispatch waits for its turn stops the text", async () => {
      const { chatwootInboxId } = await textOn("t-late", "Channel::Instagram");
      const c = known("+5521999991006", chatwootInboxId, { canReply: true });
      cw.state.onCanReply = () => {
        c.canReply = false;
      };
      await fire(
        event("ev-t-late", {
          message: "t-late",
          to: { phone: "+5521999991006" },
        }),
      );
      expect(await dispatchOf("ev-t-late")).toMatchObject({
        status: "not_sent",
        reason: "reply_window_closed",
      });
      expect(cw.state.sent).toEqual([]);
    });

    test("an API inbox without a window and a Twilio one on SMS open the conversation", async () => {
      for (const [key, channelType, inbox] of [
        ["t-api-none", "Channel::Api", { additional_attributes: {} }],
        ["t-twilio-sms", "Channel::TwilioSms", { medium: "sms" }],
        ["t-sms", "Channel::Sms", {}],
      ] as const) {
        await textOn(key, channelType);
        cw.state.inbox = inbox;
        await fire(
          event(`ev-${key}`, {
            message: key,
            to: { phone: "+5521999991007" },
          }),
        );
        expect((await dispatchOf(`ev-${key}`)).status).toBe("sent");
        expect(cw.state.conversations).toHaveLength(1);
      }
    });

    test("the test gate, the limit and a missing field hold a text as they hold a template", async () => {
      await textOn("t-gates", "Channel::Api");
      const go = async (id: string, extra: Record<string, unknown> = {}) => {
        await fire(
          event(id, {
            message: "t-gates",
            to: { phone: "+5521999991008" },
            ...extra,
          }),
        );
        return dispatchOf(id);
      };
      expect(
        await go("ev-t-field", { data: { patient: "Ana" } }),
      ).toMatchObject({ status: "refused", reason: "missing_field: time" });
      const set = (data: { mode?: "test" | "production"; settings?: object }) =>
        suDb.agent.update({ where: { id: agentId }, data });
      try {
        await set({ mode: "test" });
        expect(await go("ev-t-test")).toMatchObject({
          status: "not_sent",
          reason: "test_mode",
        });
        expect(cw.state.contacts.size).toBe(0);
        await set({
          mode: "production",
          settings: { limits: { maxProactivePerDay: 1 } },
        });
        expect((await go("ev-t-limit-1")).status).toBe("sent");
        expect(await go("ev-t-limit-2")).toMatchObject({
          status: "not_sent",
          reason: "proactive_limit",
        });
      } finally {
        await set({ mode: "production", settings: {} });
      }
      expect(cw.state.sent).toHaveLength(1);
    });

    test("a text whose answer is lost is read back by its send id and ends sent, once", async () => {
      await textOn("t-lost", "Channel::Api");
      cw.state.sendLandsThenThrows = "socket hang up";
      await fire(
        event("ev-t-lost", {
          message: "t-lost",
          to: { phone: "+5521999991009" },
        }),
      );
      expect(cw.state.sent).toHaveLength(1);
      expect(await dispatchOf("ev-t-lost")).toMatchObject({
        status: "sent",
        chatwootMessageId: cw.state.sent[0]?.messageId,
      });
    });

    test("the save refuses a text where a template is needed, both contents or none, options and a placeholder that is no field", async () => {
      const { inboxId } = await textOn("t-save", "Channel::Api");
      const save = (over: Partial<ProactiveDefinitionWrite>) =>
        createProactiveDefinition(
          ctx(),
          agentId,
          definitionInput({
            key: "t-refused",
            inboxId: String(inboxId),
            template: undefined,
            options: [],
            ...over,
          }),
          serviceDeps(),
        );
      const refused = (translationKey: string, field: string) => ({
        statusCode: 400,
        translationKey: `errors.${translationKey}`,
        field,
      });
      await expect(
        save({ text: "Oi", inboxId: String(inboxDbId) }),
      ).rejects.toMatchObject(refused("proactiveTextNeedsTemplate", "text"));
      await expect(save({})).rejects.toMatchObject(
        refused("proactiveContentOne", "template"),
      );
      await expect(
        save({ text: "Oi", template: definitionInput().template }),
      ).rejects.toMatchObject(refused("proactiveContentOne", "text"));
      await expect(
        save({ text: "Oi", options: definitionInput().options }),
      ).rejects.toMatchObject(refused("proactiveTextOptions", "options"));
      await expect(save({ text: "Oi {{nome}}" })).rejects.toMatchObject(
        refused("proactiveTextPlaceholder", "text"),
      );
    });

    test("a patch that sends one content clears the other, and one that sends neither keeps what is stored", async () => {
      const { inboxId } = await textOn("t-patch", "Channel::Api");
      const def = await createProactiveDefinition(
        ctx(),
        agentId,
        definitionInput({ key: "t-patched", inboxId: String(inboxId) }),
        serviceDeps(),
      );
      const id = BigInt(def.id);
      expect(def.canSend).toBe(false);
      const patch = (p: Record<string, unknown>) =>
        updateProactiveDefinition(ctx(), id, p, serviceDeps());
      expect(await patch({ text: "Oi {{data.patient}}" })).toMatchObject({
        text: "Oi {{data.patient}}",
        template: null,
        options: [],
        canSend: true,
      });
      expect(await patch({ name: "Outro nome" })).toMatchObject({
        text: "Oi {{data.patient}}",
        template: null,
      });
      expect(
        await patch({
          template: definitionInput().template,
          inboxId: String(inboxDbId),
        }),
      ).toMatchObject({ text: null, canSend: true });
      expect(
        (
          await suDb.proactiveMessageDefinition.findUniqueOrThrow({
            where: { id },
          })
        ).text,
      ).toBeNull();
    });

    test("MCP creates and changes a text", async () => {
      const { inboxId } = await textOn("t-mcp-inbox", "Channel::Api");
      const mcpDeps = { base: appDb, makeClient: async () => cw.client };
      const made = await proactiveMessageCreate(
        principal(),
        {
          agent_id: String(agentId),
          key: "t-mcp",
          name: "Pelo MCP",
          inbox_id: String(inboxId),
          text: "Oi {{data.patient}}",
          dry_run: false,
        },
        mcpDeps,
      );
      expect(made).toMatchObject({ ok: true });
      const row = await suDb.proactiveMessageDefinition.findFirstOrThrow({
        where: { tenantId, key: "t-mcp" },
      });
      expect(row).toMatchObject({
        text: "Oi {{data.patient}}",
        template: null,
      });
      const changed = await proactiveMessageUpdate(
        principal(),
        {
          proactive_message_id: String(row.id),
          text: "Olá {{data.patient}}",
          dry_run: false,
        },
        mcpDeps,
      );
      expect(changed).toMatchObject({ ok: true });
      expect(
        (
          await suDb.proactiveMessageDefinition.findUniqueOrThrow({
            where: { id: row.id },
          })
        ).text,
      ).toBe("Olá {{data.patient}}");
    });
  });
});
