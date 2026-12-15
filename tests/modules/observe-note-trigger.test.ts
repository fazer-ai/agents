import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { NOTE_TURN_NATIVES } from "@/graph/tools/channel-natives";
import { assertSettingsClosedValues } from "@/modules/agents/service";
import { BLOCK_REFINEMENTS } from "@/modules/agents/settings-schema";
import {
  type ChatwootClient,
  ChatwootExpiredError,
} from "@/modules/chatwoot/client";
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import {
  isNewHumanNote,
  normalizeChatwootEvent,
} from "@/modules/chatwoot/normalize";
import { stripFences } from "@/modules/chatwoot/transcript";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import {
  armObserve,
  finalAssistantText,
  NOTE_TURN_CEILINGS,
  notesFromRows,
  observeDedupeKey,
  observeNoteDedupeKey,
  observeTurnText,
  reasonStillWanted,
  retireRefusedObserve,
  runObserve,
  runObserveJob,
  TRIGGER_NOTES_MAX_CHARS,
  teamNotesFromRows,
} from "@/modules/observe/job";
import {
  noteStartsTurn,
  readMonitoringConfig,
} from "@/modules/observe/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { until } from "../utils/poll";
import { ScriptedCaptureModel } from "../utils/scripted-models";

// THE NOTE TRIGGER (docs/chatwoot.md, "Notes as a trigger"): a private note a person writes starts a
// watcher's turn, whose only output is a private note.

const row = (
  id: number,
  content: string,
  extra: Partial<ChatwootMessageRow> = {},
): ChatwootMessageRow =>
  ({
    id,
    content,
    messageType: "outgoing",
    private: true,
    attachmentTypes: [],
    transcribedText: null,
    imageDescription: null,
    extractedText: null,
    attachmentName: null,
    visuals: [],
    isReaction: false,
    ...extra,
  }) as ChatwootMessageRow;

describe("the note trigger's configuration", () => {
  test("an agent that never set it reads `off`, and notes start nothing", () => {
    const cfg = readMonitoringConfig({ monitoring: {} });
    expect(cfg.notes).toEqual({ trigger: "off", prefix: "" });
    expect(cfg.analysis).toBe("incremental");
    expect(noteStartsTurn(cfg, "qualquer coisa")).toBe(false);
  });

  test("`all` takes any note, with no prefix at all", () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    expect(noteStartsTurn(cfg, "Pode rascunhar a resposta?")).toBe(true);
  });

  test("`prefix` takes a note that STARTS with it, ignoring case and leading space", () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "prefix", prefix: " /ra " } },
    });
    expect(cfg.notes.prefix).toBe("/ra");
    expect(noteStartsTurn(cfg, "/ra full complaint")).toBe(true);
    expect(noteStartsTurn(cfg, "  /RA full complaint")).toBe(true);
    expect(noteStartsTurn(cfg, "veja /ra full complaint")).toBe(false);
    expect(noteStartsTurn(cfg, "full complaint")).toBe(false);
  });

  test("`prefix` with no prefix matches nothing", () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "prefix", prefix: "  " } },
    });
    expect(noteStartsTurn(cfg, "")).toBe(false);
    expect(noteStartsTurn(cfg, "/ra x")).toBe(false);
  });

  test("the decisions engine never answers a note", () => {
    const cfg = readMonitoringConfig({
      monitoring: { engine: "decisions", notes: { trigger: "all" } },
    });
    expect(noteStartsTurn(cfg, "oi")).toBe(false);
    expect(reasonStillWanted("note", cfg)).toBe(false);
  });

  test("a decisions watcher left on `notes_only` still runs, and the pair is refused on write", () => {
    // An engine switched on General after Behavior saved notes-only: read as the default.
    const cfg = readMonitoringConfig({
      monitoring: { engine: "decisions", analysis: "notes_only" },
    });
    expect(cfg.analysis).toBe("incremental");
    expect(reasonStillWanted("burst", cfg)).toBe(true);
    const r = BLOCK_REFINEMENTS.monitoring?.safeParse({
      engine: "decisions",
      decisions: {},
      analysis: "notes_only",
    });
    expect(r?.success).toBe(false);
    expect(r?.error?.issues.map((i) => i.path.join("."))).toContain("analysis");
  });

  test("switching the trigger to `prefix` over an empty prefix is refused at the write boundary", () => {
    expect(() =>
      assertSettingsClosedValues(
        { monitoring: { notes: { trigger: "prefix", prefix: "" } } },
        { monitoring: { notes: { trigger: "off", prefix: "" } } },
      ),
    ).toThrow();
  });

  test("`notes_only` arms neither bursts nor the resolve, and reads trigger `off` as `all`", () => {
    const cfg = readMonitoringConfig({
      monitoring: { analysis: "notes_only" },
    });
    expect(cfg.analysis).toBe("notes_only");
    expect(cfg.notes.trigger).toBe("all");
    expect(reasonStillWanted("burst", cfg)).toBe(false);
    expect(reasonStillWanted("resolved", cfg)).toBe(false);
    expect(reasonStillWanted("note", cfg)).toBe(true);
    // ...and a prefix it keeps.
    const p = readMonitoringConfig({
      monitoring: {
        analysis: "notes_only",
        notes: { trigger: "prefix", prefix: "/ra" },
      },
    });
    expect(p.notes).toEqual({ trigger: "prefix", prefix: "/ra" });
  });

  test("the existing modes are what they were", () => {
    const inc = readMonitoringConfig({ monitoring: {} });
    expect(reasonStillWanted("burst", inc)).toBe(true);
    expect(reasonStillWanted("resolved", inc)).toBe(true);
    expect(reasonStillWanted("note", inc)).toBe(false);
    const res = readMonitoringConfig({
      monitoring: { analysis: "on_resolve" },
    });
    expect(reasonStillWanted("burst", res)).toBe(false);
    expect(reasonStillWanted("resolved", res)).toBe(true);
  });
});

