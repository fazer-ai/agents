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
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { flushDebounceJob } from "@/modules/debounce/handler";
import {
  AFTER_TRANSFER_BURST_MAX,
  afterTransferDedupeKey,
  afterTransferScreenHandler,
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

async function deliver(convId: number, held: Held, content = FAINTED) {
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
// changes status or assignee, so a job that reached for one would throw.
function fakeChatwoot(opts: {
  convId: number;
  held: Held;
  messages: unknown[];
  labels?: string[];
  failSend?: boolean;
}) {
  const sent: Array<{ text: string; private: boolean }> = [];
  const labelWrites: string[][] = [];
  let token = "";
  const makeClient = (async (config: { botToken?: string }) => {
    token = config.botToken ?? "";
    return {
      getConversation: async () => conversation(opts.convId, opts.held),
      getMessages: async () => opts.messages,
      sendMessage: async (
        _conv: number,
        text: string,
        o?: { private?: boolean },
      ) => {
        if (opts.failSend && !o?.private) throw new Error("chatwoot 502");
        sent.push({ text, private: o?.private === true });
        return {};
      },
      sendPrivateNote: async (_conv: number, text: string) => {
        sent.push({ text, private: true });
        return {};
      },
      getConversationLabels: async () => opts.labels ?? [],
      setConversationLabels: async (_conv: number, labels: string[]) => {
        labelWrites.push(labels);
        return {};
      },
    } as unknown as ChatwootClient;
  }) as never;
  return { sent, labelWrites, makeClient, token: () => token };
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
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    const up = fakeChatwoot({ convId: conv, held, messages: transferred });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: up.makeClient,
      makeModel: judge("trip").makeModel,
    });
    expect(up.sent.filter((m) => !m.private)).toHaveLength(1);
  });
});
