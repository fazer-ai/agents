import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId, getCheckpointer } from "@/graph/checkpointer";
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
import { claimDueTrafficJobs } from "@/modules/scheduler/service";
import { runClaimed } from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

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
const BOT = {
  [INBOX_HEARS]: 61,
  [INBOX_DEAF]: 62,
  [INBOX_WATCHES]: 63,
  [INBOX_RULE_REFUSES]: 64,
  [INBOX_ENDPOINT_GATE]: 65,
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
const contactAuthFetch = (async () => {
  gateAsked += 1;
  return new Response(JSON.stringify({ allow: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;

const calls = { stt: 0, vision: 0 };
let sttFails = false;
const sttFetch = (async () => {
  calls.stt += 1;
  if (sttFails) return new Response("down", { status: 500 });
  return new Response(JSON.stringify({ text: WORDS }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;
const visionFetch = (async () => {
  calls.vision += 1;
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
  toggleStatus: async () => ({}),
  assignTeam: async () => ({}),
  toggleTyping: async () => ({}),
  getMessages: async () => ({ payload: [] }),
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
          contactAuth: { enabled: true, url: "https://203.0.113.49:9/auth" },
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
    await suDb.inboxObserver.createMany({
      data: [
        { tenantId, inboxId: observedOnly.id, agentId: observer.id },
        { tenantId, inboxId: shared.id, agentId: observer.id },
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
        sender: { id: 77, name: "Cliente" },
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
    opts: { event?: string; id?: number; route?: number } = {},
  ): Promise<{ id: number; status: string }> {
    deliverySeq += 1;
    const id = opts.id ?? ++messageSeq;
    const event = opts.event ?? "message_created";
    const n = normalizeChatwootEvent({
      event,
      id,
      private: false,
      ...message,
      conversation: conversation(convId, inboxId),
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

  test("a gate that asks an endpoint is not asked with the attendant's words, and the voice note is read", async () => {
    reset();
    const convId = 7112;
    await deliver(
      convId,
      INBOX_ENDPOINT_GATE,
      fromColleague("ok", [{ file_type: "audio", name: "nota.ogg" }]),
    );
    expect(gateAsked).toBe(0);
    expect(calls.stt).toBe(1);
    const lines = await attendantLines(convId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ok");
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
