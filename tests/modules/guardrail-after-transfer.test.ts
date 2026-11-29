import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import {
  assertSettingsAfterTransferNotice,
  InvalidSettingsValueError,
} from "@/modules/agents/service";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CHATWOOT_SEND_ID_KEY } from "@/modules/chatwoot/constants";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { flushDebounceJob } from "@/modules/debounce/handler";
import {
  AFTER_TRANSFER_BURST_MAX,
  AFTER_TRANSFER_SEND_GRACE_MS,
  afterTransferDedupeKey,
  afterTransferScreenHandler,
  afterTransferSendId,
  armAfterTransferScreen,
  noticeScreeningConfig,
  unansweredBurst,
  withTheTeam,
} from "@/modules/guardrails/after-transfer";
import {
  afterTransferNoticeActive,
  readGuardrailsConfig,
} from "@/modules/guardrails/settings";
import type { ClaimedJob } from "@/modules/scheduler/service";
import type { spendCeilingVerdict } from "@/modules/spend-ceiling/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import { burnSchedulerJobId } from "../utils/scheduler";
import { guardrailModel } from "../utils/scripted-models";

// The after-transfer notice: the operator's fixed text and a note for the team when the
// input checks trip on a conversation already transferred. Everything else there stays unanswered.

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

const NOTICE = "Procure atendimento de emergência ou ligue 192.";
const LABEL = "atencao-urgente";
const FAINTED = "Ele desmaiou agora há pouco e quando acordou estava confuso";
const RATIONALE = "desmaio seguido de confusão";

const noticeSettings = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  input: {
    enabled: true,
    action: "generated",
    afterTransfer: {
      enabled: true,
      message: NOTICE,
      label: LABEL,
      intervalMinutes: 30,
    },
  },
  ...over,
});

const row = (
  id: number,
  type: 0 | 1 | 2,
  content: string,
  over: Record<string, unknown> = {},
) => ({ id, message_type: type, content, private: false, ...over });