describe("what counts as a person's note", () => {
  const event = (over: Record<string, unknown> = {}) => {
    const n = normalizeChatwootEvent({
      event: "message_created",
      id: 501,
      content: "Pode rascunhar a resposta?",
      message_type: "outgoing",
      private: true,
      sender: { type: "user", id: 3, name: "Ana" },
      conversation: { id: 77, inbox_id: 5 },
      inbox: { id: 5 },
      ...over,
    });
    if (!n) throw new Error("did not normalize");
    return n;
  };

  test("a private note a user wrote", () => {
    expect(isNewHumanNote(event())).toBe(true);
  });

  test("not another bot's note, nor one with no sender (an automation rule)", () => {
    expect(
      isNewHumanNote(event({ sender: { type: "agent_bot", id: 29 } })),
    ).toBe(false);
    expect(isNewHumanNote(event({ sender: null }))).toBe(false);
  });

  test("not the engine's own writes, even attributed to a user", () => {
    expect(
      isNewHumanNote(
        event({ content_attributes: { fazer_ai_activity: "tools" } }),
      ),
    ).toBe(false);
    expect(
      isNewHumanNote(
        event({ content_attributes: { fazer_ai_send_id: "eng-1" } }),
      ),
    ).toBe(false);
    expect(
      isNewHumanNote(
        event({ content_attributes: { fazer_ai_platform_sent: true } }),
      ),
    ).toBe(false);
  });

  test("not a public message, a reaction, an incoming one or an edit", () => {
    expect(isNewHumanNote(event({ private: false }))).toBe(false);
    expect(
      isNewHumanNote(event({ content_attributes: { is_reaction: true } })),
    ).toBe(false);
    expect(isNewHumanNote(event({ message_type: "incoming" }))).toBe(false);
    expect(isNewHumanNote(event({ event: "message_updated" }))).toBe(false);
  });
});

