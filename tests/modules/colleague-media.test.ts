import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import {
  chatwootThreadId,
  contactInboxThreadId,
  getCheckpointer,
} from "@/graph/checkpointer";
import { isHumanAgentTurn } from "@/graph/markers";
import {
  clearMediaAnnotations,
  overlayMediaAnnotations,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { transcriptFromRows } from "@/modules/chatwoot/transcript";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { recordWatcherMediaRefusal } from "@/modules/contact-auth/media-refusal";
import { observeDedupeKey } from "@/modules/observe/job";
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { runClaimed } from "@/modules/scheduler/worker";
import { staffEndUserId } from "@/modules/vision/end-user";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";

// A COLLEAGUE'S VOICE NOTE, PHOTO OR PDF IS READ BEFORE IT ENTERS THE AGENT'S MEMORY. An attendant
// who states a price in a voice note, or sends the quote as a PDF, has to reach the agent that takes
// the conversation back with what was said, not as "the attendant sent a file". The media pass runs
// on a person's reply on the route that remembers or observes it, with that agent's switches. Driven
// through the real receiver, with the provider fetches counted and the ingestion job drained, so the
// assertion is what the thread holds.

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

const CW_BASE = "https://203.0.113.49:9";
// One inbox per agent, so a conversation's route names the agent whose switches are under test.
const INBOX_HEARS = 1491;
const INBOX_DEAF = 1492;
const INBOX_WATCHES = 1493;
// A responder whose gate's conditions refuse an individual conversation, and one asking only an endpoint.
const INBOX_RULE_REFUSES = 1494;
const INBOX_ENDPOINT_GATE = 1495;
// An inbox no responder of ours answers, observed by the observer agent (which also observes HEARS).
const INBOX_OBSERVED = 1496;
// The endpoint gate with both switches off: nothing to read, so nothing to ask.
const INBOX_ENDPOINT_DEAF = 1497;
// A test responder whose conditions refuse, watched by the observer; and a watcher asking an endpoint.
const INBOX_TEST_REFUSES = 1498;
const INBOX_WATCH_ENDPOINT = 1499;
// Inboxes with no responder: one watched by an agent in production mode asking an endpoint, and one
// whose first watcher was attached after the message.
const INBOX_PROMOTED_WATCH = 1500;
const INBOX_LATE_WATCHER = 1501;
const PROMOTED_BOT = 70;
const SECOND_WATCHER_BOT = 71;
// An inbox bound to a monitoring agent asking an endpoint, bound after the messages these tests send,
// and watched by the observer too.
const INBOX_LATE_MONITOR = 1502;
const LATE_MONITOR_BOT = 72;
const BOT = {
  [INBOX_HEARS]: 61,
  [INBOX_DEAF]: 62,
  [INBOX_WATCHES]: 63,
  [INBOX_RULE_REFUSES]: 64,
  [INBOX_ENDPOINT_GATE]: 65,
  [INBOX_ENDPOINT_DEAF]: 67,
  [INBOX_TEST_REFUSES]: 68,
  [INBOX_WATCH_ENDPOINT]: 69,
};
const OBSERVER_BOT = 66;
const CONTACT_INBOX_BASE = 149_000;
const WORDS = "o valor fica em mil duzentos e cinquenta reais";
const DOCUMENT = "ORCAMENTO-1949 Total: 348 unidades";

let tenantId = 0n;
let instanceId = 0n;
let deliverySeq = 0;
let messageSeq = 149_000;
let gateAsked = 0;
let gateRefuses = false;
const gateBodies: string[] = [];
// A conversation the endpoint refuses by its id in the request, and how many asks to hold for.
let gateRefusesConversation: number | null = null;
let gateHoldFor = 0;
// Run while the endpoint is being asked, before it answers.
let duringGateAsk: (() => Promise<void>) | null = null;
const contactAuthFetch = (async (_url: unknown, init?: RequestInit) => {
  gateAsked += 1;
  const body = String(init?.body ?? "");
  gateBodies.push(body);
  if (duringGateAsk) await duringGateAsk();
  for (let i = 0; i < 50 && gateAsked < gateHoldFor; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const asked = JSON.parse(body) as { conversation?: { id?: number } };
  const refused =
    gateRefuses ||
    (gateRefusesConversation !== null &&
      asked.conversation?.id === gateRefusesConversation);
  return new Response(JSON.stringify({ authorized: !refused }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;
// What happened, in order: the takeover's toggle and the provider calls.
const order: string[] = [];

const calls = { stt: 0, vision: 0 };
let sttFails = false;
// Run while the voice note is being transcribed, before the provider answers.
let duringStt: (() => Promise<void>) | null = null;
const sttFetch = (async () => {
  calls.stt += 1;
  order.push("stt");
  if (duringStt) await duringStt();
  if (sttFails) return new Response("down", { status: 500 });
  return new Response(JSON.stringify({ text: WORDS }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;
const visionBodies: string[] = [];
const visionFetch = (async (_url: unknown, init?: RequestInit) => {
  calls.vision += 1;
  visionBodies.push(String(init?.body ?? ""));
  return new Response(
    JSON.stringify({ choices: [{ message: { content: DOCUMENT } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as unknown as typeof fetch;

const client = {
  downloadAttachment: async (url: string) => ({
    bytes: new ArrayBuffer(64),
    contentType: url.endsWith(".ogg")
      ? "audio/ogg"
      : url.endsWith(".pdf")
        ? "application/pdf"
        : "image/png",
  }),
  updateAttachmentMeta: async () => ({}),
  sendMessage: async () => ({}),
  sendPrivateNote: async () => ({}),
  toggleStatus: async () => {
    order.push("toggle");
    return {};
  },
  assignTeam: async () => ({}),
  toggleTyping: async () => ({}),
  getMessages: async () => ({ payload: [] }),
  // The takeover's read of a conversation the bot holds (only the bot-held case reaches it).
  getConversation: async (id: number) => ({
    id,
    status: "pending",
    meta: { assignee_type: "AgentBot", assignee: { id: 61, name: "bot" } },
    last_activity_at: Math.floor(Date.now() / 1000),
    updated_at: Date.now() / 1000,
  }),
} as unknown as ChatwootClient;

describe.skipIf(!dbUp)("a colleague's media reaches the memory read", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "COLMEDIA", slug: `colmedia-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 49,
      baseUrl: CW_BASE,
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const key = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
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
    const agents: Array<[number, string, Record<string, unknown>]> = [
      [INBOX_HEARS, "production", media],
      // Credentials configured, switches off: the switch is what keeps the file away from the provider.
      [
        INBOX_DEAF,
        "production",
        {
          stt: { ...media.stt, enabled: false },
          vision: { ...media.vision, enabled: false },
        },
      ],
      [INBOX_WATCHES, "monitoring", media],
      [
        INBOX_RULE_REFUSES,
        "production",
        {
          ...media,
          contactAuth: {
            enabled: true,
            rule: { kind: "conversation_type", type: "group" },
          },
        },
      ],
      [
        INBOX_ENDPOINT_GATE,
        "production",
        {
          ...media,
          contactAuth: {
            enabled: true,
            url: "https://203.0.113.49:9/auth",
            includeMessageText: true,
          },
        },
      ],
      [
        INBOX_TEST_REFUSES,
        "test",
        {
          ...media,
          contactAuth: {
            enabled: true,
            rule: { kind: "conversation_type", type: "group" },
          },
        },
      ],
      [
        INBOX_WATCH_ENDPOINT,
        "monitoring",
        {
          ...media,
          contactAuth: {
            enabled: true,
            url: "https://203.0.113.49:9/auth",
          },
        },
      ],
      [
        INBOX_ENDPOINT_DEAF,
        "production",
        {
          stt: { ...media.stt, enabled: false },
          vision: { ...media.vision, enabled: false },
          contactAuth: {
            enabled: true,
            url: "https://203.0.113.49:9/auth",
          },
        },
      ],
    ];
    for (const [inboxId, mode, settings] of agents) {
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: `colmedia-${inboxId}`,
          mode,
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          settings: { debounce: { enabled: false }, ...settings },
        },
        select: { id: true },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: BOT[inboxId as keyof typeof BOT],
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `colmedia-${process.pid}-${inboxId}`,
          name: "bot",
        },
      });
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: inboxId,
          name: `colmedia-${inboxId}`,
          agentId: agent.id,
        },
      });
    }
    // The observer: its own agent and bot, bound to an inbox beside a responder and to one alone.
    const observer = await suDb.agent.create({
      data: {
        tenantId,
        name: "colmedia-observer",
        mode: "monitoring",
        systemPrompt: "Você observa.",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${key.id}`,
        },
        settings: { debounce: { enabled: false }, ...media },
      },
      select: { id: true },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: observer.id,
        chatwootAgentBotId: OBSERVER_BOT,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `colmedia-${process.pid}-observer`,
        name: "observer",
      },
    });
    const observedOnly = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_OBSERVED,
        name: "colmedia-observed",
      },
      select: { id: true },
    });
    const shared = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_HEARS },
      select: { id: true },
    });
    const extraWatcher = async (
      name: string,
      mode: string,
      settings: Record<string, unknown>,
      bot: number,
    ) => {
      const a = await suDb.agent.create({
        data: {
          tenantId,
          name,
          mode,
          systemPrompt: "Você observa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          settings: { debounce: { enabled: false }, ...settings },
        },
        select: { id: true },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: a.id,
          chatwootAgentBotId: bot,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `colmedia-${process.pid}-${name}`,
          name,
        },
      });
      return a.id;
    };
    const unanswered = async (chatwootInboxId: number) =>
      suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId,
          name: `colmedia-${chatwootInboxId}`,
        },
        select: { id: true },
      });
    const promoted = await extraWatcher(
      "colmedia-promoted",
      "production",
      {
        ...media,
        contactAuth: { enabled: true, url: "https://203.0.113.49:9/auth" },
      },
      PROMOTED_BOT,
    );
    const second = await extraWatcher(
      "colmedia-second",
      "monitoring",
      media,
      SECOND_WATCHER_BOT,
    );
    const lateMonitor = await extraWatcher(
      "colmedia-late-monitor",
      "monitoring",
      {
        ...media,
        contactAuth: { enabled: true, url: "https://203.0.113.49:9/auth" },
      },
      LATE_MONITOR_BOT,
    );
    const lateMonitorInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_LATE_MONITOR,
        name: `colmedia-${INBOX_LATE_MONITOR}`,
        agentId: lateMonitor,
        responderBoundAt: new Date(Date.now() + 3_600_000),
      },
      select: { id: true },
    });
    const promotedInbox = await unanswered(INBOX_PROMOTED_WATCH);
    const lateInbox = await unanswered(INBOX_LATE_WATCHER);
    await suDb.inboxObserver.createMany({
      data: [
        { tenantId, inboxId: promotedInbox.id, agentId: promoted },
        { tenantId, inboxId: lateMonitorInbox.id, agentId: observer.id },
        // The first watcher by id, attached an hour after any message these tests send.
        {
          tenantId,
          inboxId: lateInbox.id,
          agentId: observer.id,
          attachedAt: new Date(Date.now() + 3_600_000),
        },
        { tenantId, inboxId: lateInbox.id, agentId: second },
      ],
    });
    const testRefuses = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_TEST_REFUSES },
      select: { id: true },
    });
    await suDb.inboxObserver.createMany({
      data: [
        { tenantId, inboxId: observedOnly.id, agentId: observer.id },
        { tenantId, inboxId: shared.id, agentId: observer.id },
        { tenantId, inboxId: testRefuses.id, agentId: observer.id },
      ],
    });
  });

  afterAll(async () => {
    clearMediaAnnotations();
    if (!dbUp) return;
    for (const table of [
      "execution_logs",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "agent_threads",
      "conversations",
      "contacts",
      "inbox_observers",
      "inboxes",
      "chatwoot_agent_bots",
      "agents",
      "vault_entries",
      "chatwoot_instances",
    ]) {
      await suDb
        .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tenantId}`)
        .catch(() => {});
    }
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  // A conversation a PERSON owns, so no turn runs and every message is the ingestion's.
  function conversation(convId: number, inboxId: number) {
    return {
      id: convId,
      inbox_id: inboxId,
      status: "open",
      contact_inbox: { id: CONTACT_INBOX_BASE + convId },
      meta: {
        assignee_type: "user",
        assignee: { id: 5, name: "Ana" },
        sender: { id: 77, name: "Cliente", identifier: "cliente-77" },
      },
      channel: "Channel::Api",
      last_activity_at: Math.floor(Date.now() / 1000),
    };
  }

  async function drainIngest(): Promise<void> {
    for (let pass = 0; pass < 10; pass++) {
      const claimed = await claimDueTrafficJobs(
        50,
        appDb,
        new Date(),
        tenantId,
      );
      if (claimed.length === 0) return;
      for (const job of claimed) await runClaimed(job, appDb);
    }
  }

  async function deliver(
    convId: number,
    inboxId: number,
    message: Record<string, unknown>,
    opts: {
      event?: string;
      id?: number;
      route?: number;
      botHolds?: boolean;
    } = {},
  ): Promise<{ id: number; status: string }> {
    deliverySeq += 1;
    const id = opts.id ?? ++messageSeq;
    const event = opts.event ?? "message_created";
    const conv = conversation(convId, inboxId);
    const n = normalizeChatwootEvent({
      event,
      id,
      private: false,
      ...message,
      conversation: opts.botHolds
        ? {
            ...conv,
            status: "pending",
            meta: {
              ...conv.meta,
              assignee_type: "AgentBot",
              assignee: {
                id: BOT[inboxId as keyof typeof BOT],
                name: "bot",
              },
            },
          }
        : conv,
    });
    if (!n) throw new Error("payload did not normalize");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `colmedia-${process.pid}-${deliverySeq}`,
        event,
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: opts.route ?? BOT[inboxId as keyof typeof BOT],
      normalized: n,
      base: appDb,
      deps: {
        makeClient: (async () => client) as never,
        makeModel: () => {
          throw new Error("no turn runs on a conversation a person owns");
        },
        persistUsage: async () => {},
        sttFetch,
        visionFetch,
        contactAuthFetch,
      },
    });
    await drainIngest();
    const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
      where: { id: delivery.id },
      select: { status: true },
    });
    return { id, status: row.status };
  }

  const fromColleague = (
    content: string,
    attachments: Array<{ file_type: string; name: string }>,
  ) => ({
    content,
    message_type: "outgoing",
    created_at: Math.floor(Date.now() / 1000),
    sender: { id: 5, name: "Ana", type: "user" },
    attachments: attachments.map((a, i) => ({
      id: messageSeq * 10 + i + 1,
      file_type: a.file_type,
      data_url: `${CW_BASE}/rails/active_storage/blobs/${messageSeq}-${a.name}`,
    })),
  });

  async function attendantLines(convId: number): Promise<string[]> {
    const cp = await getCheckpointer();
    const state = await cp.get({
      configurable: {
        thread_id: contactInboxThreadId(
          tenantId,
          instanceId,
          CONTACT_INBOX_BASE + convId,
        ),
      },
    });
    const messages = ((state?.channel_values as { messages?: BaseMessage[] })
      ?.messages ?? []) as BaseMessage[];
    return messages.filter(isHumanAgentTurn).map((m) => String(m.content));
  }

  function reset() {
    calls.stt = 0;
    calls.vision = 0;
    sttFails = false;
    gateAsked = 0;
    gateRefuses = false;
    gateBodies.length = 0;
    gateRefusesConversation = null;
    gateHoldFor = 0;
    duringGateAsk = null;
    duringStt = null;
    visionBodies.length = 0;
    order.length = 0;
    clearMediaAnnotations();
  }

  test("a colleague's voice note is transcribed once and remembered with its words", async () => {
    reset();
    const convId = 7101;
    const { status } = await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(WORDS);
    expect(status).toBe("PROCESSED");
  });

  test("a colleague's PDF is read and its content remembered beside the caption", async () => {
    reset();
    const convId = 7102;
    await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("segue o orçamento", [
        { file_type: "file", name: "ORCAMENTO-1949.pdf" },
      ]),
    );
    expect(calls.vision).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("segue o orçamento");
    expect(lines[0]).toContain(`<documento>${DOCUMENT}</documento>`);
  });

  test("a colleague's photo is described and the description remembered", async () => {
    reset();
    const convId = 7103;
    await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("", [{ file_type: "image", name: "caixa.png" }]),
    );
    expect(calls.vision).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`<imagem>${DOCUMENT}</imagem>`);
  });

  test("with the agent's STT and vision switched off nothing reaches a provider, and the reply is still remembered", async () => {
    reset();
    const convId = 7104;
    await deliver(
      convId,
      INBOX_DEAF,
      fromColleague("segue o orçamento", [
        { file_type: "audio", name: "nota.ogg" },
        { file_type: "file", name: "ORCAMENTO-1949.pdf" },
      ]),
    );
    expect(calls).toEqual({ stt: 0, vision: 0 });
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("segue o orçamento");
    expect(lines[0]).not.toContain(WORDS);
    expect(lines[0]).not.toContain(DOCUMENT);
  });

  test("an agent in monitoring mode reads its colleague's voice note too", async () => {
    reset();
    const convId = 7105;
    await deliver(
      convId,
      INBOX_WATCHES,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(WORDS);
  });

  test("the updates Chatwoot sends after a voice note cost no second transcription", async () => {
    reset();
    const convId = 7106;
    const message = fromColleague("", [
      { file_type: "audio", name: "nota.ogg" },
    ]);
    const { id } = await deliver(convId, INBOX_HEARS, message);
    await deliver(convId, INBOX_HEARS, message, {
      event: "message_updated",
      id,
    });
    await deliver(convId, INBOX_HEARS, message, {
      event: "message_updated",
      id,
    });
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(WORDS);
  });

  test("the agent's own voice reply is not transcribed as a colleague's", async () => {
    reset();
    const convId = 7107;
    await deliver(convId, INBOX_HEARS, {
      content: "",
      message_type: "outgoing",
      sender: { id: BOT[INBOX_HEARS], name: "bot", type: "agent_bot" },
      attachments: [
        {
          id: 99_001,
          file_type: "audio",
          data_url: `${CW_BASE}/rails/active_storage/blobs/proprio.ogg`,
        },
      ],
    });
    expect(calls.stt).toBe(0);
    expect(await attendantLines(convId)).toHaveLength(0);
  });

  test("a provider that fails leaves the reply remembered without words nobody said", async () => {
    reset();
    sttFails = true;
    const convId = 7108;
    const { status } = await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(calls.stt).toBeGreaterThanOrEqual(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("<atendente enviou um arquivo do tipo 'audio'>");
    expect(lines[0]).not.toContain(WORDS);
    expect(status).toBe("PROCESSED");
  });
  test("an observer on an inbox no responder of ours answers reads the colleague's voice note for its tick", async () => {
    reset();
    const convId = 7109;
    const { id } = await deliver(
      convId,
      INBOX_OBSERVED,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      { route: OBSERVER_BOT },
    );
    expect(calls.stt).toBe(1);
    // The tick reads Chatwoot's rows with this process's overlay, through the attendant's renderer.
    const rows = [
      {
        id,
        content: "",
        messageType: "outgoing",
        private: false,
        attachmentTypes: ["audio"],
        transcribedText: null,
        imageDescription: null,
        extractedText: null,
        attachmentName: null,
        location: null,
        inReplyTo: null,
        isReaction: false,
        activityType: null,
        senderType: "user",
        visuals: [],
        externalSenderName: null,
        imported: false,
        senderId: 5,
        emailSubject: null,
        sendId: null,
      },
    ] as unknown as ChatwootMessageRow[];
    overlayMediaAnnotations(tenantId, instanceId, rows);
    const lines = transcriptFromRows(rows, 20);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.role).toBe("person");
    expect(lines[0]?.text).toContain(WORDS);
  });

  test("beside a responder that remembers, the colleague's voice note is transcribed once, by the responder's route", async () => {
    reset();
    const convId = 7110;
    const message = fromColleague("", [
      { file_type: "audio", name: "nota.ogg" },
    ]);
    const { id } = await deliver(convId, INBOX_HEARS, message, {
      route: OBSERVER_BOT,
    });
    // The responder's delivery may land on another replica, which shares no in-process stash.
    clearMediaAnnotations();
    await deliver(convId, INBOX_HEARS, message, { id });
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(WORDS);
  });

  test("a conversation the agent's gate conditions refuse sends nothing to a provider, and the reply is still remembered", async () => {
    reset();
    const convId = 7111;
    await deliver(
      convId,
      INBOX_RULE_REFUSES,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(calls.stt).toBe(0);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(WORDS);
  });

  test("a gate that asks an endpoint is asked without the attendant's words, and its yes reads the voice note", async () => {
    reset();
    const convId = 7112;
    await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("segue o valor combinado", [
        { file_type: "audio", name: "nota.ogg" },
      ]),
    );
    expect(gateAsked).toBe(1);
    expect(gateBodies[0]).not.toContain("segue o valor combinado");
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("segue o valor combinado");
  });

  test("an endpoint that refuses the customer keeps the colleague's file away from the provider", async () => {
    reset();
    gateRefuses = true;
    const convId = 7115;
    await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("", [
        { file_type: "audio", name: "nota.ogg" },
        { file_type: "file", name: "ORCAMENTO-1949.pdf" },
      ]),
    );
    expect(gateAsked).toBe(1);
    expect(calls).toEqual({ stt: 0, vision: 0 });
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(WORDS);
  });

  test("an endpoint's refusal of a colleague's file marks the conversation and leaves its line", async () => {
    reset();
    gateRefuses = true;
    const convId = 7125;
    const { id } = await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { mediaRefusedThroughMessageId: true },
    });
    expect(Number(conv.mediaRefusedThroughMessageId)).toBe(id);
    const threadId = chatwootThreadId(tenantId, instanceId, convId);
    let rows: Array<{ detail: unknown }> = [];
    for (let i = 0; i < 100 && rows.length === 0; i++) {
      rows = await flowLogRows(suDb, {
        where: { tenantId, threadId, stage: "contact_auth" },
        select: { detail: true },
        orderBy: { id: "asc" },
      });
      if (rows.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    expect(rows).toHaveLength(1);
    expect((rows[0]?.detail as { outcome?: string } | undefined)?.outcome).toBe(
      "denied",
    );
  });

  test("a colleague's file a watcher's endpoint refused is not read on a replay the endpoint now allows", async () => {
    reset();
    gateRefuses = true;
    const convId = 7127;
    const id = ++messageSeq;
    const message = fromColleague("", [
      { file_type: "file", name: "ORCAMENTO-1949.pdf" },
    ]);
    await deliver(convId, INBOX_WATCH_ENDPOINT, message, { id });
    const asked = gateAsked;
    gateRefuses = false;
    clearMediaAnnotations();
    await deliver(convId, INBOX_WATCH_ENDPOINT, message, { id });
    expect(calls.vision).toBe(0);
    expect(gateAsked).toBe(asked);
  });

  test("a colleague's file a watcher's endpoint refused is not read on a replay after its gate is switched off", async () => {
    reset();
    gateRefuses = true;
    const convId = 7128;
    const id = ++messageSeq;
    const message = fromColleague("", [
      { file_type: "file", name: "ORCAMENTO-1949.pdf" },
    ]);
    await deliver(convId, INBOX_WATCH_ENDPOINT, message, { id });
    const name = `colmedia-${INBOX_WATCH_ENDPOINT}`;
    const watcher = await suDb.agent.findFirstOrThrow({
      where: { tenantId, name },
      select: { id: true, settings: true },
    });
    const settings = watcher.settings as Record<string, unknown>;
    await suDb.agent.update({
      where: { id: watcher.id },
      data: {
        settings: {
          ...settings,
          contactAuth: { enabled: false, url: "https://203.0.113.49:9/auth" },
        },
      },
    });
    try {
      clearMediaAnnotations();
      await deliver(convId, INBOX_WATCH_ENDPOINT, message, { id });
      expect(calls.vision).toBe(0);
    } finally {
      await suDb.agent.update({
        where: { id: watcher.id },
        data: { settings: settings as never },
      });
    }
  });

  test("an observer whose agent answers elsewhere in production is still asked as a watcher", async () => {
    reset();
    gateRefuses = true;
    const convId = 7129;
    await deliver(
      convId,
      INBOX_PROMOTED_WATCH,
      fromColleague("", [{ file_type: "file", name: "ORCAMENTO-1949.pdf" }]),
      { route: PROMOTED_BOT },
    );
    expect(calls.vision).toBe(0);
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { mediaRefusedThroughMessageId: true },
    });
    expect(conv.mediaRefusedThroughMessageId).toBeNull();
    const agent = await suDb.agent.findFirstOrThrow({
      where: { tenantId, name: "colmedia-promoted" },
      select: { id: true },
    });
    const row = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(
          chatwootThreadId(tenantId, instanceId, convId),
          agent.id,
        ),
      },
      select: { payload: true },
    });
    expect(
      typeof (row?.payload as { gateRefusedAt?: unknown } | undefined)
        ?.gateRefusedAt,
    ).toBe("number");
  });

  test("a watcher's refusal of a newer message that lands while its endpoint is asked keeps the colleague's file unread", async () => {
    reset();
    const convId = 7131;
    const id = messageSeq + 1;
    const watcher = await suDb.agent.findFirstOrThrow({
      where: { tenantId, name: `colmedia-${INBOX_WATCH_ENDPOINT}` },
      select: { id: true },
    });
    duringGateAsk = async () => {
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { id: true },
      });
      recordWatcherMediaRefusal(tenantId, conv.id, watcher.id, id + 1);
    };
    await deliver(
      convId,
      INBOX_WATCH_ENDPOINT,
      fromColleague("", [{ file_type: "file", name: "ORCAMENTO-1949.pdf" }]),
    );
    expect(gateAsked).toBe(1);
    expect(calls.vision).toBe(0);
  });

  test("a watcher's refusal of a newer message that lands while the voice note is transcribed keeps the PDF beside it unread", async () => {
    reset();
    const convId = 7133;
    const id = messageSeq + 1;
    const watcher = await suDb.agent.findFirstOrThrow({
      where: { tenantId, name: `colmedia-${INBOX_WATCH_ENDPOINT}` },
      select: { id: true },
    });
    duringStt = async () => {
      const conv = await suDb.conversation.findFirstOrThrow({
        where: { tenantId, chatwootConversationId: convId },
        select: { id: true },
      });
      recordWatcherMediaRefusal(tenantId, conv.id, watcher.id, id + 1);
    };
    await deliver(
      convId,
      INBOX_WATCH_ENDPOINT,
      fromColleague("", [
        { file_type: "audio", name: "nota.ogg" },
        { file_type: "file", name: "ORCAMENTO-1949.pdf" },
      ]),
    );
    expect(gateAsked).toBe(1);
    expect(calls).toEqual({ stt: 1, vision: 0 });
  });

  test("beside an observer, the inbox's monitoring agent is asked as the watcher it is", async () => {
    reset();
    gateRefuses = true;
    const convId = 7132;
    await deliver(
      convId,
      INBOX_LATE_MONITOR,
      fromColleague("", [{ file_type: "file", name: "ORCAMENTO-1949.pdf" }]),
      { route: OBSERVER_BOT },
    );
    expect(calls.vision).toBe(0);
    const conv = await suDb.conversation.findFirstOrThrow({
      where: { tenantId, chatwootConversationId: convId },
      select: { mediaRefusedThroughMessageId: true },
    });
    expect(conv.mediaRefusedThroughMessageId).toBeNull();
  });

  test("a watcher attached after the voice note was sent does not take its reading from the watcher that got it", async () => {
    reset();
    const convId = 7130;
    await deliver(
      convId,
      INBOX_LATE_WATCHER,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      { route: SECOND_WATCHER_BOT },
    );
    expect(calls.stt).toBe(1);
  });

  test("a refusal of a newer message that lands while the endpoint is asked keeps the colleague's file unread", async () => {
    reset();
    const convId = 7126;
    const id = messageSeq + 1;
    duringGateAsk = async () => {
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { mediaRefusedThroughMessageId: BigInt(id + 1) },
      });
    };
    await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(gateAsked).toBe(1);
    expect(calls.stt).toBe(0);
  });

  test("an observer beside a test responder whose gate refuses the conversation leaves the colleague's file unread", async () => {
    reset();
    const convId = 7123;
    await deliver(
      convId,
      INBOX_TEST_REFUSES,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      { route: OBSERVER_BOT },
    );
    expect(calls.stt).toBe(0);
  });

  test("a watcher's endpoint refusing a colleague's file retires the observation queued for that conversation", async () => {
    reset();
    gateRefuses = true;
    const convId = 7124;
    await deliver(
      convId,
      INBOX_WATCH_ENDPOINT,
      fromColleague("", [{ file_type: "file", name: "ORCAMENTO-1949.pdf" }]),
    );
    expect(calls.vision).toBe(0);
    const watcher = await suDb.agent.findFirstOrThrow({
      where: { tenantId, name: `colmedia-${INBOX_WATCH_ENDPOINT}` },
      select: { id: true },
    });
    const row = await suDb.schedulerJob.findFirst({
      where: {
        tenantId,
        kind: "OBSERVE",
        dedupeKey: observeDedupeKey(
          chatwootThreadId(tenantId, instanceId, convId),
          watcher.id,
        ),
      },
      select: { payload: true },
    });
    expect(
      typeof (row?.payload as { gateRefusedAt?: unknown } | undefined)
        ?.gateRefusedAt,
    ).toBe("number");
  });

  test("a reply with no file asks the endpoint nothing", async () => {
    reset();
    const convId = 7119;
    await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("já confirmei com o setor", []),
    );
    expect(gateAsked).toBe(0);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("já confirmei com o setor");
  });

  test("with the agent's switches off a colleague's file asks the endpoint nothing", async () => {
    reset();
    const convId = 7120;
    await deliver(
      convId,
      INBOX_ENDPOINT_DEAF,
      fromColleague("", [
        { file_type: "audio", name: "nota.ogg" },
        { file_type: "file", name: "ORCAMENTO-1949.pdf" },
      ]),
    );
    expect(gateAsked).toBe(0);
    expect(calls).toEqual({ stt: 0, vision: 0 });
    expect(await attendantLines(convId)).toHaveLength(1);
  });

  test("two conversations of one customer are two questions to the endpoint, and its refusal of one keeps that file away", async () => {
    reset();
    gateHoldFor = 2;
    gateRefusesConversation = 7122;
    await Promise.all([
      deliver(
        7121,
        INBOX_ENDPOINT_GATE,
        fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      ),
      deliver(
        7122,
        INBOX_ENDPOINT_GATE,
        fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      ),
    ]);
    expect(gateAsked).toBe(2);
    expect(calls.stt).toBe(1);
    expect((await attendantLines(7121))[0]).toContain(WORDS);
    expect((await attendantLines(7122))[0]).not.toContain(WORDS);
  });

  test("a person's reply to a conversation the bot holds is taken over before its file is read", async () => {
    reset();
    const convId = 7116;
    await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("", [{ file_type: "audio", name: "nota.ogg" }]),
      { botHolds: true },
    );
    expect(order).toEqual(["toggle", "stt"]);
    const lines = await attendantLines(convId);
    expect(lines[0]).toContain(WORDS);
  });

  test("while the responder's delivery is unfinished the observer leaves the file to it, and the responder's words complete the copy the observer remembered", async () => {
    reset();
    const convId = 7117;
    const id = ++messageSeq;
    const message = fromColleague("", [
      { file_type: "audio", name: "nota.ogg" },
    ]);
    // The responder's claim, written and not yet settled: its append is still to come.
    await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `colmedia-${process.pid}-claimed-${id}`,
        event: "message_created",
        status: "PROCESSING",
        conversationId: convId,
        humanReplyMessageId: id,
        routeAgentBotId: BOT[INBOX_HEARS],
        routeRemembers: true,
      },
    });
    await deliver(convId, INBOX_HEARS, message, { id, route: OBSERVER_BOT });
    expect(calls.stt).toBe(0);
    clearMediaAnnotations();
    await deliver(convId, INBOX_HEARS, message, { id });
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines.join("\n")).toContain(WORDS);
  });

  test("a colleague's photo is billed to the sender at the provider, never to the customer", async () => {
    reset();
    const convId = 7118;
    await deliver(
      convId,
      INBOX_HEARS,
      fromColleague("", [{ file_type: "image", name: "caixa.png" }]),
    );
    expect(calls.vision).toBe(1);
    const sent = JSON.parse(visionBodies[0] ?? "{}") as {
      safety_identifier?: string;
    };
    expect(sent.safety_identifier).toBe(
      staffEndUserId(tenantId, instanceId, 5),
    );
  });
  test("an echo the inbox cannot attribute to a person is neither transcribed nor remembered", async () => {
    reset();
    const convId = 7113;
    await deliver(convId, INBOX_HEARS, {
      content: "",
      message_type: "outgoing",
      content_attributes: { external_echo: true },
      attachments: [
        {
          id: 99_002,
          file_type: "audio",
          data_url: `${CW_BASE}/rails/active_storage/blobs/eco.ogg`,
        },
      ],
    });
    expect(calls.stt).toBe(0);
    expect(await attendantLines(convId)).toHaveLength(0);
  });
});