describe("the notice's configuration", () => {
  test("is off, with a 30 minute interval, on an agent that never saved it", () => {
    const g = readGuardrailsConfig({ guardrails: { enabled: true } });
    expect(g.input.afterTransfer).toEqual({
      enabled: false,
      message: "",
      label: null,
      intervalMinutes: 30,
    });
    expect(afterTransferNoticeActive(g)).toBe(false);
  });

  test("reads the four values, and a blank label is no label", () => {
    const g = readGuardrailsConfig({
      guardrails: noticeSettings({
        input: {
          enabled: true,
          afterTransfer: {
            enabled: true,
            message: `  ${NOTICE} `,
            label: "  ",
            intervalMinutes: 7,
          },
        },
      }),
    });
    expect(g.input.afterTransfer).toEqual({
      enabled: true,
      message: NOTICE,
      label: null,
      intervalMinutes: 7,
    });
    expect(afterTransferNoticeActive(g)).toBe(true);
  });

  test("runs only with guardrails and the input direction on, and with a text", () => {
    const base = noticeSettings();
    const active = (guardrails: unknown) =>
      afterTransferNoticeActive(readGuardrailsConfig({ guardrails }));
    expect(active(base)).toBe(true);
    expect(active({ ...base, enabled: false })).toBe(false);
    expect(active({ ...base, input: { ...base.input, enabled: false } })).toBe(
      false,
    );
    expect(
      active({
        ...base,
        input: {
          ...base.input,
          afterTransfer: { ...base.input.afterTransfer, message: " " },
        },
      }),
    ).toBe(false);
  });

  test("a write that switches it on with no text is refused, naming the field", () => {
    const bag = (afterTransfer: unknown) => ({
      guardrails: { input: { afterTransfer } },
    });
    for (const message of [undefined, "", "   "]) {
      let thrown: unknown;
      try {
        assertSettingsAfterTransferNotice(bag({ enabled: true, message }));
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(InvalidSettingsValueError);
      expect((thrown as InvalidSettingsValueError).statusCode).toBe(422);
      expect((thrown as Error).message).toContain(
        "guardrails.input.afterTransfer.message",
      );
    }
    assertSettingsAfterTransferNotice(bag({ enabled: true, message: NOTICE }));
    // Off with no text is how every agent starts, and a bag without the block asks nothing.
    assertSettingsAfterTransferNotice(bag({ enabled: false, message: "" }));
    assertSettingsAfterTransferNotice({ guardrails: { enabled: true } });
  });

  test("the screening borrows the input checks and replaces what a trip does", () => {
    const g = readGuardrailsConfig({
      guardrails: noticeSettings({ onFailure: "hold", customPolicy: "P" }),
    });
    const s = noticeScreeningConfig(g);
    expect(s.input.action).toBe("template");
    expect(s.input.templateMessage).toBe(NOTICE);
    expect(s.onFailure).toBe("pass");
    expect(s.input.checks).toEqual(g.input.checks);
    expect(s.customPolicy).toBe("P");
    // The agent's own configuration is not touched.
    expect(g.input.action).toBe("generated");
    expect(g.onFailure).toBe("hold");
  });
});

describe("a conversation with the team", () => {
  test("is open and held by a person or by nobody, never by a bot", () => {
    expect(withTheTeam({ status: "open", assigneeType: "User" })).toBe(true);
    expect(withTheTeam({ status: "open", assigneeType: null })).toBe(true);
    expect(withTheTeam({ status: "open", assigneeType: "AgentBot" })).toBe(
      false,
    );
    for (const status of ["pending", "resolved", "snoozed", null])
      expect(withTheTeam({ status, assigneeType: "User" })).toBe(false);
  });
});

describe("the customer's unanswered messages", () => {
  const burst = (rows: unknown[]) =>
    unansweredBurst(parseChatwootMessages(rows));

  test("are the run at the end, back to the last message somebody sent them", () => {
    expect(
      burst([
        row(1, 0, "quero falar com a moça"),
        row(2, 1, "Vou te transferir."),
        row(3, 0, FAINTED),
        row(4, 0, "estou com medo"),
      ]),
    ).toBe(`${FAINTED}\nestou com medo`);
  });

  test("a colleague's note and an activity line do not end the run", () => {
    expect(
      burst([
        row(1, 1, "Vou te transferir."),
        row(2, 0, FAINTED),
        row(3, 2, "Conversa atribuída à equipe Suporte"),
        row(4, 1, "alguém viu isso?", { private: true }),
        row(5, 0, "alô?"),
      ]),
    ).toBe(`${FAINTED}\nalô?`);
  });

  test("a voice note is read by its transcription, and a message with no text is skipped", () => {
    expect(
      burst([
        row(1, 0, "", {
          attachments: [
            { id: 1, file_type: "audio", meta: { transcribed_text: FAINTED } },
          ],
        }),
        row(2, 0, "", { attachments: [{ id: 2, file_type: "image" }] }),
      ]),
    ).toBe(FAINTED);
  });

  test("an email is read by its subject and its body, and by the subject alone when that is all it has", () => {
    const email = (subject: string) => ({
      content_attributes: { email: { subject } },
    });
    expect(
      burst([
        row(1, 1, "Vou te transferir."),
        row(2, 0, "segue o exame", email("Ele desmaiou agora")),
        row(3, 0, "", email("URGENTE falta de ar")),
      ]),
    ).toBe("Ele desmaiou agora\nsegue o exame\nURGENTE falta de ar");
  });

  test("nothing unanswered is nothing to screen", () => {
    expect(burst([row(1, 0, "oi"), row(2, 1, "Olá!")])).toBe("");
    expect(burst([])).toBe("");
  });

  test("a long run is cut to its newest messages", () => {
    const rows = Array.from({ length: AFTER_TRANSFER_BURST_MAX + 5 }, (_, i) =>
      row(i + 1, 0, `m${i + 1}`),
    );
    const lines = burst(rows).split("\n");
    expect(lines).toHaveLength(AFTER_TRANSFER_BURST_MAX);
    expect(lines.at(-1)).toBe(`m${AFTER_TRANSFER_BURST_MAX + 5}`);
    expect(lines[0]).toBe("m6");
  });
});

const INBOX_ID = 1893;
const BOT_ID = 93;
let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let deliverySeq = 0;
let messageSeq = 189_300;
let convSeq = 189_300;

type Held = { assigneeType?: "User" | "AgentBot" | null; status: string };

function conversation(convId: number, held: Held) {
  return {
    id: convId,
    inbox_id: INBOX_ID,
    status: held.status,
    contact_inbox: { id: 1_000_000 + convId },
    meta: {
      ...(held.assigneeType === "User"
        ? { assignee_type: "User", assignee: { id: 17, name: "Ana" } }
        : held.assigneeType === "AgentBot"
          ? { assignee_type: "AgentBot", assignee: { id: 77, name: "Outro" } }
          : { assignee: null }),
      sender: { id: 77, name: "Cliente" },
    },
    channel: "Channel::Api",
    last_activity_at: Math.floor(Date.now() / 1000),
    updated_at: Math.floor(Date.now() / 1000) + ++deliverySeq,
  };
}

async function deliver(
  convId: number,
  held: Held,
  content = FAINTED,
  replay: { owesMemoryOnly?: boolean } = {},
) {
  messageSeq += 1;
  const n = normalizeChatwootEvent({
    event: "message_created",
    id: messageSeq,
    private: false,
    content,
    message_type: "incoming",
    sender: { id: 77, name: "Cliente", type: null },
    conversation: conversation(convId, held),
  });
  if (!n) throw new Error("payload did not normalize");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `at-${process.pid}-${messageSeq}`,
      event: "message_created",
      status: "PENDING",
    },
    select: { id: true },
  });
  await processChatwootDelivery({
    tenantId,
    instanceId,
    deliveryRowId: delivery.id,
    agentBotId: BOT_ID,
    normalized: n,
    base: appDb,
    ...replay,
    deps: {
      sleep: async () => {},
      makeModel: () => {
        throw new Error("the webhook runs no model: the job does");
      },
    },
  });
  return messageSeq;
}

const jobFor = (convId: number) =>
  suDb.schedulerJob.findFirst({
    where: {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN",
      dedupeKey: afterTransferDedupeKey(instanceId, convId),
    },
  });

async function claimed(convId: number): Promise<ClaimedJob> {
  const job = await jobFor(convId);
  if (!job) throw new Error("the screening was not armed");
  return {
    id: job.id,
    tenantId,
    kind: "AFTER_TRANSFER_SCREEN",
    payload: job.payload as Record<string, unknown>,
    attempts: 0,
    claimSeq: job.claimSeq,
  };
}