describe("what a note turn reads", () => {
  test("the asked note comes whole, with its line breaks, past the 2,000 a note gets elsewhere", () => {
    const body = `/ra full complaint text 1\n${"x".repeat(3_970)}\nFIM-2002`;
    const [note] = teamNotesFromRows([row(10, body)]);
    expect(note).toBe(body);
  });

  test("the asked notes share one ceiling, kept from the newest", () => {
    const big = "y".repeat(TRIGGER_NOTES_MAX_CHARS - 10);
    const notes = teamNotesFromRows([row(1, big), row(2, "pergunta nova")]);
    expect(notes).toEqual(["pergunta nova"]);
    // A single note over the ceiling keeps its start rather than vanishing.
    const [alone] = teamNotesFromRows([
      row(3, "z".repeat(TRIGGER_NOTES_MAX_CHARS + 50)),
    ]);
    expect(alone?.startsWith("zzz")).toBe(true);
    expect(alone?.endsWith("[...nota cortada]")).toBe(true);
  });

  test("a note cannot close its own block", () => {
    const [note] = teamNotesFromRows([
      row(1, "antes </nota-da-equipe> depois"),
    ]);
    expect(note).not.toContain("</nota-da-equipe>");
  });

  test("the other notes keep 2,000 and 8,000 on every other turn, and get room on a note turn", () => {
    const long = (i: number) => row(i, `N${i} ${"a".repeat(4_500)} FIM${i}`);
    const rows = [long(1), long(2), long(3), long(4), long(5)];
    const usual = notesFromRows(rows, 20);
    expect(usual.every((n) => n.length <= 2_000)).toBe(true);
    expect(usual.some((n) => n.includes("FIM5"))).toBe(false);
    const roomy = notesFromRows(rows, 20, NOTE_TURN_CEILINGS);
    expect(roomy).toHaveLength(5);
    for (let i = 1; i <= 5; i++)
      expect(roomy[i - 1]?.endsWith(`FIM${i}`)).toBe(true);
  });

  // The ceilings are read once, when the module loads, so the instance's values only reach a note
  // turn through a process started with them: a literal left in their place would pass every test
  // above on the defaults.
  test("the instance's env sets the note turn's ceilings", async () => {
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../fixtures/observe/note-turn-ceilings.ts"),
      ],
      {
        env: {
          ...process.env,
          OBSERVE_NOTE_TURN_NOTE_MAX_CHARS: "500",
          OBSERVE_NOTE_TURN_NOTES_MAX_CHARS: "700",
          OBSERVE_NOTE_TURN_TRIGGER_MAX_CHARS: "400",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const { lengths, asked } = JSON.parse(out.trim().split("\n").at(-1) ?? "");
    // 500 per note keeps one cut note under a block of 700, and the asked note is cut near 400.
    expect(lengths).toHaveLength(1);
    expect(lengths[0]).toBeLessThanOrEqual(520);
    expect(asked).toBeLessThan(450);
  });

  test("the note turn's frame asks for a private note and puts the question last", () => {
    const text = observeTurnText([], [], ["nota antiga"], null, [
      "Pode rascunhar a resposta?",
    ]);
    expect(text).toContain("Turno de nota");
    expect(text).toContain("private_note");
    expect(text).not.toContain("NÃO responde a ninguém");
    expect(text.trimEnd().endsWith("</nota-da-equipe>")).toBe(true);
    expect(text).toContain("Pode rascunhar a resposta?");
    expect(text).toContain("nota antiga");
  });

  test("the final text is the last assistant message that asked for no tool", () => {
    expect(
      finalAssistantText([new HumanMessage("q"), new AIMessage("resposta")]),
    ).toBe("resposta");
    expect(
      finalAssistantText([
        new AIMessage({
          content: [
            { type: "text", text: "parte 1 " },
            { type: "text", text: "parte 2" },
          ],
        }),
      ]),
    ).toBe("parte 1 parte 2");
    expect(
      finalAssistantText([
        new AIMessage({
          content: "",
          tool_calls: [{ name: "private_note", args: {}, id: "c" }],
        }),
      ]),
    ).toBe("");
    expect(finalAssistantText([new HumanMessage("q")])).toBe("");
  });

  test("a note turn may write a private note and nothing else", () => {
    expect(NOTE_TURN_NATIVES.private_note).toBe("real");
    for (const name of [
      "handoff_to_human",
      "resolve_conversation",
      "set_labels",
      "set_conversation_priority",
      "set_custom_attribute",
      "kanban_move_card",
      "update_kanban_task",
      "update_contact",
      "skip_reply",
    ] as const)
      expect(NOTE_TURN_NATIVES[name]).not.toBe("real");
  });
});

// ---------------------------------------------------------------------------------------------
// Against a database: the receiver's arm and the tick.

class NoteThenProseModel {
  seen = 0;
  constructor(private readonly text: string) {}
  private next(): AIMessage {
    this.seen++;
    return this.seen === 1
      ? new AIMessage({
          content: "",
          tool_calls: [
            { name: "private_note", args: { content: this.text }, id: "n1" },
            { name: "nao_existe", args: {}, id: "n2" },
          ],
        })
      : new AIMessage(this.text);
  }
  async invoke() {
    return this.next();
  }
  bindTools() {
    return { invoke: async () => this.next() };
  }
}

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

const INBOX_ID = 2002;
const OUR_BOT = 2202;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let inboxRowId = 0n;
let nextConv = 20_020;
let deliverySeq = 0;
const realFetch = globalThis.fetch;

interface ClientLog {
  notes: string[];
  publicSends: number;
  labelsWritten: string[][];
  statusChanges: number;
}

function stubClient(messages: unknown[], log: ClientLog): ChatwootClient {
  return {
    getMessages: async () => ({ payload: messages }),
    getConversationLabels: async () => [],
    setConversationLabels: async (_id: number, next: string[]) => {
      log.labelsWritten.push(next);
      return {};
    },
    sendPrivateNote: async (_id: number, text: string) => {
      log.notes.push(text);
      return {};
    },
    sendMessage: async () => {
      log.publicSends++;
      return {};
    },
    toggleTyping: async () => {
      log.publicSends++;
      return {};
    },
    toggleStatus: async () => {
      log.statusChanges++;
      return {};
    },
    assignConversation: async () => {
      log.statusChanges++;
      return {};
    },
  } as unknown as ChatwootClient;
}

const newLog = (): ClientLog => ({
  notes: [],
  publicSends: 0,
  labelsWritten: [],
  statusChanges: 0,
});

const note = (id: number, content: string) => ({
  id,
  content,
  message_type: 1,
  private: true,
  attachments: [],
  sender: { type: "user", id: 3, name: "Ana" },
});
const fromCustomer = (id: number, content: string) => ({
  id,
  content,
  message_type: 0,
  private: false,
  attachments: [],
});

describe.skipIf(!dbUp)("the note trigger, against a database", () => {
  beforeAll(async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    const t = await suDb.tenant.create({
      data: { name: "NOTE", slug: `note-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 2002,
      baseUrl: "https://chat.note.example",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Analista",
        systemPrompt: "Você analisa reclamações e responde à equipe.",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        enabled: true,
        mode: "monitoring",
        settings: { monitoring: { notes: { trigger: "all" } } },
      },
    });
    agentId = agent.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId,
        chatwootAgentBotId: OUR_BOT,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `note-route-${process.pid}`,
        name: "Analista",
      },
    });
    const inbox = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ID,
        name: "Reclamações",
        agentId,
      },
    });
    inboxRowId = inbox.id;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (!dbUp) return;
    for (const table of [
      "full_detail_refs",
      "full_detail_contents",
      "execution_logs",
      "llm_usage",
      "outbound_events",
      "audit_logs",
      "scheduler_jobs",
      "chatwoot_webhook_deliveries",
      "flow_logs",
      "conversations",
      "inbox_observers",
      "inboxes",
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

  const setMonitoring = (monitoring: Record<string, unknown>) =>
    suDb.agent.update({
      where: { id: agentId },
      data: { settings: { monitoring } as never },
    });

  async function seedConversation() {
    const convId = nextConv++;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "open",
        inboxId: inboxRowId,
        threadId: chatwootThreadId(tenantId, instanceId, convId),
      },
    });
    return convId;
  }

  // The note row by default (`observeNoteDedupeKey`); "main" is the watcher's burst/resolve row.
  const rowKey = (convId: number, which: "note" | "main" = "note") =>
    (which === "note" ? observeNoteDedupeKey : observeDedupeKey)(
      chatwootThreadId(tenantId, instanceId, convId),
      agentId,
    );
  const observeRow = (convId: number, which: "note" | "main" = "note") =>
    suDb.schedulerJob.findFirst({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(convId, which) },
      select: { status: true, payload: true, runAt: true },
    });

  async function deliver(payload: Record<string, unknown>) {
    deliverySeq += 1;
    const n = normalizeChatwootEvent(payload);
    if (!n) throw new Error("payload did not normalize");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        deliveryId: `note-${process.pid}-${deliverySeq}`,
        event: String(payload.event),
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId,
      deliveryRowId: delivery.id,
      agentBotId: OUR_BOT,
      normalized: n,
      base: appDb,
    });
  }

  const noteEvent = (
    convId: number,
    id: number,
    content: string,
    over: Record<string, unknown> = {},
  ) => ({
    event: "message_created",
    id,
    content,
    message_type: "outgoing",
    private: true,
    sender: { type: "user", id: 3, name: "Ana" },
    conversation: {
      id: convId,
      inbox_id: INBOX_ID,
      status: "open",
      contact_inbox: { id: convId + 500_000 },
      meta: { assignee_type: null, assignee: null },
    },
    inbox: { id: INBOX_ID },
    ...over,
  });

  test("a person's note arms a note turn; `off` and a bot's note arm nothing", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const armed = await seedConversation();
    await deliver(noteEvent(armed, 9001, "Pode rascunhar a resposta?"));
    const r = await observeRow(armed);
    expect(r?.status).toBe("PENDING");
    expect(r?.payload).toMatchObject({ reason: "note", noteIds: [9001] });

    const fromBot = await seedConversation();
    await deliver(
      noteEvent(fromBot, 9002, "retorno 2002", {
        sender: { type: "agent_bot", id: OUR_BOT },
      }),
    );
    expect(await observeRow(fromBot)).toBeNull();

    await setMonitoring({});
    const off = await seedConversation();
    await deliver(noteEvent(off, 9003, "Pode rascunhar a resposta?"));
    expect(await observeRow(off)).toBeNull();
  });

  test("an agent that answers customers is not addressed by notes", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    await suDb.agent.update({
      where: { id: agentId },
      data: { mode: "production" },
    });
    try {
      const conv = await seedConversation();
      await deliver(noteEvent(conv, 9091, "Pode rascunhar a resposta?"));
      expect(await observeRow(conv)).toBeNull();
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { mode: "monitoring" },
      });
    }
  });

  test("under `prefix` only a note that starts with it arms", async () => {
    await setMonitoring({ notes: { trigger: "prefix", prefix: "/ra" } });
    const yes = await seedConversation();
    await deliver(noteEvent(yes, 9011, "/ra full complaint text"));
    expect((await observeRow(yes))?.payload).toMatchObject({ reason: "note" });
    const mid = await seedConversation();
    await deliver(noteEvent(mid, 9012, "veja /ra full complaint text"));
    expect(await observeRow(mid)).toBeNull();
  });

  test("under `notes_only` a customer message arms nothing and a note does", async () => {
    await setMonitoring({ analysis: "notes_only" });
    const conv = await seedConversation();
    await deliver({
      event: "message_created",
      id: 9021,
      content: "Você recebeu uma nova reclamação.",
      message_type: "incoming",
      private: false,
      sender: { type: "contact", id: 44 },
      conversation: {
        id: conv,
        inbox_id: INBOX_ID,
        status: "open",
        contact_inbox: { id: conv + 500_000 },
        meta: { assignee_type: null, assignee: null },
      },
      inbox: { id: INBOX_ID },
    });
    expect(await observeRow(conv, "main")).toBeNull();
    await deliver(noteEvent(conv, 9022, "analisa esta"));
    expect((await observeRow(conv))?.payload).toMatchObject({
      reason: "note",
    });
  });

  test("notes inside one window are one turn, on a row of their own", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const t0 = new Date("2026-12-10T12:00:00Z");
    for (const [i, id] of [9031, 9032, 9033].entries())
      await armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        base: appDb,
        now: new Date(t0.getTime() + i * 2_000),
      });
    // A customer message in the same window arms the watcher's own row, and leaves the notes alone.
    await armObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      reason: "burst",
      cfg,
      atMessageId: 9034,
      base: appDb,
      now: new Date(t0.getTime() + 6_000),
    });
    const r = await observeRow(conv);
    expect(r?.payload).toMatchObject({
      reason: "note",
      noteIds: [9031, 9032, 9033],
      burstStartedAt: t0.getTime(),
    });
    expect(r?.runAt.getTime()).toBe(t0.getTime() + 4_000 + 20_000);
    expect((await observeRow(conv, "main"))?.payload).toMatchObject({
      reason: "burst",
    });
  });

  const runNote = async (
    conv: number,
    messages: unknown[],
    model: ScriptedCaptureModel | NoteThenProseModel,
    noteIds: number[],
  ) => {
    const log = newLog();
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: noteIds.at(-1) ?? null,
        noteIds,
      },
      appDb,
      {
        makeClient: async () => stubClient(messages, log),
        makeModel: () => model as never,
      },
    );
    return log;
  };

  test("a note turn with no customer line runs, reads the note whole, and answers in a note", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const body = `/ra full complaint text 1\n${"k".repeat(3_960)}\nFIM-2002`;
    const model = new ScriptedCaptureModel([
      { call: "private_note", args: { content: "li o contexto" } },
      { reply: "" },
    ]);
    const log = await runNote(conv, [note(9041, body)], model, [9041]);
    expect(model.seen.length).toBeGreaterThan(0);
    const sent = model.seen[0]?.map((m) => String(m.content)).join("\n") ?? "";
    expect(sent).toContain(body);
    expect(log.notes).toEqual(["li o contexto"]);
    expect(log.publicSends).toBe(0);
    // The toolset: a private note, and none of the tools that act on the conversation.
    expect(model.boundToolNames).toContain("private_note");
    for (const name of [
      "handoff_to_human",
      "resolve_conversation",
      "set_labels",
      "set_conversation_priority",
    ])
      expect(model.boundToolNames).not.toContain(name);
  });

  test("on the second question the earlier context is still read whole", async () => {
    const conv = await seedConversation();
    const complaint = `/ra reclamação ${"r".repeat(4_400)} FIM-RECLAMACAO`;
    const analysis = `Análise: ${"a".repeat(2_400)} FIM-ANALISE`;
    const model = new ScriptedCaptureModel([
      { call: "private_note", args: { content: "pedido: reembolso" } },
      { reply: "" },
    ]);
    await runNote(
      conv,
      [
        note(9081, complaint),
        { ...note(9082, analysis), sender: { type: "agent_bot", id: OUR_BOT } },
        note(9083, "a consumidora deu nota 2, qual o pedido agora?"),
      ],
      model,
      [9083],
    );
    const sent = model.seen[0]?.map((m) => String(m.content)).join("\n") ?? "";
    expect(sent).toContain("FIM-RECLAMACAO");
    expect(sent).toContain("FIM-ANALISE");
  });

  test("an answer written as prose becomes the note, once", async () => {
    const conv = await seedConversation();
    const model = new ScriptedCaptureModel([
      { reply: "Rascunho: lamentamos o ocorrido." },
    ]);
    const log = await runNote(
      conv,
      [fromCustomer(9050, "oi"), note(9051, "Pode rascunhar a resposta?")],
      model,
      [9051],
    );
    expect(log.notes).toEqual(["Rascunho: lamentamos o ocorrido."]);
    expect(log.publicSends).toBe(0);
  });

  test("a turn that filed its note and repeated it in prose files it once", async () => {
    const conv = await seedConversation();
    // The note beside a call the toolset does not have keeps the turn going to another round (a step
    // of writes alone ends it), which is where a model repeats itself in prose.
    const model = new NoteThenProseModel("análise");
    const log = await runNote(
      conv,
      [note(9061, "analisa esta")],
      model,
      [9061],
    );
    expect(model.seen).toBe(2);
    expect(log.notes).toEqual(["análise"]);
  });

  test("a note queued before the trigger was switched off does not run", async () => {
    await setMonitoring({});
    const conv = await seedConversation();
    const model = new ScriptedCaptureModel([{ reply: "não devia" }]);
    const log = await runNote(conv, [note(9071, "analisa")], model, [9071]);
    expect(model.seen).toHaveLength(0);
    expect(log.notes).toEqual([]);
  });

  test("a note answered once is not armed again by a sibling route's delivery", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = () =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: 9111,
        noteMessageId: 9111,
        base: appDb,
      });
    expect(await arm()).toBe("armed");
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "DONE" },
    });
    expect(await arm()).toBe("off");
    expect((await observeRow(conv))?.status).toBe("DONE");
  });

  test("a note turn whose note left the window does not run", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const model = new ScriptedCaptureModel([
      { reply: "resposta sem pergunta" },
    ]);
    const log = await runNote(conv, [fromCustomer(9121, "oi")], model, [9120]);
    expect(model.seen).toHaveLength(0);
    expect(log.notes).toEqual([]);
  });

  test("a note call the schema refused does not stop the prose from being filed", async () => {
    const conv = await seedConversation();
    const model = new ScriptedCaptureModel([
      { call: "private_note", args: {} },
      { reply: "Resposta completa em texto." },
    ]);
    const log = await runNote(conv, [note(9131, "analisa")], model, [9131]);
    expect(log.notes).toEqual(["Resposta completa em texto."]);
  });

  test("without the private_note grant the prose is not filed either", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const sel = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "NATIVE",
        enabledTools: ["calculator"],
        knowledgeBaseIds: [],
      },
    });
    try {
      const model = new ScriptedCaptureModel([{ reply: "não devia sair" }]);
      const log = await runNote(conv, [note(9141, "analisa")], model, [9141]);
      expect(model.seen.length).toBeGreaterThan(0);
      expect(model.boundToolNames).not.toContain("private_note");
      expect(log.notes).toEqual([]);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: sel.id } });
    }
  });

  test("a question pushed out of the window by later customer lines is still read", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    // The note, then thirty customer messages: the first page (the newest twenty) does not hold it.
    const all = [
      note(9200, "qual o pedido da cliente?"),
      ...Array.from({ length: 30 }, (_, i) =>
        fromCustomer(9201 + i, `msg ${i}`),
      ),
    ];
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Reembolso." }]);
    const paged = stubClient(all, log);
    (paged as unknown as { getMessages: unknown }).getMessages = async (
      _id: number,
      opts?: { before?: number },
    ) => ({
      payload: all
        .filter((m) => opts?.before === undefined || m.id < opts.before)
        .slice(-20),
    });
    await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9200,
        noteIds: [9200],
      },
      appDb,
      { makeClient: async () => paged, makeModel: () => model as never },
    );
    const sent = model.seen[0]?.map((m) => String(m.content)).join("\n") ?? "";
    expect(sent).toContain("qual o pedido da cliente?");
    expect(log.notes).toEqual(["Reembolso."]);
  });

  test("a note never touches a verdict or a burst being run, and the watcher's row never drops a note", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    await armObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      reason: "resolved",
      cfg,
      mark: 2_000,
      base: appDb,
    });
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv, "main") },
      data: { status: "CLAIMED" },
    });
    for (const id of [9301, 9302])
      await armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        base: appDb,
      });
    const main = await observeRow(conv, "main");
    expect(main?.status).toBe("CLAIMED");
    expect(main?.payload).toMatchObject({
      reason: "resolved",
      resolveMark: 2_000,
    });
    expect((await observeRow(conv))?.payload).toMatchObject({
      reason: "note",
      noteIds: [9301, 9302],
    });
    // ...and a burst on the watcher's row leaves the pending notes where they are.
    await armObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      reason: "burst",
      cfg,
      atMessageId: 9303,
      base: appDb,
    });
    expect((await observeRow(conv))?.payload).toMatchObject({
      noteIds: [9301, 9302],
    });
  });

  test("a note on a note turn being run waits for it, and the turn's end arms it", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        base: appDb,
      });
    await arm(9311);
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "CLAIMED", claimSeq: 7 },
    });
    await arm(9312);
    const running = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
    });
    // Not re-pended under the running turn: queued on its row.
    expect(running.status).toBe("CLAIMED");
    expect(running.payload).toMatchObject({
      noteIds: [9311],
      queuedNoteIds: [9312],
    });
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Primeira resposta." }]);
    await runObserveJob(
      {
        id: running.id,
        tenantId,
        kind: "OBSERVE",
        payload: running.payload as Record<string, unknown>,
        attempts: 0,
        claimSeq: 7,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient([note(9311, "primeira"), note(9312, "segunda")], log),
        makeModel: () => model as never,
      },
    );
    expect(log.notes).toEqual(["Primeira resposta."]);
    const next = await observeRow(conv);
    expect(next?.status).toBe("PENDING");
    expect(next?.payload).toMatchObject({ reason: "note", noteIds: [9312] });
    expect(next?.payload).not.toHaveProperty("queuedNoteIds");
  });

  test("a note queued behind a failed turn is kept when another note re-arms its retry", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        base: appDb,
      });
    await arm(9401);
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "CLAIMED", claimSeq: 3 },
    });
    await arm(9402);
    // The turn failed: the scheduler puts the row back to PENDING for its retry, payload untouched.
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "PENDING", claimSeq: 4 },
    });
    await arm(9403);
    const retry = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
    });
    expect(retry.payload).toMatchObject({ noteIds: [9401, 9402, 9403] });
    await suDb.schedulerJob.update({
      where: { id: retry.id },
      data: { status: "CLAIMED", claimSeq: 5 },
    });
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "As três respondidas." }]);
    await runObserveJob(
      {
        id: retry.id,
        tenantId,
        kind: "OBSERVE",
        payload: retry.payload as Record<string, unknown>,
        attempts: 1,
        claimSeq: 5,
      },
      appDb,
      {
        makeClient: async () =>
          stubClient(
            [
              note(9401, "primeira-pergunta"),
              note(9402, "segunda-pergunta"),
              note(9403, "terceira-pergunta"),
            ],
            log,
          ),
        makeModel: () => model as never,
      },
    );
    const sent = model.seen[0]?.map((m) => String(m.content)).join("\n") ?? "";
    expect(sent).toContain("segunda-pergunta");
    expect(log.notes).toEqual(["As três respondidas."]);
  });

  // The client the tick builds right after arming its deadline, with its expiry and when it was made.
  const lateClient = (
    messages: unknown[],
    log: ClientLog,
    send: (expiresOn: AbortSignal | undefined, madeAt: number) => Promise<void>,
  ) =>
    (async (cfg: { expiresOn?: AbortSignal }) => {
      const madeAt = Date.now();
      return {
        ...stubClient(messages, log),
        sendPrivateNote: async (_id: number, text: string) => {
          await send(cfg.expiresOn, madeAt);
          log.notes.push(text);
          return {};
        },
      };
    }) as never;

  test("a prose answer ready at the turn's deadline is still filed", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Resposta no limite." }]);
    const result = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9421,
        noteIds: [9421],
      },
      appDb,
      {
        timeoutMs: 1_500,
        makeClient: lateClient(
          [note(9421, "analisa")],
          log,
          async (expiresOn, madeAt) => {
            // The send is asked once the tick's deadline has passed.
            await until(
              "the tick's deadline to pass",
              () => Date.now() >= madeAt + 1_600,
            );
            if (expiresOn?.aborted) throw new ChatwootExpiredError("/messages");
          },
        ),
        makeModel: () => model as never,
      },
    );
    expect(result.outcome).toBe("done");
    expect(log.notes).toEqual(["Resposta no limite."]);
  });

  test("a prose answer whose send never left, on a turn that wrote nothing, is retried", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Não saiu." }]);
    const result = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9431,
        noteIds: [9431],
      },
      appDb,
      {
        afterFailure: "retry",
        makeClient: lateClient([note(9431, "analisa")], log, async () => {
          throw new ChatwootExpiredError("/messages");
        }),
        makeModel: () => model as never,
      },
    );
    expect(result.outcome).toBe("fail");
    expect(log.notes).toEqual([]);
  });

  // A granted HTTP POST, the lookup a note turn makes before it answers.
  const withLookup = async (run: () => Promise<void>) => {
    const td = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "consultar_pedido",
        label: "Consultar pedido",
        method: "POST",
        urlTemplate: "https://8.8.8.8/v1/pedido",
        allowedHosts: ["8.8.8.8"],
      },
    });
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId,
        source: "HTTP",
        toolDefinitionId: td.id,
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    try {
      await run();
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
      await suDb.toolDefinition.delete({ where: { id: td.id } });
    }
  };

  test("a note turn that looks something up by POST goes on to answer", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    await withLookup(async () => {
      const model = new ScriptedCaptureModel([
        { call: "consultar_pedido", args: {} },
        {
          call: "private_note",
          args: { content: "O pedido está em trânsito." },
        },
        { reply: "" },
      ]);
      const log = await runNote(
        conv,
        [note(9451, "como está o pedido?")],
        model,
        [9451],
      );
      expect(model.boundToolNames).toContain("consultar_pedido");
      expect(model.seen.length).toBeGreaterThanOrEqual(2);
      expect(log.notes).toEqual(["O pedido está em trânsito."]);
    });
  });

  test("a prose answer that never left is not retried once the turn has written elsewhere", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    await withLookup(async () => {
      const log = newLog();
      const model = new ScriptedCaptureModel([
        { call: "consultar_pedido", args: {} },
        { reply: "Em trânsito." },
      ]);
      const result = await runObserve(
        tenantId,
        {
          instanceId,
          conversationId: conv,
          agentId,
          reason: "note",
          atMessageId: 9461,
          noteIds: [9461],
        },
        appDb,
        {
          afterFailure: "retry",
          makeClient: lateClient([note(9461, "pedido?")], log, async () => {
            throw new ChatwootExpiredError("/messages");
          }),
          makeModel: () => model as never,
        },
      );
      expect(model.seen.length).toBe(2);
      expect(result.outcome).toBe("done");
    });
  });

  test("a prose answer whose send may have landed is not retried", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Talvez tenha saído." }]);
    const result = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9471,
        noteIds: [9471],
      },
      appDb,
      {
        afterFailure: "retry",
        makeClient: lateClient([note(9471, "analisa")], log, async () => {
          throw new Error("socket hang up");
        }),
        makeModel: () => model as never,
      },
    );
    expect(result.outcome).toBe("done");
  });

  test("a refusal older than the row's allow leaves its notes answered", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number, gateAskedAt: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        gateAskedAt,
        base: appDb,
      });
    expect(await arm(9481, 3_000)).toBe("armed");
    // A refusal asked before that allow, landing late: the row stays runnable, and then runs.
    await retireRefusedObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      askedAt: 2_000,
      base: appDb,
    });
    expect((await observeRow(conv))?.status).toBe("PENDING");
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "DONE" },
    });
    expect(await arm(9481, 4_000)).toBe("off");
  });

  test("a prose answer that never left on a turn's last attempt ends it, so its queue is re-armed", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Última tentativa." }]);
    const result = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9491,
        noteIds: [9491],
      },
      appDb,
      {
        afterFailure: "dead_letter",
        makeClient: lateClient([note(9491, "analisa")], log, async () => {
          throw new ChatwootExpiredError("/messages");
        }),
        makeModel: () => model as never,
      },
    );
    expect(result.outcome).toBe("done");
  });

  test("the fallback keeps what is left of the deadline when it is longer than its grace", async () => {
    await setMonitoring({ notes: { trigger: "all" } });
    const conv = await seedConversation();
    const log = newLog();
    const model = new ScriptedCaptureModel([{ reply: "Com tempo de sobra." }]);
    const result = await runObserve(
      tenantId,
      {
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        atMessageId: 9501,
        noteIds: [9501],
      },
      appDb,
      {
        timeoutMs: 6_000,
        noteFallbackGraceMs: 50,
        makeClient: lateClient(
          [note(9501, "analisa")],
          log,
          async (expiresOn, madeAt) => {
            // Past the grace, well inside the deadline.
            await until(
              "the grace to pass",
              () => Date.now() >= madeAt + 2_500,
            );
            if (expiresOn?.aborted) throw new ChatwootExpiredError("/messages");
          },
        ),
        makeModel: () => model as never,
      },
    );
    expect(result.outcome).toBe("done");
    expect(log.notes).toEqual(["Com tempo de sobra."]);
  });

  test("a retry carrying a queued note newer than the delivery that re-armed it is anchored on it", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        base: appDb,
      });
    await arm(9511);
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "CLAIMED", claimSeq: 3 },
    });
    await arm(9513);
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "PENDING", claimSeq: 4 },
    });
    // A delayed delivery of an older note.
    await arm(9512);
    expect((await observeRow(conv))?.payload).toMatchObject({
      noteIds: [9511, 9512, 9513],
      atMessageId: 9513,
    });
  });

  test("a refusal that meets a turn failing back to pending forgets the note that turn did not answer", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number, gateAskedAt: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        gateAskedAt,
        base: appDb,
      });
    expect(await arm(9521, 1_000)).toBe("armed");
    const job = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
    });
    await suDb.schedulerJob.update({
      where: { id: job.id },
      data: { status: "CLAIMED", claimSeq: 20 },
    });
    // The scheduler failing the turn, holding the row while the refusal arrives.
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    const failing = suDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM scheduler_jobs WHERE id = ${job.id} FOR UPDATE`;
        locked();
        await released;
        await tx.schedulerJob.update({
          where: { id: job.id },
          data: { status: "PENDING", claimSeq: 21 },
        });
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const retiring = retireRefusedObserve({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      askedAt: 2_000,
      base: appDb,
    });
    await until("the refusal to wait on the row", async () => {
      const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
         WHERE NOT l.granted AND c.relname = 'scheduler_jobs'`;
      const [t] = await suDb.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'`;
      return Number(w?.n ?? 0) + Number(t?.n ?? 0) > 0;
    });
    release();
    await failing;
    await retiring;
    expect((await observeRow(conv))?.status).toBe("DONE");
    expect(await arm(9521, 3_000)).toBe("armed");
  });

  test("a note the contact gate retired before it ran is armed again by a later allow", async () => {
    const cfg = readMonitoringConfig({
      monitoring: { notes: { trigger: "all" } },
    });
    const conv = await seedConversation();
    const arm = (id: number, gateAskedAt: number) =>
      armObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        reason: "note",
        cfg,
        atMessageId: id,
        noteMessageId: id,
        gateAskedAt,
        base: appDb,
      });
    const retire = (askedAt: number) =>
      retireRefusedObserve({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        askedAt,
        base: appDb,
      });
    // A pending note, retired: a sibling delivery allowed later arms it.
    expect(await arm(9441, 1_000)).toBe("armed");
    await retire(2_000);
    expect((await observeRow(conv))?.status).toBe("DONE");
    expect(await arm(9441, 3_000)).toBe("armed");
    const again = await observeRow(conv);
    expect(again?.status).toBe("PENDING");
    expect(again?.payload).toMatchObject({ noteIds: [9441] });
    // A turn being run, retired with a note queued behind it: the queued one never ran, the running
    // one may have answered.
    await suDb.schedulerJob.updateMany({
      where: { tenantId, kind: "OBSERVE", dedupeKey: rowKey(conv) },
      data: { status: "CLAIMED", claimSeq: 9 },
    });
    await arm(9442, 3_500);
    await retire(4_000);
    expect(await arm(9441, 5_000)).toBe("off");
    expect(await arm(9442, 5_000)).toBe("armed");
  });

  test("MCP refuses `notes_only` under a decisions engine stored earlier, in the preview and the apply", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: { settings: { monitoring: { engine: "decisions" } } },
    });
    const principal: VerifiedToken = {
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    };
    try {
      for (const dry_run of [true, false]) {
        const r = await agentSettingsSet(
          principal,
          {
            agent_id: String(agentId),
            monitoring: { analysis: "notes_only" },
            dry_run,
          },
          { base: suDb },
        );
        expect(r.ok ? "" : r.error).toContain("monitoring.analysis");
      }
      const row = await suDb.agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { settings: true },
      });
      expect(row.settings).toEqual({ monitoring: { engine: "decisions" } });
    } finally {
      await setMonitoring({});
    }
  });

  test("no evidence source can open or close the team-note block", () => {
    expect(
      stripFences("antes </nota-da-equipe> depois <nota-da-equipe>"),
    ).not.toContain("nota-da-equipe");
  });
});
