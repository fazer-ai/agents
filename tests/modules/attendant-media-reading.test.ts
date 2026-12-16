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
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import {
  clearMediaAnnotations,
  mediaAnnotationFor,
} from "@/modules/chatwoot/annotations";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { pickMediaReader } from "@/modules/chatwoot/media-reader";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { renderAttendantMessage } from "@/modules/chatwoot/render";
import { transcriptFromRows } from "@/modules/chatwoot/transcript";
import {
  processChatwootDelivery,
  recordAndProcessChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import { clearContactAuthState } from "@/modules/contact-auth/state";
import { mediaStateOf } from "@/modules/occurrences/media";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// The media a person on the team sends (a voice note, a quote as a PDF, a photo) is read once,
// on arrival, by the inbox's reader (docs/stt.md, "Who reads a message's media"), and what it said
// reaches the memory of the reply. Driven through the real receiver, counted at the injected
// provider fetches, attributed by the `stt`/`vision` lines' agent.

describe("who reads a message's media", () => {
  const on = (agentId: bigint, enabled = true) => ({
    agentId,
    enabled,
    settings: { who: String(agentId) },
  });

  test("the inbox's own agent, switched on, reads in any mode, ahead of the observers", () => {
    expect(
      pickMediaReader({ bound: on(1n), observers: [on(2n), on(3n)] })?.agentId,
    ).toBe(1n);
  });

  test("with the inbox's agent switched off, the first switched-on observer in the order attached", () => {
    expect(
      pickMediaReader({
        bound: on(1n, false),
        observers: [on(5n, false), on(9n), on(2n)],
      })?.agentId,
    ).toBe(9n);
  });

  test("with no agent bound, the first observer; with nobody switched on, nobody", () => {
    expect(
      pickMediaReader({ bound: null, observers: [on(4n), on(3n)] })?.agentId,
    ).toBe(4n);
    expect(
      pickMediaReader({ bound: on(1n, false), observers: [on(2n, false)] }),
    ).toBeNull();
    expect(pickMediaReader({ bound: null, observers: [] })).toBeNull();
  });

  test("the reader's own settings come with it", () => {
    expect(
      pickMediaReader({ bound: null, observers: [on(7n)] })?.settings,
    ).toEqual({ who: "7" });
  });
});

describe("an attendant's message, rendered for memory", () => {
  test("what the reader read rides beside the marker, from the attendant's side", () => {
    const text = renderAttendantMessage({
      text: "segue o orçamento",
      attachmentTypes: ["file"],
      extractedText: "Total: 480 reais. Validade: 10 dias.",
    });
    expect(text).toBe(
      "segue o orçamento\n<atendente enviou um arquivo do tipo 'file'>\n<documento>Total: 480 reais. Validade: 10 dias.</documento>",
    );
    expect(text).not.toContain("reenvie");
  });

  test("a photo's description, and a voice note's words in its own block", () => {
    expect(
      renderAttendantMessage({
        text: "",
        attachmentTypes: ["image"],
        imageDescription: "Foto da peça instalada.",
      }),
    ).toBe(
      "<atendente enviou um arquivo do tipo 'image'>\n<imagem>Foto da peça instalada.</imagem>",
    );
    expect(
      renderAttendantMessage({
        text: "",
        attachmentTypes: ["audio"],
        transcribedText: "fica 480 reais",
      }),
    ).toBe(
      "<atendente enviou um arquivo do tipo 'audio'>\n<mensagem-de-audio>fica 480 reais</mensagem-de-audio>",
    );
  });

  test("a voice note's words and a file's content, whatever order the files came in", () => {
    expect(
      renderAttendantMessage({
        text: "",
        attachmentTypes: ["file", "audio"],
        transcribedText: "segue o valor",
        extractedText: "Total: 480 reais.",
      }),
    ).toBe(
      "<atendente enviou um arquivo do tipo 'file'>\n<atendente enviou um arquivo do tipo 'audio'>\n<mensagem-de-audio>segue o valor</mensagem-de-audio>\n<documento>Total: 480 reais.</documento>",
    );
    expect(
      renderAttendantMessage({
        text: "olha",
        attachmentTypes: [],
        imageDescription: "Foto da peça.",
      }),
    ).toBe("olha\n<imagem>Foto da peça.</imagem>");
  });

  test("a voice note's words ride beside a written body, not instead of it", () => {
    expect(
      renderAttendantMessage({
        text: "Segue o áudio com os detalhes.",
        attachmentTypes: ["audio"],
        transcribedText: "o prazo é de dez dias",
      }),
    ).toBe(
      "Segue o áudio com os detalhes.\n<atendente enviou um arquivo do tipo 'audio'>\n<mensagem-de-audio>o prazo é de dez dias</mensagem-de-audio>",
    );
  });

  test("a file the reader could not read is counted beside what it did read", () => {
    expect(
      renderAttendantMessage({
        text: "",
        attachmentTypes: ["file", "file"],
        extractedText: "Total: 480 reais.",
        attachmentsUnread: 1,
      }),
    ).toBe(
      "<atendente enviou um arquivo do tipo 'file'>\n<documento>Total: 480 reais.</documento>\n<anexos-nao-lidos quantidade=\"1\">não foi possível ler</anexos-nao-lidos>",
    );
  });

  test("a file nobody read is still named", () => {
    expect(
      renderAttendantMessage({ text: "", attachmentTypes: ["file"] }),
    ).toBe("<atendente enviou um arquivo do tipo 'file'>");
  });
});

describe("the monitoring transcript", () => {
  test("a person's PDF reaches the observer with what the reader read of it", () => {
    const lines = transcriptFromRows(
      [
        {
          id: 1,
          content: "segue o orçamento",
          messageType: "outgoing",
          private: false,
          attachmentTypes: ["file"],
          transcribedText: null,
          imageDescription: null,
          extractedText: "Total: 480 reais.",
          attachmentName: "orcamento.pdf",
          visuals: [],
          location: null,
          inReplyTo: null,
          isReaction: false,
          emailSubject: null,
          activityType: null,
          senderType: "user",
          senderId: 5,
          externalSenderName: null,
          imported: false,
          sendId: null,
        } as ChatwootMessageRow,
      ],
      10,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.role).toBe("person");
    expect(lines[0]?.text).toContain(
      "<documento>Total: 480 reais.</documento>",
    );
  });

  // The reader transcribed both voice notes, and the observer listed the customer's as
  // transcribed and the attendant's as the marker alone: the attendant's words came loose, as if
  // typed, with nothing tying them to the audio.
  test("a person's voice note reaches the observer in the block the customer's arrives in", () => {
    const base = {
      content: "",
      private: false,
      attachmentTypes: ["audio"],
      imageDescription: null,
      extractedText: null,
      attachmentName: null,
      visuals: [],
      location: null,
      inReplyTo: null,
      isReaction: false,
      emailSubject: null,
      activityType: null,
      externalSenderName: null,
      imported: false,
      sendId: null,
    };
    const lines = transcriptFromRows(
      [
        {
          ...base,
          id: 1,
          messageType: "outgoing",
          transcribedText: "o valor fica 480 reais",
          senderType: "user",
          senderId: 5,
        } as ChatwootMessageRow,
        {
          ...base,
          id: 2,
          messageType: "incoming",
          transcribedText: "pode ser na quinta",
          senderType: "contact",
          senderId: 9,
        } as ChatwootMessageRow,
      ],
      10,
    );
    expect(lines.map((l) => l.role)).toEqual(["person", "customer"]);
    expect(lines[0]?.text).toBe(
      "<atendente enviou um arquivo do tipo 'audio'>\n<mensagem-de-audio>o valor fica 480 reais</mensagem-de-audio>",
    );
    expect(lines[1]?.text).toBe(
      "<mensagem-de-audio>pode ser na quinta</mensagem-de-audio>",
    );
  });
});

describe("occurrence analysis waits for a person's media too, not for ours", () => {
  const row = (over: Partial<ChatwootMessageRow>): ChatwootMessageRow =>
    ({
      id: 1,
      content: "",
      messageType: "outgoing",
      private: false,
      attachmentTypes: ["audio"],
      transcribedText: null,
      imageDescription: null,
      extractedText: null,
      attachmentName: null,
      visuals: [],
      audio: { id: 1, dataUrl: "https://cdn.example/a.ogg" },
      location: null,
      inReplyTo: null,
      isReaction: false,
      emailSubject: null,
      activityType: null,
      senderType: "user",
      senderId: 5,
      ...over,
    }) as ChatwootMessageRow;

  test("an attendant's unread voice note is incomplete, and complete once heard", () => {
    expect(mediaStateOf(row({}), null, null)).toBe("incomplete");
    expect(mediaStateOf(row({ transcribedText: "oi" }), null, null)).toBe(
      "complete",
    );
  });

  test("a template a person sent waits on its media like a reply", () => {
    expect(mediaStateOf(row({ messageType: "template" }), null, null)).toBe(
      "incomplete",
    );
  });

  test("a voice note our own bot sent is nobody's to read on arrival", () => {
    expect(
      mediaStateOf(row({ senderType: "agent_bot", senderId: 9 }), null, null),
    ).toBe("none");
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

const CW_BASE = "https://203.0.113.41:9";
const TRANSCRIPT = "SENTINELA-AUDIO-ATENDENTE";
const DESCRIPTION = "SENTINELA-DOC-ATENDENTE";
// The responder answers this one, with a watcher beside it.
const INBOX_ANSWERED = 1941;
// Watched only: the first watcher attached is switched off, the second reads.
const INBOX_WATCHED = 1942;
// Watched only, by a reader whose speech-to-text and vision are off.
const INBOX_DEAF = 1943;
// The responder's, on a UAZAPI number: a reply typed on the paired phone is a person's here.
const INBOX_UAZAPI = 1944;
const RESPONDER_BOT = 71;
const WATCHER_BOT = 72;
const OFF_WATCHER_BOT = 73;
const SECOND_WATCHER_BOT = 74;
const DEAF_BOT = 75;
const LATER_BOT = 76;

let tenantId = 0n;
let instanceId = 0n;
const agentOf = new Map<number, bigint>();
const providers = { stt: 0, vision: 0, auth: 0 };
// Conversation status toggles, which is what the human-reply takeover does.
let toggles = 0;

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
// The responder's contact gate: an attendant's message is never put to it.
const authFetch = (async () => {
  providers.auth += 1;
  return new Response(JSON.stringify({ authorized: false }), { status: 200 });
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
    toggleStatus: async () => {
      toggles += 1;
      return {};
    },
    assignTeam: async () => ({}),
    toggleTyping: async () => ({}),
    getMessages: async () => ({ payload: [] }),
    // The takeover's live read: the conversation as the bot holds it.
    getConversation: async (id: number) => ({
      id,
      status: "pending",
      inbox_id: INBOX_ANSWERED,
      meta: {},
    }),
  } as unknown as ChatwootClient;
  return async () => client;
}

let seq = 0;
// One attendant reply with a voice note and a PDF, typed in Chatwoot by a person holding the
// conversation, delivered on `bot`'s route.
async function deliverAttendantReply(p: {
  convId: number;
  chatwootInboxId: number;
  bot: number;
  messageId?: number;
  messageType?: "outgoing" | "template";
  // A payload that names no inbox: only the mirrored conversation knows it.
  sparse?: boolean;
  // A transport that creates the message first and attaches the file later (the UAZAPI inbox's
  // media job) delivers the file on a `message_updated`.
  event?: "message_created" | "message_updated";
  content?: string;
  // What the message carries: the default voice note and PDF, a voice note alone (with the words
  // our write-back stores on it, when `transcribed`), or no file at all.
  // `unfetchable-audio`: a voice note the payload names with no URL to download it from yet.
  files?: "both" | "audio" | "transcribed-audio" | "unfetchable-audio" | "none";
  // A conversation the bot holds (pending, nobody assigned), which a person's reply takes over.
  botHolds?: boolean;
  // Typed on the phone paired to the inbox: the fork stores it sender-less, marked by
  // `external_sender_name`.
  device?: boolean;
  // Through the receiver's own ledger insert, which writes the facts the sweep reads.
  ledger?: boolean;
  base?: PrismaClient;
}): Promise<number> {
  seq += 1;
  const messageId = p.messageId ?? 70_000 + seq;
  const event = p.event ?? "message_created";
  const files = p.files ?? "both";
  const audio = {
    id: messageId * 10 + 1,
    file_type: "audio",
    ...(files === "unfetchable-audio"
      ? {}
      : {
          data_url: `${CW_BASE}/rails/active_storage/blobs/a${messageId}.ogg`,
        }),
    ...(files === "transcribed-audio" ? { transcribed_text: TRANSCRIPT } : {}),
  };
  const pdf = {
    id: messageId * 10 + 2,
    file_type: "file",
    data_url: `${CW_BASE}/rails/active_storage/blobs/q${messageId}.pdf`,
  };
  const n = normalizeChatwootEvent({
    event,
    id: messageId,
    content: p.content ?? "",
    message_type: p.messageType ?? "outgoing",
    private: false,
    ...(p.device
      ? { content_attributes: { external_sender_name: "WhatsApp" } }
      : { sender: { id: 5, name: "Ana", type: "user" } }),
    attachments:
      files === "both" ? [audio, pdf] : files === "none" ? [] : [audio],
    conversation: {
      id: p.convId,
      ...(p.sparse ? {} : { inbox_id: p.chatwootInboxId }),
      status: p.botHolds ? "pending" : "open",
      contact_inbox: { id: 194_000 + p.convId },
      meta: {
        ...(p.botHolds
          ? {}
          : { assignee_type: "User", assignee: { id: 5, name: "Ana" } }),
        sender: { id: 600 + p.convId, name: "Cliente" },
      },
      channel: "Channel::Api",
      last_activity_at: Math.floor(Date.now() / 1000),
    },
  });
  if (!n) throw new Error("unreachable: the fixture is a valid event");
  const deps = {
    makeClient: stubClient() as never,
    makeModel: () =>
      new FakeListChatModel({ responses: ["Recebido."] }) as never,
    checkpointer: new MemorySaver(),
    persistUsage: async () => {},
    contactAuthFetch: authFetch,
    sttFetch,
    visionFetch,
    sleep: async () => {},
  };
  const deliveryId = `amr-${process.pid}-${p.convId}-${seq}`;
  if (p.ledger) {
    await recordAndProcessChatwootDelivery({
      tenantId,
      instanceId,
      deliveryId,
      agentBotId: p.bot,
      normalized: n,
      base: p.base ?? appDb,
      deps,
    });
    return messageId;
  }
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId,
      event,
      status: "PENDING",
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
    deps,
  });
  return messageId;
}

// The words the memory append of this message was armed with.
async function rememberedText(messageId: number): Promise<string[]> {
  const jobs = await suDb.schedulerJob.findMany({
    where: {
      tenantId,
      kind: { in: ["INGEST_MESSAGE", "INGEST_FALLBACK"] },
    },
    select: { payload: true, payloadSecret: true },
    orderBy: { id: "asc" },
  });
  return jobs
    .filter(
      (j) => (j.payload as { messageId?: number }).messageId === messageId,
    )
    .map((j) => decryptJson<string>(j.payloadSecret as string));
}

// What is queued for a reply: its own append (`reply`), and the voice note queued apart from it,
// heard (`audio`) or not (`unread`).
async function queuedFor(messageId: number): Promise<{
  reply: string[];
  audio: string[];
  unread: string[];
}> {
  const jobs = await suDb.schedulerJob.findMany({
    where: { tenantId, kind: "INGEST_MESSAGE" },
    select: { dedupeKey: true, payload: true, payloadSecret: true },
    orderBy: { id: "asc" },
  });
  const out = {
    reply: [] as string[],
    audio: [] as string[],
    unread: [] as string[],
  };
  for (const j of jobs) {
    if ((j.payload as { messageId?: number }).messageId !== messageId) continue;
    const text = decryptJson<string>(j.payloadSecret as string);
    if (j.dedupeKey.endsWith(":audio")) out.audio.push(text);
    else if (j.dedupeKey.endsWith(":audio-unread")) out.unread.push(text);
    else out.reply.push(text);
  }
  return out;
}

async function readingLines(conversationChatwootId: number) {
  const conv = await suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: conversationChatwootId },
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

describe.skipIf(!dbUp)("an attendant's media, read on arrival", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "AMR", slug: `amr-${process.pid}` },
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
    const authKey = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "auth-key",
        kind: "bearer_token",
        secret: encryptJson("AUTH-SECRET"),
      },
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
      enabled = true,
    ) => {
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: `amr-${bot}`,
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          mode,
          enabled,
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
          webhookRouteTokenHash: `amr-route-${bot}-${process.pid}`,
          name: `amr-${bot}`,
        },
      });
      agentOf.set(bot, agent.id);
      return agent.id;
    };
    const responder = await mk(RESPONDER_BOT, "production", {
      ...media(true),
      contactAuth: {
        enabled: true,
        url: "https://203.0.113.9:9443/check",
        credentialRef: `vault:${authKey.id}`,
        noticeCooldownSeconds: 300,
        denyMessage: "Autoriza o uso de IA? Responda sim.",
        handoffEnabled: false,
      },
    });
    const watcher = await mk(WATCHER_BOT, "monitoring", media(true));
    const off = await mk(OFF_WATCHER_BOT, "monitoring", media(true), false);
    const second = await mk(SECOND_WATCHER_BOT, "monitoring", media(true));
    const deaf = await mk(DEAF_BOT, "monitoring", media(false));
    const later = await mk(LATER_BOT, "monitoring", media(true));
    const answered = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ANSWERED,
        name: "Vendas",
        agentId: responder,
      },
    });
    const watched = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_WATCHED,
        name: "Humanos",
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_UAZAPI,
        name: "WhatsApp",
        agentId: responder,
        provider: "uazapi",
      },
    });
    const deafInbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_DEAF,
        name: "Sem leitura",
      },
    });
    // In the order attached (`InboxObserver.id`), one row at a time.
    for (const [inboxId, agentId] of [
      [answered.id, watcher],
      [watched.id, off],
      [watched.id, second],
      [deafInbox.id, deaf],
      [deafInbox.id, later],
    ] as const) {
      await suDb.inboxObserver.create({ data: { tenantId, inboxId, agentId } });
    }
  });

  beforeEach(() => {
    providers.stt = 0;
    providers.vision = 0;
    providers.auth = 0;
    toggles = 0;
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

  test("the responder reads the attendant's voice note and PDF once, without asking the contact gate, and the memory keeps what they said", async () => {
    const convId = 1;
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_ANSWERED,
      bot: RESPONDER_BOT,
    });
    expect(providers).toEqual({ stt: 1, vision: 1, auth: 0 });
    const lines = await readingLines(convId);
    expect(lines.map((l) => l.stage).sort()).toEqual(["stt", "vision"]);
    for (const l of lines)
      expect(l.agentId).toBe(agentOf.get(RESPONDER_BOT) as bigint);
    const remembered = await rememberedText(messageId);
    expect(remembered.length).toBeGreaterThan(0);
    for (const text of remembered) {
      expect(text).toContain(
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      );
      expect(text).toContain(`<documento>${DESCRIPTION}</documento>`);
      expect(text).toContain("<atendente enviou um arquivo do tipo 'audio'>");
    }
  });

  test("the same reply arriving on the watcher's route is read with the responder's settings and not paid for again", async () => {
    const convId = 2;
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_ANSWERED,
      bot: RESPONDER_BOT,
    });
    await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_ANSWERED,
      bot: WATCHER_BOT,
      messageId,
    });
    expect(providers).toEqual({ stt: 1, vision: 1, auth: 0 });
    for (const l of await readingLines(convId))
      expect(l.agentId).toBe(agentOf.get(RESPONDER_BOT) as bigint);
  });

  test("on a watched inbox, the first switched-on watcher in the order attached reads, on any watcher's route", async () => {
    const convId = 3;
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
    });
    expect(providers.stt).toBe(1);
    expect(providers.vision).toBe(1);
    for (const l of await readingLines(convId))
      expect(l.agentId).toBe(agentOf.get(SECOND_WATCHER_BOT) as bigint);
    // NOTE: Watched only, nothing remembers it: the monitoring tick reads it back over REST, where
    // the in-process overlay is what upstream Chatwoot has of the reading.
    expect(
      mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
    ).toBe(TRANSCRIPT);
  });

  test("a reader with speech-to-text and vision off reads nothing, and no other watcher reads for it", async () => {
    const convId = 4;
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_DEAF,
      bot: LATER_BOT,
    });
    expect(providers).toEqual({ stt: 0, vision: 0, auth: 0 });
    expect(await readingLines(convId)).toHaveLength(0);
    expect(
      mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
    ).toBeUndefined();
  });

  test("a template a person sent is read on arrival like a reply", async () => {
    const convId = 6;
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
      messageType: "template",
    });
    expect(providers.stt).toBe(1);
    expect(providers.vision).toBe(1);
    expect(
      mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
    ).toBe(TRANSCRIPT);
  });

  test("a template whose payload names no inbox is read through the mirrored conversation", async () => {
    const convId = 7;
    // A first delivery mirrors the conversation and its inbox.
    await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
    });
    providers.stt = 0;
    providers.vision = 0;
    clearMediaAnnotations();
    const messageId = await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
      messageType: "template",
      sparse: true,
    });
    expect(providers.stt).toBe(1);
    expect(
      mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
    ).toBe(TRANSCRIPT);
  });

  // The UAZAPI inbox creates the message first and its media job attaches the file
  // seconds later, so the first delivery that carries a voice note sent from the paired phone is a
  // `message_updated`.
  describe("a voice note attached after the message was created", () => {
    test("is read on the update that carries it, and the memory keeps its words", async () => {
      const convId = 21;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
      });
      expect(providers.stt).toBe(0);
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
      });
      expect(providers).toEqual({ stt: 1, vision: 0, auth: 0 });
      // A reply that is the voice note alone: its creation queued nothing, so the update queues the
      // reply's own append, which takes the attendance and the window like any reply.
      const queued = await queuedFor(messageId);
      expect(queued.audio).toEqual([]);
      expect(queued.reply).toHaveLength(1);
      expect(queued.reply[0]).toContain(
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      );
      // ...under the agent's own compaction setting (on by default), since this append can close the
      // attendance before it.
      const job = await suDb.schedulerJob.findFirstOrThrow({
        where: {
          tenantId,
          kind: "INGEST_MESSAGE",
          payload: { path: ["messageId"], equals: messageId },
        },
        select: { payload: true },
      });
      expect(
        (job.payload as { compactionEnabled?: boolean }).compactionEnabled,
      ).toBe(true);
    });

    test("a voice note with no file to fetch yet is remembered by its mark", async () => {
      const convId = 37;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "unfetchable-audio",
      });
      expect(providers).toEqual({ stt: 0, vision: 0, auth: 0 });
      expect((await queuedFor(messageId)).reply).toEqual([
        "<atendente enviou um arquivo do tipo 'audio'>",
      ]);
    });

    test("beside a queued caption, the words are queued apart and the caption's own append is left as it was", async () => {
      const convId = 22;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        content: "segue o áudio",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "segue o áudio",
      });
      expect(providers.stt).toBe(1);
      const queued = await queuedFor(messageId);
      expect(queued.reply).toHaveLength(1);
      expect(queued.reply[0]).toContain("segue o áudio");
      expect(queued.reply[0]).not.toContain(TRANSCRIPT);
      expect(queued.audio).toEqual([
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      ]);
    });

    test("an update before the words were written back leaves the file the creation read in the reply's append", async () => {
      const convId = 33;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "both",
        content: "o PDF e o áudio",
      });
      const reply = (await queuedFor(messageId)).reply;
      expect(reply.at(-1)).toContain(DESCRIPTION);
      // A status update that left the creation's reading behind: the fork serializes no vision meta, and
      // the audio's words are not on the wire yet.
      clearMediaAnnotations();
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "both",
        content: "o PDF e o áudio",
      });
      const after = await queuedFor(messageId);
      expect(after.reply).toEqual(reply);
      expect(after.reply.at(-1)).toContain(DESCRIPTION);
    });

    test("the update does not run the human-reply takeover again", async () => {
      const convId = 23;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        content: "já te mando o áudio",
        botHolds: true,
      });
      const afterCreation = toggles;
      // The creation is a reply, and took the conversation over.
      expect(afterCreation).toBeGreaterThan(0);
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "já te mando o áudio",
        botHolds: true,
      });
      expect(providers.stt).toBe(1);
      expect(toggles).toBe(afterCreation);
    });

    test("our own write-back, carrying the words, reads nothing again", async () => {
      const convId = 24;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
      });
      clearMediaAnnotations();
      providers.stt = 0;
      // The update's append ran; what is left to see is whether the write-back arms another.
      await suDb.schedulerJob.deleteMany({
        where: {
          tenantId,
          kind: { in: ["INGEST_MESSAGE", "INGEST_FALLBACK"] },
        },
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "transcribed-audio",
      });
      expect(providers).toEqual({ stt: 0, vision: 0, auth: 0 });
      expect(await queuedFor(messageId)).toEqual({
        reply: [],
        audio: [],
        unread: [],
      });
    });

    test("an update of a reply with no file reads nothing", async () => {
      const convId = 25;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        content: "ok",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "none",
        content: "ok",
      });
      expect(providers).toEqual({ stt: 0, vision: 0, auth: 0 });
      const queued = await queuedFor(messageId);
      expect(queued.audio).toEqual([]);
      expect(queued.unread).toEqual([]);
    });

    test("typed on the phone paired to a UAZAPI number, it is read and remembered", async () => {
      const convId = 27;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_UAZAPI,
        bot: RESPONDER_BOT,
        files: "none",
        device: true,
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_UAZAPI,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        device: true,
      });
      expect(providers.stt).toBe(1);
      const queued = await queuedFor(messageId);
      expect(queued.audio).toEqual([]);
      expect(queued.reply.at(-1)).toContain(
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      );
    });

    test("the same sender-less row on an inbox whose provider does not reserve its ids is nobody's to read", async () => {
      const convId = 28;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId: 92_028,
        event: "message_updated",
        files: "audio",
        device: true,
      });
      expect(providers.stt).toBe(0);
      expect(await rememberedText(messageId)).toEqual([]);
    });

    test("delivered before its creation, the words stay queued beside the caption's append", async () => {
      const convId = 29;
      const messageId = 92_029;
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "segue o áudio",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        files: "none",
        content: "segue o áudio",
      });
      expect(providers.stt).toBe(1);
      const queued = await queuedFor(messageId);
      expect(queued.reply.at(-1)).toContain("segue o áudio");
      expect(queued.audio).toEqual([
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      ]);
    });

    test("refused a reading, the held caption still gains the voice note's mark", async () => {
      const convId = 31;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        content: "olha o áudio",
      });
      // The conversation's media refusal mark covers the voice note.
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { mediaRefusedThroughMessageId: messageId + 10 },
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "olha o áudio",
      });
      expect(providers.stt).toBe(0);
      const queued = await queuedFor(messageId);
      expect(queued.audio).toEqual([]);
      expect(queued.unread).toEqual([
        "<atendente enviou um arquivo do tipo 'audio'>",
      ]);
    });

    test("a later delivery that could not hear the note does not replace the queued words", async () => {
      const convId = 32;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        content: "ouve isso",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "ouve isso",
      });
      // From here on the conversation refuses its media: the next update reads nothing.
      clearMediaAnnotations();
      await suDb.conversation.updateMany({
        where: { tenantId, chatwootConversationId: convId },
        data: { mediaRefusedThroughMessageId: messageId + 10 },
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        content: "ouve isso",
      });
      expect(providers.stt).toBe(1);
      const queued = await queuedFor(messageId);
      expect(queued.audio).toEqual([
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      ]);
      expect(queued.unread).toEqual([
        "<atendente enviou um arquivo do tipo 'audio'>",
      ]);
    });

    test("a file beside the late voice note is not read on the update", async () => {
      const convId = 30;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "both",
      });
      expect(providers).toEqual({ stt: 1, vision: 0, auth: 0 });
      // Not the note alone: what the creation queued of the reply is not rewritten without the file's
      // reading, and the words are queued apart.
      const queued = await queuedFor(messageId);
      expect(queued.reply).toEqual([]);
      expect(queued.audio).toEqual([
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      ]);
    });

    test("the watcher beside a responder that remembers queues the words too, so they survive the responder's arm failing", async () => {
      const convId = 34;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
      });
      // What the responder queued is gone, as when its enqueue failed after the reading.
      await suDb.schedulerJob.deleteMany({
        where: { tenantId, kind: "INGEST_MESSAGE" },
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: WATCHER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
      });
      expect(providers.stt).toBe(1);
      expect((await queuedFor(messageId)).reply.at(-1)).toContain(
        `<mensagem-de-audio>${TRANSCRIPT}</mensagem-de-audio>`,
      );
    });

    test("the update names the reply in the ledger, so the sweep can go back for the note", async () => {
      const convId = 35;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        ledger: true,
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
        ledger: true,
      });
      // ...and our write-back, which owes nothing, names nothing.
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        messageId,
        event: "message_updated",
        files: "transcribed-audio",
        ledger: true,
      });
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { tenantId, conversationId: convId },
        select: {
          event: true,
          humanReplyShape: true,
          humanReplyMessageId: true,
        },
        orderBy: { id: "asc" },
      });
      expect(rows).toEqual([
        {
          event: "message_created",
          humanReplyShape: "composer",
          humanReplyMessageId: messageId,
        },
        {
          event: "message_updated",
          humanReplyShape: "composer",
          humanReplyMessageId: messageId,
        },
        {
          event: "message_updated",
          humanReplyShape: null,
          humanReplyMessageId: null,
        },
      ]);
    });

    test("a note whose job cannot be queued leaves the delivery open for the sweep, and says so", async () => {
      const convId = 36;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_ANSWERED,
        bot: RESPONDER_BOT,
        files: "none",
        ledger: true,
      });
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
      await expect(
        deliverAttendantReply({
          convId,
          chatwootInboxId: INBOX_ANSWERED,
          bot: RESPONDER_BOT,
          messageId,
          event: "message_updated",
          files: "audio",
          ledger: true,
          base: noQueue,
        }),
      ).rejects.toThrow("voice note could not be remembered");
      expect(arms).toBeGreaterThan(1);
      const last = await suDb.chatwootWebhookDelivery.findFirstOrThrow({
        where: { tenantId, conversationId: convId, event: "message_updated" },
        select: { status: true },
      });
      expect(last.status).toBe("PROCESSING");
    });

    test("on a watched inbox, the elected watcher reads it", async () => {
      const convId = 26;
      const messageId = await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_WATCHED,
        bot: SECOND_WATCHER_BOT,
        files: "none",
      });
      await deliverAttendantReply({
        convId,
        chatwootInboxId: INBOX_WATCHED,
        bot: SECOND_WATCHER_BOT,
        messageId,
        event: "message_updated",
        files: "audio",
      });
      expect(providers.stt).toBe(1);
      expect(
        mediaAnnotationFor(tenantId, instanceId, messageId)?.transcribedText,
      ).toBe(TRANSCRIPT);
      for (const l of await readingLines(convId))
        expect(l.agentId).toBe(agentOf.get(SECOND_WATCHER_BOT) as bigint);
    });
  });

  test("the conversation's media refusal mark keeps an attendant's media unread too", async () => {
    const convId = 5;
    // A first delivery creates the mirrored row the mark lives on.
    await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
      messageId: 80_000,
    });
    providers.stt = 0;
    providers.vision = 0;
    clearMediaAnnotations();
    await suDb.conversation.updateMany({
      where: { tenantId, chatwootConversationId: convId },
      data: { mediaRefusedThroughMessageId: 80_010 },
    });
    await deliverAttendantReply({
      convId,
      chatwootInboxId: INBOX_WATCHED,
      bot: SECOND_WATCHER_BOT,
      messageId: 80_005,
    });
    expect(providers).toEqual({ stt: 0, vision: 0, auth: 0 });
  });
});