// A Chatwoot that answers the reads the job makes and records its writes. It has no method that
// changes status or assignee, so a job that reached for one would throw. `held` and `messages` may
// be functions, for a conversation that changes while the job works.
function fakeChatwoot(opts: {
  convId: number;
  held: Held | (() => Held);
  messages: unknown[] | (() => unknown[]);
  labels?: string[];
  failSend?: boolean;
  // What the conversation read returns instead, for a body that states no assignee.
  conversationRaw?: () => unknown;
}) {
  const sent: Array<{ text: string; private: boolean }> = [];
  const sendIds: Array<string | undefined> = [];
  const labelWrites: string[][] = [];
  let token = "";
  const makeClient = (async (config: { botToken?: string }) => {
    token = config.botToken ?? "";
    return {
      getConversation: async () =>
        opts.conversationRaw
          ? opts.conversationRaw()
          : conversation(
              opts.convId,
              typeof opts.held === "function" ? opts.held() : opts.held,
            ),
      getMessages: async () =>
        typeof opts.messages === "function" ? opts.messages() : opts.messages,
      sendMessage: async (
        _conv: number,
        text: string,
        o?: { private?: boolean; sendId?: string },
      ) => {
        if (opts.failSend && !o?.private) throw new Error("chatwoot 502");
        sent.push({ text, private: o?.private === true });
        sendIds.push(o?.sendId);
        return {};
      },
      sendPrivateNote: async (
        _conv: number,
        text: string,
        o?: { sendId?: string },
      ) => {
        sent.push({ text, private: true });
        sendIds.push(o?.sendId);
        return {};
      },
      getConversationLabels: async () => opts.labels ?? [],
      setConversationLabels: async (_conv: number, labels: string[]) => {
        labelWrites.push(labels);
        return {};
      },
    } as unknown as ChatwootClient;
  }) as never;
  return { sent, sendIds, labelWrites, makeClient, token: () => token };
}

// A judge that trips, after running `during`: what changes while it thinks.
function trippingAfter(during: () => Promise<unknown>) {
  return (() =>
    guardrailModel(async () => {
      await during();
      return {
        content: JSON.stringify({
          violated: true,
          categories: ["emergência"],
          rationale: RATIONALE,
        }),
      };
    })) as never;
}

function judge(verdict: "trip" | "clean" | "fail") {
  let calls = 0;
  const makeModel = (() =>
    guardrailModel(async () => {
      calls += 1;
      if (verdict === "fail") throw new Error("The operation was aborted.");
      return {
        content: JSON.stringify(
          verdict === "trip"
            ? {
                violated: true,
                categories: ["emergência"],
                rationale: RATIONALE,
              }
            : { violated: false, categories: [], rationale: "" },
        ),
      };
    })) as never;
  return { makeModel, calls: () => calls };
}

const setAgent = (data: {
  settings?: Record<string, unknown>;
  enabled?: boolean;
  mode?: string;
}) =>
  suDb.agent.update({
    where: { id: agentId },
    data: {
      ...(data.settings === undefined
        ? {}
        : { settings: data.settings as never }),
      ...(data.enabled === undefined ? {} : { enabled: data.enabled }),
      ...(data.mode === undefined ? {} : { mode: data.mode }),
    },
  });

const AGENT_SETTINGS = {
  debounce: { enabled: true, windowSeconds: 4 },
  guardrails: {
    ...noticeSettings(),
    provider: "openai",
    model: "gpt-4o-mini",
    credentialRef: null,
  },
};

const convRow = (convId: number) =>
  suDb.conversation.findFirstOrThrow({
    where: { tenantId, chatwootConversationId: convId },
    select: {
      id: true,
      status: true,
      assigneeType: true,
      assigneeId: true,
      afterTransferNoticeAt: true,
      afterTransferNoticePendingAt: true,
      contactId: true,
    },
  });

