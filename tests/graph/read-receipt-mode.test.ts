import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { ResolvedModelConfig } from "@/graph/models";
import { runAgentNudge } from "@/graph/nudge";
import { loadAgentConfig } from "@/graph/prepare";
import { runAgentTurn, runLoadedTurn } from "@/graph/runtime";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import { dispenseMessagesFromReply } from "@/modules/debounce/watermark";
import type { ReadReceiptMode } from "@/modules/read-receipt/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { outboundUrl } from "../utils/outbound";
import { guardrailModel } from "../utils/scripted-models";

// When a turn marks the customer's messages as read, by `settings.readReceipt.mode`. Every case reads
// the ORDER of what the turn asked Chatwoot, since the setting is about when and not only whether.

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
let agentId = 0n;
let whatsappInboxDbId = 0n;
let apiInboxDbId = 0n;
let credentialRef = "";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const GUARD_MODEL = "guard-model";
const say = (text: string) => new AIMessage(text);
const call = (name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: "", tool_calls: [{ id: "c1", name, args }] });
const SILENT_HANDOFF = [
  call("handoff_to_human", { reason: "x", customerMessage: "" }),
  say(""),
];
const VIOLATED = JSON.stringify({
  violated: true,
  categories: ["toxicity"],
  rationale: "r",
});

interface Scenario {
  mode?: ReadReceiptMode;
  settings?: Record<string, unknown>;
  script: AIMessage[];
  audio?: boolean;
  // The Chatwoot message page the supersede gate reads.
  page?: Array<{ id: number; content: string }>;
  messageId?: number;
  checkpointer?: MemorySaver;
  seeded?: boolean;
  markRead?: () => Promise<unknown>;
  // Whether Chatwoot answers for the conversation itself, which a proactive turn asks.
  live?: boolean;
  // The customer message a reaction lands on.
  reactsTo?: number;
  // Runs while that message is being looked up.
  onLookup?: () => Promise<unknown>;
  // Told of each pause between balloons.
  onSleep?: (ms: number) => void;
  // Runs while the transfer is being written.
  onTransfer?: () => Promise<unknown>;
  provider?: string | null;
  // A conversation on a channel that has no read receipt.
  api?: boolean;
  // The cap on the wait for the receipt.
  capMs?: number;
  // Where the calls are recorded, for a test that reads them mid-turn.
  calls?: string[];
}

const KEPT = [
  "markRead",
  "toggleTyping",
  "sendMessage",
  "sendAudioMessage",
  "sendFileAttachment",
];

// Records the outward calls in order; a read the turn did not need answers as a Chatwoot that is down.
function recorder(calls: string[], s: Scenario): ChatwootClient {
  return new Proxy({} as ChatwootClient, {
    get: (_t, name: string) => {
      if (name === "then") return undefined;
      if (name === "muted") return false;
      return async (_conversationId: number, arg: unknown) => {
        if (name === "getMessages" && s.page) {
          return {
            payload: s.page.map((m) => ({
              ...m,
              message_type: 0,
              private: false,
            })),
          };
        }
        if (name === "getConversation" && s.live) {
          return {
            id: _conversationId,
            status: "pending",
            labels: [],
            meta: { assignee: null },
          };
        }
        if (name === "getConversationLabels" && s.live) return [];
        if (name === "getLatestIncomingMessage" && s.reactsTo) {
          await s.onLookup?.();
          return { id: s.reactsTo, isReaction: false };
        }
        if (name === "addMessageReaction") {
          calls.push(`react ${arg}`);
          return {};
        }
        if (name === "toggleTyping") {
          calls.push(arg ? "typing" : "typing off");
          return {};
        }
        if (name === "markRead") {
          calls.push(`read ${(arg as number[]).join(",")}`);
          return s.markRead ? await s.markRead() : {};
        }
        if (KEPT.includes(name)) {
          calls.push(name === "sendMessage" ? `send ${arg}` : name);
          return {};
        }
        if (
          ["sendPrivateNote", "toggleStatus", "assignToTeam"].includes(name)
        ) {
          if (name === "toggleStatus") await s.onTransfer?.();
          return {};
        }
        throw new Error("the stub has no answer for this read");
      };
    },
  });
}

const settingsOf = (s: Scenario) => ({
  split: { enabled: true },
  ...(s.mode ? { readReceipt: { mode: s.mode } } : {}),
  ...s.settings,
});

async function prepare(convId: number, s: Scenario) {
  await suDb.agent.update({
    where: { id: agentId },
    data: { settings: settingsOf(s) as object },
  });
  await suDb.inbox.update({
    where: { id: whatsappInboxDbId },
    data: { provider: s.provider === undefined ? "baileys" : s.provider },
  });
  if (s.seeded) return;
  await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      inboxId: s.api ? apiInboxDbId : whatsappInboxDbId,
      status: "pending",
      threadId: `${tenantId}:${instanceId}:${convId}`,
      lastEventAt: new Date(),
      lastInboundAt: new Date(),
    },
  });
}

function depsOf(calls: string[], s: Scenario) {
  let round = 0;
  const main = {
    invoke: async () =>
      s.script[Math.min(round++, s.script.length - 1)] as AIMessage,
    bindTools() {
      return this;
    },
  } as unknown as BaseChatModel;
  return {
    makeModel: (cfg: ResolvedModelConfig): BaseChatModel =>
      cfg.model === GUARD_MODEL
        ? guardrailModel(async () => ({ content: VIOLATED }))
        : main,
    makeClient: async () => recorder(calls, s),
    checkpointer: s.checkpointer ?? new MemorySaver(),
    sleep: async (ms: number) => s.onSleep?.(ms),
    ...(s.capMs === undefined ? {} : { readBeforeReplyMs: s.capMs }),
    ttsFetch: (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      })) as unknown as typeof fetch,
    imageDeps: {
      assertSafe: async (url: string) => new URL(url),
      fetchImpl: (async () =>
        new Response(PNG, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })) as unknown as typeof fetch,
    },
  };
}

async function direct(convId: number, s: Scenario) {
  await prepare(convId, s);
  const calls = s.calls ?? [];
  const messageId = s.messageId ?? 1;
  const event: NormalizedChatwootEvent = {
    event: "message_created",
    conversationId: convId,
    inboxId: 17,
    status: "pending",
    assigneeType: null,
    assigneeId: null,
    assigneeName: null,
    contactInboxId: null,
    message: {
      id: messageId,
      content: s.audio ? "" : `mensagem ${messageId}`,
      messageType: "incoming",
      private: false,
      ...(s.audio
        ? {
            attachments: [
              {
                id: 5,
                fileType: "audio",
                dataUrl: "https://chat.example.com/voice.ogg",
                transcribedText: "oi",
              },
            ],
          }
        : {}),
    },
  };
  const outcome = await runAgentTurn({
    tenantId,
    instanceId,
    agentBotId: 9,
    event,
    base: appDb,
    deps: depsOf(calls, s),
  });
  return { outcome, calls };
}

const guardrails = (side: "input" | "output", action: string) => ({
  guardrails: {
    enabled: true,
    provider: "openai",
    model: GUARD_MODEL,
    credentialRef,
    input: { enabled: false },
    output: { enabled: false },
    [side]: {
      enabled: true,
      action,
      templateMessage: "Não posso falar disso.",
      handoffMessage: "",
      checks: { toxicity: true },
    },
  },
});