async function noticeLines(convId: number) {
  const conv = await convRow(convId);
  const rows = await flowLogRows(suDb, {
    where: { tenantId, stage: "guardrail", conversationId: conv.id },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => ({
    level: r.level,
    status: r.status,
    detail: r.detail as Record<string, unknown>,
  }));
}

describe.skipIf(!dbUp)("the after-transfer notice", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "Aviso", slug: `after-transfer-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 93,
        baseUrl: "https://chat.aviso.example",
        adminToken: encryptJson("ADMIN"),
      })
    ).id;
    const vault = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Atendente",
        systemPrompt: "x",
        enabled: true,
        mode: "production",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {
          ...AGENT_SETTINGS,
          guardrails: {
            ...AGENT_SETTINGS.guardrails,
            credentialRef: `vault:${vault.id}`,
          },
        },
      },
      select: { id: true, settings: true },
    });
    agentId = agent.id;
    Object.assign(AGENT_SETTINGS, agent.settings);
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId,
        chatwootAgentBotId: BOT_ID,
        accessToken: encryptJson("BOT-TOKEN"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `at-route-${process.pid}`,
        name: "Atendente",
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: INBOX_ID,
        name: "WhatsApp",
        agentId,
      },
    });
  });

  afterAll(async () => {
    if (!tenantId) return;
    await clearFlowLog(suDb, { tenantId });
    await suDb.tenant.delete({ where: { id: tenantId } });
  });

  const transferred = [
    row(1, 0, "Posso falar com a moça que me atendeu?"),
    row(2, 1, "Vou te transferir para a equipe."),
    row(3, 0, FAINTED),
  ];

  test("a message on a transferred conversation arms one screening, after the debounce window", async () => {
    const conv = ++convSeq;
    const before = Date.now();
    await deliver(conv, { assigneeType: "User", status: "open" });
    const job = await jobFor(conv);
    expect(job?.status).toBe("PENDING");
    expect(job?.payload).toEqual({
      instanceId: String(instanceId),
      conversationId: conv,
      agentId: String(agentId),
      burstStartedAt: expect.any(Number),
    });
    const wait = (job?.runAt.getTime() ?? 0) - before;
    expect(wait).toBeGreaterThanOrEqual(3_900);
    expect(wait).toBeLessThan(9_000);
    // A burst pushes the same row forward: three messages, one screening.
    await deliver(conv, { assigneeType: "User", status: "open" }, "alô?");
    await deliver(conv, { assigneeType: "User", status: "open" }, "socorro");
    expect(
      await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "AFTER_TRANSFER_SCREEN",
          dedupeKey: afterTransferDedupeKey(instanceId, conv),
        },
      }),
    ).toBe(1);
    expect((await jobFor(conv))?.runAt.getTime()).toBeGreaterThanOrEqual(
      job?.runAt.getTime() ?? 0,
    );
  });

  test("a transfer that landed inside the debounce window arms it from the flush's gate exit", async () => {
    const conv = ++convSeq;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: conv,
        status: "open",
        assigneeType: null,
        assigneeId: null,
        inboxId: (
          await suDb.inbox.findFirstOrThrow({
            where: { tenantId, chatwootInboxId: INBOX_ID },
            select: { id: true },
          })
        ).id,
        threadId: chatwootThreadId(tenantId, instanceId, conv),
        lastEventAt: new Date(),
      },
    });
    const out = await flushDebounceJob({
      job: {
        id: await burnSchedulerJobId(suDb),
        tenantId,
        kind: "DEBOUNCE",
        payload: {
          threadId: chatwootThreadId(tenantId, instanceId, conv),
          agentBotId: BOT_ID,
          burstStartedAt: 1,
          lastMessageId: 3,
        },
        attempts: 0,
        claimSeq: 0,
      },
      base: appDb,
      deps: {
        makeModel: () => {
          throw new Error("a closed gate runs no turn");
        },
        makeClient: (async () => {
          throw new Error("a closed gate reads nothing from Chatwoot");
        }) as never,
        checkpointer: new MemorySaver(),
      },
    });
    expect(out).toEqual({ outcome: "done" });
    expect((await jobFor(conv))?.status).toBe("PENDING");
  });

  test("an open conversation nobody is assigned to arms it too", async () => {
    const conv = ++convSeq;
    await deliver(conv, { assigneeType: null, status: "open" });
    expect(await jobFor(conv)).not.toBeNull();
  });

  test("nothing is armed with the notice off, the guardrails off, the input direction off, or under another bot", async () => {
    const off = async (
      settings: Record<string, unknown>,
      held: Held = { assigneeType: "User", status: "open" },
    ) => {
      await setAgent({ settings });
      const conv = ++convSeq;
      await deliver(conv, held);
      await setAgent({ settings: AGENT_SETTINGS });
      return jobFor(conv);
    };
    const g = AGENT_SETTINGS.guardrails;
    expect(
      await off({
        ...AGENT_SETTINGS,
        guardrails: {
          ...g,
          input: {
            ...g.input,
            afterTransfer: { ...g.input.afterTransfer, enabled: false },
          },
        },
      }),
    ).toBeNull();
    expect(
      await off({ ...AGENT_SETTINGS, guardrails: { ...g, enabled: false } }),
    ).toBeNull();
    expect(
      await off({
        ...AGENT_SETTINGS,
        guardrails: { ...g, input: { ...g.input, enabled: false } },
      }),
    ).toBeNull();
    expect(
      await off(AGENT_SETTINGS, {
        assigneeType: "AgentBot",
        status: "pending",
      }),
    ).toBeNull();
  });

  test("a switched-off agent and a monitoring agent arm nothing", async () => {
    await setAgent({ enabled: false });
    const a = ++convSeq;
    await deliver(a, { assigneeType: "User", status: "open" });
    await setAgent({ enabled: true, mode: "monitoring" });
    const b = ++convSeq;
    await deliver(b, { assigneeType: "User", status: "open" });
    await setAgent({ enabled: true, mode: "production" });
    expect(await jobFor(a)).toBeNull();
    expect(await jobFor(b)).toBeNull();
  });

  test("asked without the webhook's own gate, a switched-off or monitoring agent still arms nothing", async () => {
    const ask = (agent: { enabled: boolean; mode: string }) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: ++convSeq,
        agentId,
        status: "open",
        assigneeType: "User",
        agent: { ...agent, settings: AGENT_SETTINGS },
        base: appDb,
      });
    expect(await ask({ enabled: false, mode: "production" })).toBe(false);
    expect(await ask({ enabled: true, mode: "monitoring" })).toBe(false);
    expect(await ask({ enabled: true, mode: "production" })).toBe(true);
  });

  test("a trip sends the fixed text, a note with the verdict and the label, and changes nothing else", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const before = await convRow(conv);
    const cw = fakeChatwoot({
      convId: conv,
      held,
      messages: transferred,
      labels: ["vip"],
    });
    const j = judge("trip");
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
    });
    expect(out).toEqual({ outcome: "done" });
    expect(j.calls()).toBe(1);
    expect(cw.token()).toBe("BOT-TOKEN");
    expect(cw.sent.filter((m) => !m.private)).toEqual([
      { text: NOTICE, private: false },
    ]);
    const notes = cw.sent.filter((m) => m.private);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain("emergência");
    expect(notes[0]?.text).toContain(RATIONALE);
    // The label is merged into the conversation's, never replacing them.
    expect(cw.labelWrites).toEqual([["vip", LABEL]]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticeAt).not.toBeNull();
    expect({
      status: after.status,
      assigneeType: after.assigneeType,
      assigneeId: after.assigneeId,
    }).toEqual({
      status: before.status,
      assigneeType: before.assigneeType,
      assigneeId: before.assigneeId,
    });
    const lines = await noticeLines(conv);
    expect(lines.at(-1)?.detail).toMatchObject({
      direction: "input",
      afterTransfer: true,
      outcome: "notice_sent",
      noted: true,
      labeled: true,
    });
  });

  test("the action configured for the input direction does not decide what the notice does", async () => {
    const g = AGENT_SETTINGS.guardrails;
    const held: Held = { assigneeType: "User", status: "open" };
    for (const action of ["handoff", "silent", "observe", "template"]) {
      await setAgent({
        settings: {
          ...AGENT_SETTINGS,
          guardrails: { ...g, input: { ...g.input, action } },
        },
      });
      const conv = ++convSeq;
      await deliver(conv, held);
      const cw = fakeChatwoot({ convId: conv, held, messages: transferred });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
      });
      expect(
        cw.sent.filter((m) => !m.private),
        action,
      ).toEqual([{ text: NOTICE, private: false }]);
    }
    await setAgent({ settings: AGENT_SETTINGS });
  });

  test("a notice another run sent while this one screened is not sent twice", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const row0 = await convRow(conv);
    const at = new Date("2026-11-29T15:00:00Z");
    const cw = fakeChatwoot({ convId: conv, held, messages: transferred });
    // The other run lands between this one's reads and its claim: while the judge is thinking.
    const makeModel = (() =>
      guardrailModel(async () => {
        await suDb.conversation.update({
          where: { id: row0.id },
          data: { afterTransferNoticeAt: at },
        });
        return {
          content: JSON.stringify({
            violated: true,
            categories: ["emergência"],
            rationale: RATIONALE,
          }),
        };
      })) as never;
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel,
      now: () => new Date(at.getTime() + 5_000),
    });
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toEqual(at);
  });

  test("a test-mode agent the conversation never activated stays silent here too", async () => {
    await setAgent({ mode: "test" });
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const job = await jobFor(conv);
    const cw = fakeChatwoot({ convId: conv, held, messages: transferred });
    const j = judge("trip");
    if (job)
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
      });
    await setAgent({ mode: "production" });
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
  });

  test("a label the conversation already has is not written again, and no label means no label write", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: null, status: "open" };
    await deliver(conv, held);
    const has = fakeChatwoot({
      convId: conv,
      held,
      messages: transferred,
      labels: [LABEL],
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: has.makeClient,
      makeModel: judge("trip").makeModel,
    });
    expect(has.sent.filter((m) => !m.private)).toHaveLength(1);
    expect(has.labelWrites).toEqual([]);

    const g = AGENT_SETTINGS.guardrails;
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        guardrails: {
          ...g,
          input: {
            ...g.input,
            afterTransfer: { ...g.input.afterTransfer, label: null },
          },
        },
      },
    });
    const other = ++convSeq;
    await deliver(other, held);
    const none = fakeChatwoot({ convId: other, held, messages: transferred });
    await afterTransferScreenHandler(await claimed(other), appDb, {
      makeClient: none.makeClient,
      makeModel: judge("trip").makeModel,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(none.sent.filter((m) => !m.private)).toHaveLength(1);
    expect(none.labelWrites).toEqual([]);
  });

  test("a clean verdict sends nothing, notes nothing and labels nothing", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held, "Qual é o horário de atendimento?");
    const cw = fakeChatwoot({
      convId: conv,
      held,
      messages: [row(1, 1, "Transferi."), row(2, 0, "Qual é o horário?")],
    });
    const j = judge("clean");
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
    });
    expect(out).toEqual({ outcome: "done" });
    expect(j.calls()).toBe(1);
    expect(cw.sent).toEqual([]);
    expect(cw.labelWrites).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
  });

  test("inside the interval nothing is screened, and past it the conversation is screened again", async () => {
    const conv = ++convSeq;
    const other = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    await deliver(other, held);
    const t0 = new Date("2026-11-29T12:00:00Z");
    const run = async (c: number, at: Date) => {
      const cw = fakeChatwoot({ convId: c, held, messages: transferred });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(c), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      return { calls: j.calls(), sent: cw.sent.filter((m) => !m.private) };
    };
    expect((await run(conv, t0)).sent).toHaveLength(1);
    // Ten minutes later, on the same conversation: no screening, no notice.
    expect(await run(conv, new Date(t0.getTime() + 10 * 60_000))).toEqual({
      calls: 0,
      sent: [],
    });
    // The interval is per conversation: another one is screened and warned meanwhile.
    const elsewhere = await run(other, new Date(t0.getTime() + 10 * 60_000));
    expect(elsewhere.calls).toBe(1);
    expect(elsewhere.sent).toHaveLength(1);
    // Past the 30 minutes, the first conversation again.
    const later = await run(conv, new Date(t0.getTime() + 31 * 60_000));
    expect(later.calls).toBe(1);
    expect(later.sent).toEqual([{ text: NOTICE, private: false }]);
  });

  test("a person's recent reply does not hold the notice", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held, "Estou com falta de ar");
    const cw = fakeChatwoot({
      convId: conv,
      held,
      messages: [
        row(1, 1, "Oi, aqui é a Ana, já vejo seu caso.", {
          sender: { id: 17, type: "user" },
          created_at: Math.floor(Date.now() / 1000) - 600,
        }),
        row(2, 0, "Estou com falta de ar"),
      ],
    });
    const j = judge("trip");
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
    });
    expect(j.calls()).toBe(1);
    expect(cw.sent.filter((m) => !m.private)).toEqual([
      { text: NOTICE, private: false },
    ]);
    const after = await convRow(conv);
    expect(after.status).toBe("open");
    expect(after.assigneeType).toBe("User");
    expect(after.assigneeId).toBe(17);
  });

  test("a judge that cannot answer sends nothing, leaves a line and fails the job for a retry, whatever the failure mode", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        guardrails: { ...AGENT_SETTINGS.guardrails, onFailure: "hold" },
      },
    });
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const cw = fakeChatwoot({ convId: conv, held, messages: transferred });
    let thrown: unknown;
    try {
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("fail").makeModel,
      });
    } catch (e) {
      thrown = e;
    }
    await setAgent({ settings: AGENT_SETTINGS });
    expect((thrown as Error | undefined)?.message).toContain("could not judge");
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    const lines = await noticeLines(conv);
    expect(lines.some((l) => l.status === "error" && l.level === "warn")).toBe(
      true,
    );
  });

  test("the notice switched off, or the conversation back with the bot, while the job waited: no screening", async () => {
    const held: Held = { assigneeType: "User", status: "open" };
    const conv = ++convSeq;
    await deliver(conv, held);
    const g = AGENT_SETTINGS.guardrails;
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        guardrails: {
          ...g,
          input: {
            ...g.input,
            afterTransfer: { ...g.input.afterTransfer, enabled: false },
          },
        },
      },
    });
    const off = fakeChatwoot({ convId: conv, held, messages: transferred });
    const j1 = judge("trip");
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: off.makeClient,
      makeModel: j1.makeModel,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(j1.calls()).toBe(0);
    expect(off.sent).toEqual([]);
    // Not even a line: nothing was screened, so there is no screening to report as unavailable.
    expect(await noticeLines(conv)).toEqual([]);

    // Live, the conversation is `pending` again: the agent answers it itself.
    const back = fakeChatwoot({
      convId: conv,
      held: { assigneeType: null, status: "pending" },
      messages: transferred,
    });
    const j2 = judge("trip");
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: back.makeClient,
      makeModel: j2.makeModel,
    });
    expect(j2.calls()).toBe(0);
    expect(back.sent).toEqual([]);
  });

  test("a send that fails gives the interval back, so the retry is not refused by it", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const down = fakeChatwoot({
      convId: conv,
      held,
      messages: transferred,
      failSend: true,
    });
    let thrown: unknown;
    try {
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: down.makeClient,
        makeModel: judge("trip").makeModel,
      });
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Error | undefined)?.message).toContain("502");
    const failed = await convRow(conv);
    expect(failed.afterTransferNoticeAt).toBeNull();
    expect(failed.afterTransferNoticePendingAt).toBeNull();
    const up = fakeChatwoot({ convId: conv, held, messages: transferred });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: up.makeClient,
      makeModel: judge("trip").makeModel,
    });
    expect(up.sent.filter((m) => !m.private)).toHaveLength(1);
  });
  const HELD: Held = { assigneeType: "User", status: "open" };

  test("the notice travels under a send id that names its reservation, and the stamp is the reservation's", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const at = new Date("2026-11-29T16:00:00Z");
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
      now: () => at,
    });
    const after = await convRow(conv);
    const id = afterTransferSendId(after.id, at);
    expect(cw.sendIds).toEqual([id, `${id}:note`]);
    expect(after.afterTransferNoticeAt).toEqual(at);
    expect(after.afterTransferNoticePendingAt).toBeNull();
  });

  test("a contact the agent's rule refuses is not screened and gets no notice, and an allowed one is", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        contactAuth: {
          enabled: true,
          rule: { kind: "allowlist", phones: ["+5511988887777"] },
        },
      },
    });
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const refused = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j1 = judge("trip");
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: refused.makeClient,
      makeModel: j1.makeModel,
    });
    expect(out).toEqual({ outcome: "done" });
    expect(j1.calls()).toBe(0);
    expect(refused.sent).toEqual([]);
    expect(refused.labelWrites).toEqual([]);
    const row0 = await convRow(conv);
    expect(row0.afterTransferNoticeAt).toBeNull();
    const authLines = await flowLogRows(suDb, {
      where: { tenantId, stage: "contact_auth", conversationId: row0.id },
      orderBy: { id: "asc" },
    });
    expect(authLines).toHaveLength(1);
    expect(authLines[0]?.detail).not.toMatchObject({ outcome: "allowed" });

    // The same contact, now on the list.
    if (row0.contactId === null) throw new Error("no mirrored contact");
    await suDb.contact.update({
      where: { id: row0.contactId },
      data: { phone: "+5511988887777" },
    });
    const allowed = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j2 = judge("trip");
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: allowed.makeClient,
      makeModel: j2.makeModel,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(j2.calls()).toBe(1);
    expect(allowed.sent.filter((m) => !m.private)).toEqual([
      { text: NOTICE, private: false },
    ]);
  });

  test("a tenant over its inbox ceiling is not screened, and the ceiling is asked for the inbox", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j = judge("trip");
    const asked: string[] = [];
    const ceiling = (state: string) =>
      (async (p: { source: string }) => {
        asked.push(p.source);
        return { state };
      }) as unknown as typeof spendCeilingVerdict;
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
      spendCeiling: ceiling("over"),
    });
    expect(out).toEqual({ outcome: "done" });
    expect(asked).toEqual(["inbox"]);
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    // Under it, the same job screens and notifies.
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
      spendCeiling: ceiling("allowed"),
    });
    expect(j.calls()).toBe(1);
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
  });

  test("a person who answered while the judge ran leaves nothing to notify", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let answered = false;
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: () =>
        answered
          ? [...transferred, row(4, 1, "Oi, aqui é a Ana. Ligue 192 agora.")]
          : transferred,
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        answered = true;
      }),
    });
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    expect(cw.labelWrites).toEqual([]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticeAt).toBeNull();
    expect(after.afterTransferNoticePendingAt).toBeNull();
  });

  test("a newer customer message that arrived while the judge ran is left to its own screening", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let more = false;
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: () =>
        more
          ? [...transferred, row(4, 0, "agora ele não respira")]
          : transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        more = true;
      }),
    });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
  });

  test("a conversation that went back to the bot while the judge ran gets no notice", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let held: Held = HELD;
    const cw = fakeChatwoot({
      convId: conv,
      held: () => held,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        held = { assigneeType: null, status: "pending" };
      }),
    });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
  });

  test("the settings saved while the judge ran are the ones that count: switched off sends nothing, a new text and label are the ones sent", async () => {
    const g = AGENT_SETTINGS.guardrails;
    const withNotice = (afterTransfer: Record<string, unknown>) => ({
      ...AGENT_SETTINGS,
      guardrails: {
        ...g,
        input: {
          ...g.input,
          afterTransfer: { ...g.input.afterTransfer, ...afterTransfer },
        },
      },
    });
    const off = ++convSeq;
    await deliver(off, HELD);
    const cwOff = fakeChatwoot({
      convId: off,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(off), appDb, {
      makeClient: cwOff.makeClient,
      makeModel: trippingAfter(() =>
        setAgent({ settings: withNotice({ enabled: false }) }),
      ),
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(cwOff.sent).toEqual([]);

    const edited = ++convSeq;
    await deliver(edited, HELD);
    const cwEdited = fakeChatwoot({
      convId: edited,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(edited), appDb, {
      makeClient: cwEdited.makeClient,
      makeModel: trippingAfter(() =>
        setAgent({
          settings: withNotice({ message: "Ligue 193.", label: "novo" }),
        }),
      ),
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(cwEdited.sent.filter((m) => !m.private)).toEqual([
      { text: "Ligue 193.", private: false },
    ]);
    expect(cwEdited.labelWrites).toEqual([["novo"]]);
  });

  test("a replay that only owes the memory arms nothing, and the first pass of the same message does", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD, FAINTED, { owesMemoryOnly: true });
    expect(await jobFor(conv)).toBeNull();
    await deliver(conv, HELD);
    expect((await jobFor(conv))?.status).toBe("PENDING");
  });

  test("an inbox bound to another agent since the arming is not screened, nor is a row that names no agent", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const job = await claimed(conv);
    const other = await suDb.agent.create({
      data: {
        tenantId,
        name: "Outro",
        systemPrompt: "x",
        enabled: true,
        mode: "production",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: AGENT_SETTINGS as never,
      },
      select: { id: true },
    });
    const inbox = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_ID },
      select: { id: true },
    });
    await suDb.inbox.update({
      where: { id: inbox.id },
      data: { agentId: other.id },
    });
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j = judge("trip");
    const rebound = await afterTransferScreenHandler(job, appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
    });
    await suDb.inbox.update({ where: { id: inbox.id }, data: { agentId } });
    await suDb.agent.delete({ where: { id: other.id } });
    expect(rebound).toEqual({ outcome: "done" });
    const { agentId: _armed, ...nameless } = job.payload;
    const unnamed = await afterTransferScreenHandler(
      { ...job, payload: nameless },
      appDb,
      { makeClient: cw.makeClient, makeModel: j.makeModel },
    );
    expect(unnamed).toEqual({ outcome: "done" });
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
  });

  test("a live read that does not state the assignee is unreadable: the job fails for a retry and screens nothing", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      conversationRaw: () => {
        const { meta: _meta, ...rest } = conversation(conv, HELD);
        return rest;
      },
    });
    const j = judge("trip");
    let thrown: unknown;
    try {
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
      });
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Error | undefined)?.message).toContain("did not read");
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
  });

  test("the label is merged inside the conversation's label queue, behind a write already there", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      labels: ["vip"],
    });
    let release: () => void = () => {};
    const holding = withConversationLabels(
      tenantId,
      conv,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const running = afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
    });
    // The note is posted before the label step: once it is there, the job is at the queue.
    for (let i = 0; i < 200 && cw.sent.length < 2; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(cw.sent).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 30));
    expect(cw.labelWrites).toEqual([]);
    release();
    await holding;
    await running;
    expect(cw.labelWrites).toEqual([["vip", LABEL]]);
  });

  test("a customer who keeps typing does not push the screening past the debounce ceiling", async () => {
    const conv = ++convSeq;
    const agent = {
      enabled: true,
      mode: "production",
      settings: {
        ...AGENT_SETTINGS,
        debounce: { enabled: true, windowSeconds: 4, maxWindowSeconds: 10 },
      },
    };
    const t0 = Date.parse("2026-11-29T17:00:00Z");
    const arm = (at: number) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        agent,
        base: appDb,
        now: () => new Date(at),
      });
    const runAt = async () => (await jobFor(conv))?.runAt.getTime() ?? 0;
    expect(await arm(t0)).toBe(true);
    expect(await runAt()).toBe(t0 + 4_000);
    await arm(t0 + 3_000);
    expect(await runAt()).toBe(t0 + 7_000);
    await arm(t0 + 6_000);
    await arm(t0 + 9_000);
    // Ten seconds from the first message, however many followed.
    expect(await runAt()).toBe(t0 + 10_000);
    expect((await jobFor(conv))?.payload).toMatchObject({ burstStartedAt: t0 });
    // Past the ceiling it runs now, never in the past and never later.
    await arm(t0 + 12_000);
    expect(await runAt()).toBe(t0 + 12_000);
    // A row that is not waiting is finished business: the next message opens a new burst.
    await suDb.schedulerJob.updateMany({
      where: {
        tenantId,
        kind: "AFTER_TRANSFER_SCREEN",
        dedupeKey: afterTransferDedupeKey(instanceId, conv),
      },
      data: { status: "DONE" },
    });
    await arm(t0 + 60_000);
    expect(await runAt()).toBe(t0 + 64_000);
  });

  describe("a reservation nobody settled", () => {
    const at = new Date("2026-11-29T18:00:00Z");
    const reserve = async (conv: number, pending: Date) => {
      const c = await convRow(conv);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { afterTransferNoticePendingAt: pending },
      });
      return c.id;
    };
    const sentAs = (id: number, sendId: string, isPrivate = false) =>
      row(id, 1, isPrivate ? "nota" : NOTICE, {
        private: isPrivate,
        content_attributes: { [CHATWOOT_SEND_ID_KEY]: sendId },
      });

    test("younger than the grace: another run may be sending, so the job waits it out with no screening", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const pending = new Date(at.getTime() - 20_000);
      await reserve(conv, pending);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      const j = judge("trip");
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(out).toEqual({
        outcome: "reschedule",
        runAt: new Date(pending.getTime() + AFTER_TRANSFER_SEND_GRACE_MS),
      });
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticePendingAt).toEqual(
        pending,
      );
    });

    test("taken by another run while this one screened: nothing is sent, and the job comes back after the grace", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const pending = new Date(at.getTime() - 1_000);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: trippingAfter(() => reserve(conv, pending)),
        now: () => at,
      });
      expect(out).toEqual({
        outcome: "reschedule",
        runAt: new Date(pending.getTime() + AFTER_TRANSFER_SEND_GRACE_MS),
      });
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    });

    test("older, and its send is on the conversation: the notice landed, so it is stamped and not sent again, and the note is posted", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const pending = new Date(at.getTime() - 5 * 60_000);
      const dbId = await reserve(conv, pending);
      const id = afterTransferSendId(dbId, pending);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        // The customer wrote again after the notice that landed.
        messages: [...transferred, sentAs(4, id), row(5, 0, "ainda desmaiado")],
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.sent.filter((m) => !m.private)).toEqual([]);
      expect(cw.sent.filter((m) => m.private)).toHaveLength(1);
      expect(cw.sendIds).toEqual([`${id}:note`]);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(pending);
      expect(after.afterTransferNoticePendingAt).toBeNull();
      expect((await noticeLines(conv)).at(-1)?.detail).toMatchObject({
        outcome: "notice_sent",
        recovered: true,
      });
    });

    test("older, with its send and its note both on the conversation: nothing is posted again", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const pending = new Date(at.getTime() - 5 * 60_000);
      const dbId = await reserve(conv, pending);
      const id = afterTransferSendId(dbId, pending);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, id),
          sentAs(5, `${id}:note`, true),
          row(6, 0, "ainda desmaiado"),
        ],
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toEqual(pending);
    });

    test("older, and no such send on the conversation: the run died before sending, so this one takes it over and sends", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const pending = new Date(at.getTime() - AFTER_TRANSFER_SEND_GRACE_MS);
      const dbId = await reserve(conv, pending);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        // Another notice's send id, from another reservation, proves nothing about this one.
        messages: [
          sentAs(0, afterTransferSendId(dbId, new Date(0))),
          ...transferred,
        ],
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.sent.filter((m) => !m.private)).toEqual([
        { text: NOTICE, private: false },
      ]);
      expect(cw.sendIds[0]).toBe(afterTransferSendId(dbId, at));
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(at);
      expect(after.afterTransferNoticePendingAt).toBeNull();
    });
  });
});