describe.skipIf(!dbUp)("when the turn marks the messages as read", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "RM", slug: `rm-${process.pid}` },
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
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "Você é uma secretária prestativa.",
        modelConfig: {
          provider: "openai",
          model: "gpt-5.4-mini",
          credentialRef: `vault:${llmKey.id}`,
        },
        settings: { split: { enabled: false } },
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
        webhookRouteTokenHash: `rm-route-${process.pid}`,
        name: "Atendente",
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 7,
        name: "Suporte",
        agentId: agent.id,
      },
    });
    credentialRef = `vault:${llmKey.id}`;
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 17,
        name: "WhatsApp",
        agentId: agent.id,
        channelType: "Channel::Whatsapp",
      },
      select: { id: true },
    });
    whatsappInboxDbId = inbox.id;
    const api = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 27,
        name: "API",
        agentId: agent.id,
        channelType: "Channel::Api",
      },
      select: { id: true },
    });
    apiInboxDbId = api.id;
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "execution_logs",
        "llm_usage",
        "agent_threads",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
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

  const answered = (calls: string[]) => calls.filter((c) => c !== "typing off");

  test("starts typing: the read, then the indicator, then the reply, once per turn", async () => {
    const { outcome, calls } = await direct(100, {
      mode: "on_typing",
      script: [say("Um.\n\nDois.")],
    });
    expect(outcome).toBe("posted");
    expect(answered(calls)).toEqual([
      "read 1",
      "typing",
      "send Um.",
      "typing",
      "send Dois.",
    ]);
  });

  test("starts typing, with the split off: the read, then the message", async () => {
    const { calls } = await direct(101, {
      mode: "on_typing",
      settings: { split: { enabled: false } },
      script: [say("Um.")],
    });
    expect(calls).toEqual(["read 1", "send Um."]);
  });

  test("starts typing, with an audio reply: the read, then the voice note", async () => {
    const { calls } = await direct(102, {
      mode: "on_typing",
      audio: true,
      settings: { tts: { mode: "mirror", provider: "openai", credentialRef } },
      script: [say("Um.")],
    });
    expect(calls).toEqual(["read 1", "sendAudioMessage"]);
  });

  test("starts typing, with only a file: the read, then the file", async () => {
    const { calls } = await direct(103, {
      mode: "on_typing",
      settings: { sendImage: { allowedHosts: ["cdn.example.com"] } },
      script: [
        call("send_image", { url: "https://cdn.example.com/a.png" }),
        say(""),
      ],
    });
    expect(calls).toEqual(["read 1", "sendFileAttachment"]);
  });

  test("starts typing: the closing line of a transfer is an answer", async () => {
    const { calls } = await direct(104, {
      mode: "on_typing",
      script: [
        call("handoff_to_human", {
          reason: "x",
          customerMessage: "Já chamo alguém.",
        }),
        say(""),
      ],
    });
    expect(answered(calls)).toEqual([
      "read 1",
      "typing",
      "send Já chamo alguém.",
    ]);
  });

  test("starts typing: the guardrail's own text is an answer", async () => {
    const { calls } = await direct(105, {
      mode: "on_typing",
      settings: guardrails("input", "template"),
      script: [say("nunca")],
    });
    expect(calls).toEqual(["read 1", "send Não posso falar disso."]);
  });

  describe("starts typing: a turn that says nothing leaves the messages unread", () => {
    const silent: Array<[string, () => Scenario]> = [
      ["a silent transfer by the tool", () => ({ script: SILENT_HANDOFF })],
      [
        "a silent transfer by the input guardrail",
        () => ({
          settings: guardrails("input", "handoff"),
          script: [say("nunca")],
        }),
      ],
      [
        "a silent transfer by the output guardrail",
        () => ({
          settings: guardrails("output", "handoff"),
          script: [say("ruim")],
        }),
      ],
      [
        "a reply the output guardrail removed",
        () => ({
          settings: guardrails("output", "silent"),
          script: [say("ruim")],
        }),
      ],
      [
        "a declared silence",
        () => ({
          script: [call("skip_reply", { reason: "acknowledged" }), say("")],
        }),
      ],
    ];
    test.each(silent)("%s", async (name, scenario) => {
      const convId = 200 + silent.findIndex(([n]) => n === name);
      const { calls } = await direct(convId, {
        ...scenario(),
        mode: "on_typing",
      });
      expect(calls).toEqual([]);
      // The same turn under the default reads them, so the silence above is the setting's.
      const today = await direct(convId + 50, scenario());
      expect(today.calls).toEqual(["read 1"]);
    });
  });

  test("starts typing: a flush marks its whole burst", async () => {
    const s: Scenario = { mode: "on_typing", script: [say("Um.")] };
    await prepare(300, s);
    const threadId = `${tenantId}:${instanceId}:300`;
    const loaded = await runScopedOn(
      appDb,
      { tenantId, userId: null, role: "TENANT_ADMIN" } as TenantContext,
      (db) =>
        loadAgentConfig(db, {
          tenantId,
          instanceId,
          conversationId: 300,
          agentId,
          threadId,
        }),
    );
    if (!loaded) throw new Error("agent config did not load");
    const calls: string[] = [];
    await runLoadedTurn({
      stillWanted: null,
      loaded,
      authContext: null,
      tenantId,
      instanceId,
      conversationId: 300,
      agentBotId: 9,
      threadId,
      text: "a\nb\nc",
      messageId: 13,
      readMessageIds: [11, 12, 13],
      inputMessageIds: [11, 12, 13],
      base: appDb,
      deps: depsOf(calls, s),
      claimReply: null,
    });
    expect(answered(calls)).toEqual(["read 11,12,13", "typing", "send Um."]);
  });

  // Without grouping each message runs its own turn, and the one a newer message supersedes says
  // nothing: the reply that answers both marks both.
  test.each([true, false])(
    "starts typing: the reply marks the earlier message it also answers (split %s)",
    async (split) => {
      const convId = split ? 310 : 311;
      const checkpointer = new MemorySaver();
      const settings = { split: { enabled: split } };
      const page = [
        { id: 21, content: "mensagem 21" },
        { id: 22, content: "mensagem 22" },
      ];
      const first = await direct(convId, {
        mode: "on_typing",
        settings,
        script: [say("Cedo demais.")],
        messageId: 21,
        page,
        checkpointer,
      });
      expect(first).toEqual({ outcome: "superseded", calls: [] });
      const second = await direct(convId, {
        mode: "on_typing",
        settings,
        script: [say("Um.")],
        messageId: 22,
        page,
        checkpointer,
        seeded: true,
      });
      expect(answered(second.calls)).toEqual(
        split
          ? ["read 21,22", "typing", "send Um."]
          : ["read 21,22", "send Um."],
      );
      // A message an earlier reply already answered is not marked again.
      const third = await direct(convId, {
        mode: "on_typing",
        settings,
        script: [say("Dois.")],
        messageId: 23,
        page: [...page, { id: 23, content: "mensagem 23" }],
        checkpointer,
        seeded: true,
      });
      expect(answered(third.calls)[0]).toBe("read 23");
    },
  );

  // The slow-tool acknowledgement types right after itself, ahead of the reply's own indicator, and the
  // turn can still end in a transfer with no line: the customer was answered all the same.
  test("starts typing: a slow tool's acknowledgement comes after the read, and the reply marks nothing again", async () => {
    const def = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "consulta_lenta",
        label: "Consulta lenta",
        method: "GET",
        urlTemplate: outboundUrl("/v1/slow"),
        allowedHosts: [new URL(outboundUrl()).hostname],
        ackEnabled: true,
        ackMessage: "Só um momento!",
      },
    });
    const selection = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "HTTP",
        toolDefinitionId: def.id,
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const slow = call("consulta_lenta", { __wait_message: "Só um momento!" });
    try {
      const reply = await direct(340, {
        mode: "on_typing",
        script: [slow, say("Um.")],
      });
      expect(answered(reply.calls)).toEqual([
        "read 1",
        "send Só um momento!",
        "typing",
        "typing",
        "send Um.",
      ]);
      // Two slow tools in one step run at once, and neither speaks ahead of the receipt.
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const both: string[] = [];
      const turn = direct(345, {
        mode: "on_typing",
        script: [
          new AIMessage({
            content: "",
            tool_calls: ["a", "b"].map((id) => ({
              id,
              name: "consulta_lenta",
              args: { __wait_message: `Aviso ${id}` },
            })),
          }),
          say("Um."),
        ],
        calls: both,
        capMs: 60_000,
        markRead: () => {
          asked.resolve();
          return answer.promise;
        },
      });
      await asked.promise;
      for (let i = 0; i < 20; i++) await appDb.$queryRaw`SELECT 1`;
      expect(both).toEqual(["read 1"]);
      answer.resolve();
      await turn;
      expect(both.filter((c) => c.startsWith("read"))).toEqual(["read 1"]);
      expect(both).toContain("send Aviso a");
      expect(both).toContain("send Aviso b");
      const off = await direct(341, {
        mode: "on_typing",
        script: [slow, say("Um.")],
        markRead: () =>
          suDb.agent.update({
            where: { id: agentId },
            data: { enabled: false },
          }),
      });
      expect(off.calls).toEqual(["read 1"]);
      await suDb.agent.update({
        where: { id: agentId },
        data: { enabled: true },
      });
      const never = await direct(342, {
        mode: "never",
        provider: "whatsapp_cloud",
        script: [slow, say("Um.")],
      });
      expect(never.calls).toEqual(["send Só um momento!", "send Um."]);
      // A proactive turn acknowledges the same way, on a client of its own.
      const proactive = async (convId: number, provider: string) => {
        const s: Scenario = {
          mode: "never",
          provider,
          live: true,
          script: [slow, say("Um.")],
        };
        await prepare(convId, s);
        const calls: string[] = [];
        await runAgentNudge({
          ifNotOurs: "note",
          tenantId,
          threadId: `${tenantId}:${instanceId}:${convId}`,
          nudge: { source: "followup", kind: "inactivity", step: 1 },
          base: appDb,
          deps: depsOf(calls, s),
        });
        return calls;
      };
      expect(await proactive(343, "whatsapp_cloud")).toEqual([
        "send Só um momento!",
        "send Um.",
      ]);
      expect(await proactive(344, "baileys")).toEqual([
        "send Só um momento!",
        "typing",
        "send Um.",
      ]);
    } finally {
      globalThis.fetch = realFetch;
      await suDb.agent.update({
        where: { id: agentId },
        data: { enabled: true },
      });
      await suDb.agentToolSelection.delete({ where: { id: selection.id } });
      await suDb.toolDefinition.delete({ where: { id: def.id } });
    }
  });

  // A reaction can be the whole answer, so it is the first thing the customer sees of it.
  test("an emoji reaction comes after the read in starts typing, and marks nothing in never", async () => {
    const react = call("react_to_message", { emoji: "👍" });
    const alone = [
      react,
      call("skip_reply", { reason: "acknowledged" }),
      say(""),
    ];
    const run = async (convId: number, s: Partial<Scenario>) =>
      answered(
        (await direct(convId, { reactsTo: 1, script: alone, ...s })).calls,
      );
    expect(await run(350, { mode: "on_typing" })).toEqual([
      "read 1",
      "react 1",
    ]);
    expect(
      await run(351, { mode: "on_typing", script: [react, say("Um.")] }),
    ).toEqual(["read 1", "react 1", "typing", "send Um."]);
    expect(await run(352, { mode: "never" })).toEqual(["react 1"]);
    expect(await run(353, {})).toEqual(["read 1", "react 1"]);
    // Nothing to react to, so nothing was answered.
    expect(await run(354, { mode: "on_typing", reactsTo: undefined })).toEqual(
      [],
    );
    const switchOff = () =>
      suDb.agent.update({ where: { id: agentId }, data: { enabled: false } });
    const switchOn = () =>
      suDb.agent.update({ where: { id: agentId }, data: { enabled: true } });
    try {
      // Switched off during the receipt, then during the lookup before it.
      expect(
        await run(355, { mode: "on_typing", markRead: switchOff }),
      ).toEqual(["read 1"]);
      await switchOn();
      expect(
        await run(356, { mode: "on_typing", onLookup: switchOff }),
      ).toEqual([]);
    } finally {
      await switchOn();
    }
  });

  test("starts typing: a Chatwoot that refuses the receipt still delivers the reply", async () => {
    const { outcome, calls } = await direct(320, {
      mode: "on_typing",
      script: [say("Um.")],
      markRead: async () => {
        throw new Error("404");
      },
    });
    expect(outcome).toBe("posted");
    expect(answered(calls)).toEqual(["read 1", "typing", "send Um."]);
  });

  test("starts typing: the reply waits for the receipt, and not forever", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    await prepare(321, { mode: "on_typing", script: [] });
    const calls: string[] = [];
    const turn = direct(321, {
      mode: "on_typing",
      script: [say("Um.")],
      seeded: true,
      calls,
      capMs: 60_000,
      markRead: () => {
        asked.resolve();
        return answer.promise;
      },
    });
    await asked.promise;
    // Far more round trips than the reply is away from its next step.
    for (let i = 0; i < 20; i++) await appDb.$queryRaw`SELECT 1`;
    expect(calls).toEqual(["read 1"]);
    answer.resolve();
    await turn;
    expect(answered(calls)).toEqual(["read 1", "typing", "send Um."]);
    const hung = await direct(322, {
      mode: "on_typing",
      script: [say("Um.")],
      markRead: () => new Promise(() => {}),
      capMs: 1,
    });
    expect(hung.outcome).toBe("posted");
  });

  // The gate that saw a person take the conversation silences the burst while the transfer is being
  // written, so the closing line leaves on the claim that overturns that silence.
  test("starts typing: a closing line sent past the silence its own transfer caused is after the read", async () => {
    const { calls } = await direct(323, {
      mode: "on_typing",
      script: [
        call("handoff_to_human", { reason: "x", customerMessage: "Já vai." }),
        say(""),
      ],
      onTransfer: async () => {
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: 323 },
          select: { id: true },
        });
        await dispenseMessagesFromReply({
          tenantId,
          conversationDbId: conv.id,
          messageIds: [1],
          base: appDb,
        });
      },
    });
    expect(answered(calls)).toEqual(["read 1", "typing", "send Já vai."]);
  });

  test("starts typing: a channel that is not WhatsApp gets the reply and no receipt", async () => {
    const { calls } = await direct(324, {
      mode: "on_typing",
      api: true,
      script: [say("Um.")],
    });
    expect(answered(calls)).toEqual(["typing", "send Um."]);
  });

  // The operator turning the agent off while Chatwoot answers the receipt stops the reply.
  test.each([true, false])(
    "starts typing: an agent switched off during the receipt says nothing (split %s)",
    async (split) => {
      const convId = split ? 330 : 331;
      try {
        const { calls } = await direct(convId, {
          mode: "on_typing",
          settings: { split: { enabled: split } },
          script: [say("Um.")],
          markRead: () =>
            suDb.agent.update({
              where: { id: agentId },
              data: { enabled: false },
            }),
        });
        expect(calls).toEqual(["read 1"]);
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { enabled: true },
        });
      }
    },
  );

  test("never: no turn marks anything, whether it answers or not", async () => {
    const reply = await direct(400, { mode: "never", script: [say("Um.")] });
    expect(reply.outcome).toBe("posted");
    const line = await direct(401, {
      mode: "never",
      script: [
        call("handoff_to_human", { reason: "x", customerMessage: "Já vai." }),
        say(""),
      ],
    });
    const silent = await direct(402, {
      mode: "never",
      script: SILENT_HANDOFF,
    });
    const all = [...reply.calls, ...line.calls, ...silent.calls];
    expect(all).toContain("send Um.");
    expect(all).toContain("send Já vai.");
    expect(all.filter((c) => c.startsWith("read"))).toEqual([]);
  });

  // On the Cloud API the indicator is itself a receipt, so `never` keeps the balloons and their pause and
  // shows no typing. A provider the mirror has not named yet is treated the same.
  test("never: no typing indicator where it would mark the messages as read", async () => {
    const script = [say("Um.\n\nDois.")];
    const typed = ["typing", "send Um.", "typing", "send Dois."];
    const quiet = ["send Um.", "send Dois."];
    const cases: Array<[Scenario, string[]]> = [
      [{ mode: "never", provider: "whatsapp_cloud", script }, quiet],
      [{ mode: "never", provider: null, script }, quiet],
      [{ mode: "never", provider: "baileys", script }, typed],
      [{ mode: "never", api: true, script }, typed],
      [
        { mode: "on_typing", provider: "whatsapp_cloud", script },
        ["read 1", ...typed],
      ],
      [{ provider: "whatsapp_cloud", script }, ["read 1", ...typed]],
    ];
    for (const [i, [scenario, expected]] of cases.entries()) {
      const slept: number[] = [];
      const { calls } = await direct(430 + i, {
        ...scenario,
        onSleep: (ms) => slept.push(ms),
      });
      expect([i, answered(calls)]).toEqual([i, expected]);
      expect(calls.includes("typing off")).toBe(expected.includes("typing"));
      expect(slept.filter((ms) => ms > 0)).toHaveLength(2);
    }
  });

  test("nothing saved, or the default saved: read as the turn starts, silent or not", async () => {
    for (const [i, mode] of ([undefined, "on_read"] as const).entries()) {
      const reply = await direct(410 + i, { mode, script: [say("Um.")] });
      expect(answered(reply.calls)).toEqual(["read 1", "typing", "send Um."]);
      const silent = await direct(420 + i, { mode, script: SILENT_HANDOFF });
      expect(silent.calls).toEqual(["read 1"]);
    }
  });
});
