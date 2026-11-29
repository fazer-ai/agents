import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import {
  assertSettingsAfterTransferNotice,
  dropUnusableImportedSettingsInPlace,
  InvalidSettingsValueError,
} from "@/modules/agents/service";
import {
  ChatwootApiError,
  type ChatwootClient,
} from "@/modules/chatwoot/client";
import { CHATWOOT_SEND_ID_KEY } from "@/modules/chatwoot/constants";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { flushDebounceJob } from "@/modules/debounce/handler";
import {
  armDebounce,
  debounceDedupeKey,
  readFirstMessageId,
} from "@/modules/debounce/service";
import { readDebounceConfig } from "@/modules/debounce/settings";
import {
  AFTER_TRANSFER_BURST_MAX,
  AFTER_TRANSFER_SEND_GRACE_MS,
  afterTransferAuthKey,
  afterTransferDedupeKey,
  afterTransferScreenHandler,
  afterTransferSendId,
  armAfterTransferScreen,
  noticeScreeningConfig,
  retireAfterTransferScreenAtReset,
  screeningPolicyKey,
  unansweredBurst,
  withTheTeam,
} from "@/modules/guardrails/after-transfer";
import { inputScreeningCallsProvider } from "@/modules/guardrails/gate";
import {
  afterTransferNoticeActive,
  readGuardrailsConfig,
} from "@/modules/guardrails/settings";
import {
  type ClaimedJob,
  retireJobsByDedupeKey,
} from "@/modules/scheduler/service";
import type { spendCeilingVerdict } from "@/modules/spend-ceiling/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import { until } from "../utils/poll";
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

describe("what decides the verdict", () => {
  const key = (guardrails: Record<string, unknown>) =>
    screeningPolicyKey(readGuardrailsConfig({ guardrails }));
  const base = noticeSettings({ customPolicy: "P" });

  test("the notice's own text, label and interval do not, and neither does the input action", () => {
    expect(
      key({
        ...base,
        input: {
          ...base.input,
          action: "silent",
          afterTransfer: {
            enabled: true,
            message: "outro texto",
            label: "outra",
            intervalMinutes: 5,
          },
        },
      }),
    ).toBe(key(base));
  });

  test("the output direction and the other reviewers do not either", () => {
    expect(
      key({
        ...base,
        output: { enabled: true, templateMessage: "outra resposta" },
        turnReview: { enabled: true },
        factualGrounding: { enabled: true },
      }),
    ).toBe(key(base));
  });

  test("the judge's model does, and so does the classifier", () => {
    expect(key({ ...base, model: "outro-modelo" })).not.toBe(key(base));
    expect(key({ ...base, classifier: "decisions" })).not.toBe(key(base));
  });

  test("a check switched off and a policy rewritten do", () => {
    expect(key({ ...base, customPolicy: "Q" })).not.toBe(key(base));
    expect(
      key({
        ...base,
        input: { ...base.input, checks: { toxicity: false } },
      }),
    ).not.toBe(
      key({
        ...base,
        input: { ...base.input, checks: { toxicity: true } },
      }),
    );
  });
});

describe("one asking of the contact gate", () => {
  test("is one text of one message of one conversation of one instance", () => {
    const keys = [
      afterTransferAuthKey(1n, 10, 100, "a"),
      afterTransferAuthKey(1n, 10, 101, "a"),
      afterTransferAuthKey(1n, 11, 100, "a"),
      afterTransferAuthKey(2n, 10, 100, "a"),
      // A voice note asked about by its caption, and again once its words arrived.
      afterTransferAuthKey(1n, 10, 100, "a\nb"),
    ];
    expect(new Set(keys).size).toBe(5);
    expect(afterTransferAuthKey(1n, 10, 100, "a")).toBe(keys[0] as string);
    // The key travels in logs and flight maps: it does not carry what the customer said.
    expect(afterTransferAuthKey(1n, 10, 100, FAINTED)).not.toContain(
      "desmaiou",
    );
  });
});

describe("whether a screening would reach a provider", () => {
  const cfg = (guardrails: Record<string, unknown>) =>
    readGuardrailsConfig({ guardrails });

  test("needs both switches, something to ask and a key", () => {
    const g = cfg(noticeSettings());
    expect(inputScreeningCallsProvider(g, "sk")).toBe(true);
    expect(inputScreeningCallsProvider(g, "")).toBe(false);
    expect(
      inputScreeningCallsProvider(
        cfg(noticeSettings({ enabled: false })),
        "sk",
      ),
    ).toBe(false);
  });

  test("a chat judge with no endpoint for its provider would not build, and is not the budget's to refuse", () => {
    const g = (over: Record<string, unknown> = {}) =>
      cfg(
        noticeSettings({ provider: "openai-compatible", model: "m", ...over }),
      );
    expect(inputScreeningCallsProvider(g(), "sk")).toBe(false);
    expect(inputScreeningCallsProvider(g(), "sk", "http://llm.test/v1")).toBe(
      true,
    );
    expect(
      inputScreeningCallsProvider(g({ baseURL: "http://llm.test/v1" }), "sk"),
    ).toBe(true);
    // The classification API is not built from that provider.
    expect(
      inputScreeningCallsProvider(g({ classifier: "decisions" }), "sk"),
    ).toBe(
      inputScreeningCallsProvider(
        cfg(noticeSettings({ classifier: "decisions" })),
        "sk",
      ),
    );
  });

  test("under the Decisions classifier, a check that asks nothing is nothing to pay for", () => {
    const only = (competitors: string[]) =>
      cfg({
        ...noticeSettings(),
        classifier: "decisions",
        competitors,
        input: {
          ...noticeSettings().input,
          checks: {
            toxicity: false,
            unsafeContent: false,
            competitorMentions: true,
            promptAdherence: false,
          },
        },
      });
    expect(inputScreeningCallsProvider(only([]), "sk")).toBe(false);
    expect(inputScreeningCallsProvider(only(["Rival"]), "sk")).toBe(true);
  });
});

describe("an imported agent", () => {
  const bag = (afterTransfer: Record<string, unknown>) => ({
    guardrails: { enabled: true, input: { enabled: true, afterTransfer } },
  });

  test("with the notice on and no text has it switched off, and the import names the field", () => {
    for (const message of [undefined, "", "  "]) {
      const settings = bag({ enabled: true, message, label: "x" });
      const dropped = dropUnusableImportedSettingsInPlace(settings);
      expect(dropped.paths).toEqual(["guardrails.input.afterTransfer.enabled"]);
      expect(settings.guardrails.input.afterTransfer).toMatchObject({
        enabled: false,
        label: "x",
      });
      // What is stored is what a later save accepts.
      assertSettingsAfterTransferNotice(settings);
    }
  });

  test("with a usable notice, or with it off, is stored as it came", () => {
    for (const afterTransfer of [
      { enabled: true, message: NOTICE },
      { enabled: false, message: "" },
    ]) {
      const settings = bag(afterTransfer);
      expect(dropUnusableImportedSettingsInPlace(settings).paths).toEqual([]);
      expect(settings.guardrails.input.afterTransfer).toEqual(afterTransfer);
    }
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

  test("a reaction answers nothing, whoever sent it: an operator's emoji does not end the run", () => {
    const reaction = { content_attributes: { is_reaction: true } };
    expect(
      burst([
        row(1, 1, "Vou te transferir."),
        row(2, 0, FAINTED),
        row(3, 1, "👍", reaction),
        row(4, 0, "❤️", reaction),
      ]),
    ).toBe(FAINTED);
  });

  test("a voice note sent with a caption is read by both, and the same words are not read twice", () => {
    const audio = (transcribed_text: string) => ({
      attachments: [{ id: 1, file_type: "audio", meta: { transcribed_text } }],
    });
    expect(
      burst([
        row(1, 1, "Vou te transferir."),
        row(2, 0, "escuta isso", audio(FAINTED)),
        row(3, 0, " ", audio("estou com falta de ar")),
        row(4, 0, "alô", audio("alô")),
      ]),
    ).toBe(`escuta isso\n${FAINTED}\nestou com falta de ar\nalô`);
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
  await deliverEvent(
    convId,
    held,
    { event: "message_created", id: messageSeq, content },
    replay,
  );
  return messageSeq;
}

let eventSeq = 0;
async function deliverEvent(
  convId: number,
  held: Held,
  message: Record<string, unknown> & { event: string; id: number },
  replay: { owesMemoryOnly?: boolean } = {},
  contactAuthFetch?: typeof fetch,
) {
  eventSeq += 1;
  const n = normalizeChatwootEvent({
    private: false,
    message_type: "incoming",
    sender: { id: 77, name: "Cliente", type: null },
    conversation: conversation(convId, held),
    ...message,
  });
  if (!n) throw new Error("payload did not normalize");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      deliveryId: `at-${process.pid}-${eventSeq}`,
      event: message.event,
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
      ...(contactAuthFetch ? { contactAuthFetch } : {}),
      makeModel: () => {
        throw new Error("the webhook runs no model: the job does");
      },
    },
  });
}

const jobFor = (convId: number) =>
  suDb.schedulerJob.findFirst({
    where: {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN",
      dedupeKey: afterTransferDedupeKey(instanceId, convId),
    },
  });

// The row as the worker would claim it. The fake conversations number their messages from 1, not
// from the delivered message's id, so the burst's first message is named here: 1 unless a test is
// about the bound.
async function claimed(
  convId: number,
  fromMessageId: number | null = 1,
): Promise<ClaimedJob> {
  const job = await jobFor(convId);
  if (!job) throw new Error("the screening was not armed");
  // Claimed for real: the reservation asks the row whether this claim is still its own.
  await suDb.schedulerJob.update({
    where: { id: job.id },
    data: { status: "CLAIMED" },
  });
  const { fromMessageId: _armed, ...rest } = job.payload as Record<
    string,
    unknown
  >;
  return {
    id: job.id,
    tenantId,
    kind: "AFTER_TRANSFER_SCREEN",
    payload: fromMessageId === null ? rest : { ...rest, fromMessageId },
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
  // The error a public send throws.
  failSend?: () => Error;
  // Runs on each read of the messages, with the `after` it asked for.
  onRead?: (after: number | null) => Promise<unknown>;
  // Runs when the team's note is posted, to look at the row at that moment.
  onPrivateNote?: () => Promise<void>;
  // Runs when the conversation's labels are read, before they are answered.
  onLabelsRead?: () => Promise<unknown>;
  // What the conversation read returns instead, for a body that states no assignee.
  conversationRaw?: () => unknown;
}) {
  const sent: Array<{ text: string; private: boolean }> = [];
  const sendIds: Array<string | undefined> = [];
  const labelWrites: string[][] = [];
  const reads: Array<number | null> = [];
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
      // Chatwoot's own paging: the newest 20, or up to 100 after an id, oldest first.
      getMessages: async (_conv: number, o?: { after?: number }) => {
        const all = (
          typeof opts.messages === "function" ? opts.messages() : opts.messages
        ) as Array<{ id: number }>;
        reads.push(o?.after ?? null);
        await opts.onRead?.(o?.after ?? null);
        return o?.after === undefined
          ? all.slice(-20)
          : all.filter((m) => m.id > (o.after as number)).slice(0, 100);
      },
      sendMessage: async (
        _conv: number,
        text: string,
        o?: { private?: boolean; sendId?: string },
      ) => {
        if (opts.failSend && !o?.private) throw opts.failSend();
        sent.push({ text, private: o?.private === true });
        sendIds.push(o?.sendId);
        return {};
      },
      sendPrivateNote: async (
        _conv: number,
        text: string,
        o?: { sendId?: string },
      ) => {
        await opts.onPrivateNote?.();
        sent.push({ text, private: true });
        sendIds.push(o?.sendId);
        return {};
      },
      getConversationLabels: async () => {
        await opts.onLabelsRead?.();
        return opts.labels ?? [];
      },
      setConversationLabels: async (_conv: number, labels: string[]) => {
        labelWrites.push(labels);
        return {};
      },
    } as unknown as ChatwootClient;
  }) as never;
  return { sent, sendIds, labelWrites, reads, makeClient, token: () => token };
}

// The app's database, with `before` run ahead of every scoped transaction: what changes between
// two of the job's own statements, where no network call stands.
function beforeEachTransaction(before: () => Promise<void>): PrismaClient {
  return new Proxy(appDb, {
    get(target, key) {
      if (key !== "$extends") return Reflect.get(target, key, target);
      return (...args: unknown[]) => {
        const extended = (
          target.$extends as (...a: unknown[]) => Record<string, unknown>
        )(...args);
        return new Proxy(extended, {
          get(ext, k) {
            if (k !== "$transaction") return Reflect.get(ext, k, ext);
            return async (...a: unknown[]) => {
              await before();
              return (ext.$transaction as (...x: unknown[]) => unknown)(...a);
            };
          },
        });
      };
    },
  }) as PrismaClient;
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
      afterTransferNoticePendingAgentId: true,
      afterTransferNoticePendingAt: true,
      afterTransferNoticePendingAfter: true,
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
      // The message that met the closed gate: the screening reads nothing older.
      fromMessageId: messageSeq,
      armed: [[messageSeq, messageSeq]],
      lateMessageIds: [],
    });
    const first = messageSeq;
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
    // The burst keeps its first message as the bound, however many joined it.
    expect((await jobFor(conv))?.payload).toMatchObject({
      fromMessageId: first,
      armed: [
        [first, first],
        [messageSeq - 1, messageSeq - 1],
        [messageSeq, messageSeq],
      ],
    });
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
          firstMessageId: 2,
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
    const armedAt = Date.now();
    const armed = await jobFor(conv);
    expect(armed?.status).toBe("PENDING");
    // The burst already waited out its window in the flush: the screening runs now, not a second
    // window later.
    expect(armed?.runAt.getTime()).toBeLessThanOrEqual(armedAt);
    // And it reads from the burst's own first message, as the debounce recorded it.
    expect(armed?.payload).toMatchObject({ fromMessageId: 2, armed: [[2, 3]] });
  });

  test("the debounce records the first message of its burst, across the arms that join it", async () => {
    const threadId = `${tenantId}:${instanceId}:first-${process.pid}`;
    const cfg = readDebounceConfig(AGENT_SETTINGS);
    const arm = (lastMessageId: number | undefined, at: number) =>
      armDebounce({
        tenantId,
        threadId,
        agentBotId: BOT_ID,
        cfg,
        ...(lastMessageId === undefined ? {} : { lastMessageId }),
        base: appDb,
        now: new Date(at),
      });
    const payload = async () =>
      (
        await suDb.schedulerJob.findFirstOrThrow({
          where: {
            tenantId,
            kind: "DEBOUNCE",
            dedupeKey: debounceDedupeKey(threadId),
          },
        })
      ).payload;
    const t0 = Date.parse("2026-11-29T22:00:00Z");
    await arm(10, t0);
    await arm(11, t0 + 1_000);
    await arm(undefined, t0 + 2_000);
    expect(readFirstMessageId(await payload())).toBe(10);
    // A flush in flight can be superseded by the very message that re-arms it, without answering:
    // the first message stays, while the high-water id starts over with the new burst.
    await suDb.schedulerJob.updateMany({
      where: {
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: debounceDedupeKey(threadId),
      },
      data: { status: "CLAIMED" },
    });
    await arm(12, t0 + 3_000);
    expect(readFirstMessageId(await payload())).toBe(10);
    // A burst that is finished business starts over.
    await suDb.schedulerJob.updateMany({
      where: {
        tenantId,
        kind: "DEBOUNCE",
        dedupeKey: debounceDedupeKey(threadId),
      },
      data: { status: "DONE" },
    });
    await arm(15, t0 + 60_000);
    expect(readFirstMessageId(await payload())).toBe(15);
    expect(readFirstMessageId({})).toBeNull();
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

  test("a send Chatwoot provably refused gives the reservation back, so the retry sends", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const down = fakeChatwoot({
      convId: conv,
      held,
      messages: transferred,
      failSend: () => new ChatwootApiError(422, "/messages", "refused"),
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
    expect(thrown).toBeInstanceOf(ChatwootApiError);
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

  test("a send that failed without proof it was refused keeps the reservation, and the retries ask Chatwoot for it by id", async () => {
    const conv = ++convSeq;
    const held: Held = { assigneeType: "User", status: "open" };
    await deliver(conv, held);
    const t0 = new Date("2026-11-29T20:00:00Z");
    for (const failure of [
      () => new Error("The operation timed out."),
      () => new ChatwootApiError(502, "/messages", "bad gateway"),
    ]) {
      const c = await convRow(conv);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { afterTransferNoticePendingAt: null },
      });
      const lost = fakeChatwoot({
        convId: conv,
        held,
        messages: transferred,
        failSend: failure,
      });
      let thrown: unknown;
      try {
        await afterTransferScreenHandler(await claimed(conv), appDb, {
          makeClient: lost.makeClient,
          makeModel: judge("trip").makeModel,
          now: () => t0,
        });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      const kept = await convRow(conv);
      expect(kept.afterTransferNoticePendingAt).toEqual(t0);
      expect(kept.afterTransferNoticeAt).toBeNull();
    }
    const dbId = (await convRow(conv)).id;
    // The scheduler's own retry, two seconds later: the send may still be landing.
    const soon = fakeChatwoot({ convId: conv, held, messages: transferred });
    const j1 = judge("trip");
    expect(
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: soon.makeClient,
        makeModel: j1.makeModel,
        now: () => new Date(t0.getTime() + 2_000),
      }),
    ).toEqual({
      outcome: "reschedule",
      runAt: new Date(t0.getTime() + AFTER_TRANSFER_SEND_GRACE_MS),
      payloadPatch: { sendWaits: 1 },
    });
    expect(j1.calls()).toBe(0);
    expect(soon.sent).toEqual([]);
    // Past the grace, and the send did land: it is the newest message, nothing is unanswered, and
    // the notice is stamped, noted and labelled without being sent again or screened again.
    const landed = fakeChatwoot({
      convId: conv,
      held,
      messages: [
        ...transferred,
        row(4, 1, NOTICE, {
          content_attributes: {
            [CHATWOOT_SEND_ID_KEY]: afterTransferSendId(dbId, t0),
          },
        }),
      ],
    });
    const j2 = judge("trip");
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: landed.makeClient,
      makeModel: j2.makeModel,
      now: () => new Date(t0.getTime() + AFTER_TRANSFER_SEND_GRACE_MS),
    });
    expect(j2.calls()).toBe(0);
    expect(landed.sent.filter((m) => !m.private)).toEqual([]);
    expect(landed.sent.filter((m) => m.private)).toHaveLength(1);
    expect(landed.labelWrites).toEqual([[LABEL]]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticeAt).toEqual(t0);
    expect(after.afterTransferNoticePendingAt).toBeNull();
  });

  const HELD: Held = { assigneeType: "User", status: "open" };

  test("the notice travels under a send id that names its reservation, and the stamp is the reservation's", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const at = new Date("2026-11-29T16:00:00Z");
    let whileNoting: unknown = null;
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      onPrivateNote: async () => {
        const r = await convRow(conv);
        whileNoting = {
          pending: r.afterTransferNoticePendingAt,
          after: r.afterTransferNoticePendingAfter,
          stamped: r.afterTransferNoticeAt,
        };
      },
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
      now: () => at,
    });
    const after = await convRow(conv);
    const id = afterTransferSendId(after.id, at);
    expect(cw.sendIds).toEqual([id, afterTransferSendId(after.id, at, "note")]);
    // Opaque to the contact, who can read a message's attributes in the widget: no row id, and
    // nothing that says what kind of message this was.
    for (const sendId of cw.sendIds)
      expect(sendId).toMatch(/^engine:[0-9a-f]{32}$/);
    expect(new Set(cw.sendIds).size).toBe(2);
    expect(afterTransferSendId(after.id, new Date(at.getTime() + 1))).not.toBe(
      id,
    );
    expect(afterTransferSendId(after.id + 1n, at)).not.toBe(id);
    expect(after.afterTransferNoticeAt).toEqual(at);
    expect(after.afterTransferNoticePendingAt).toBeNull();
    expect(after.afterTransferNoticePendingAfter).toBeNull();
    // The reservation stood, with the newest message as its boundary, until the team was told.
    expect(whileNoting).toEqual({ pending: at, after: 3, stamped: null });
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
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        more = true;
      }),
    });
    expect(out).toMatchObject({ outcome: "reschedule" });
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
    // Reserved when message 3 was the newest on the conversation.
    const reserve = async (conv: number, pending: Date, after = 3) => {
      const c = await convRow(conv);
      await suDb.conversation.update({
        where: { id: c.id },
        data: {
          afterTransferNoticePendingAt: pending,
          afterTransferNoticePendingAfter: after,
        },
      });
      return c.id;
    };
    const sentAs = (id: number, sendId: string, isPrivate = false) =>
      row(id, 1, isPrivate ? "nota" : NOTICE, {
        private: isPrivate,
        content_attributes: { [CHATWOOT_SEND_ID_KEY]: sendId },
      });
    const OLD = new Date(at.getTime() - 5 * 60_000);
    const noteId = (dbId: bigint, pending: Date) =>
      afterTransferSendId(dbId, pending, "note");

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
        payloadPatch: { sendWaits: 1 },
      });
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      expect(cw.reads).toEqual([]);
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
        payloadPatch: { sendWaits: 1 },
      });
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    });

    test("older, and its send is the newest message: noted, labelled and stamped with no screening, even with the notice switched off since", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const id = afterTransferSendId(dbId, OLD);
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
      let whileNoting = null as Date | null;
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [...transferred, sentAs(4, id)],
        onPrivateNote: async () => {
          whileNoting = (await convRow(conv)).afterTransferNoticePendingAt;
        },
      });
      const j = judge("trip");
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      await setAgent({ settings: AGENT_SETTINGS });
      expect(out).toEqual({ outcome: "done" });
      expect(j.calls()).toBe(0);
      // Asked forward from the reservation's boundary, never from the newest page.
      expect(cw.reads).toEqual([3]);
      expect(cw.sent.filter((m) => !m.private)).toEqual([]);
      expect(cw.sent.filter((m) => m.private)).toHaveLength(1);
      expect(cw.sendIds).toEqual([noteId(dbId, OLD)]);
      expect(cw.labelWrites).toEqual([[LABEL]]);
      // The reservation outlives the note: a run that died here would find the note by its id.
      expect(whileNoting).toEqual(OLD);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(OLD);
      expect(after.afterTransferNoticePendingAt).toBeNull();
      expect(after.afterTransferNoticePendingAfter).toBeNull();
      expect((await noticeLines(conv)).at(-1)?.detail).toMatchObject({
        outcome: "notice_sent",
        recovered: true,
        noted: true,
      });
    });

    test("older, with its send and its note both on the conversation: nothing is posted again", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, afterTransferSendId(dbId, OLD)),
          sentAs(5, noteId(dbId, OLD), true),
          row(6, 0, "ainda desmaiado"),
        ],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      // Inside the interval of the notice just recovered: the newer message is not screened yet.
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toEqual(OLD);
    });

    test("recovered after the interval ran out, on a row a newer message armed: that message is screened and gets its own notice", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const longAgo = new Date(at.getTime() - 45 * 60_000);
      const dbId = await reserve(conv, longAgo);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, afterTransferSendId(dbId, longAgo)),
          sentAs(5, noteId(dbId, longAgo), true),
          row(6, 0, "ele desmaiou de novo"),
        ],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(j.calls()).toBe(1);
      expect(cw.sent.filter((m) => !m.private)).toEqual([
        { text: NOTICE, private: false },
      ]);
      expect(cw.sendIds[0]).toBe(afterTransferSendId(dbId, at));
      expect((await convRow(conv)).afterTransferNoticeAt).toEqual(at);
    });

    // A conversation that moved on: `count` messages, `gapSeconds` apart, from `from`.
    const movedOn = (
      first: number,
      count: number,
      from: Date,
      gapSeconds: number,
    ) =>
      Array.from({ length: count }, (_, i) =>
        row(first + i, i % 2 === 0 ? 0 : 1, `m${i}`, {
          created_at: Math.floor(from.getTime() / 1000) + gapSeconds * (i + 1),
        }),
      );

    test("older, with hundreds of messages since: the send is found right after its boundary, in one read", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, afterTransferSendId(dbId, OLD)),
          sentAs(5, noteId(dbId, OLD), true),
          ...movedOn(6, 400, OLD, 1),
        ],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(cw.reads).toEqual([3]);
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(OLD);
      expect(after.afterTransferNoticePendingAt).toBeNull();
    });

    test("older, with the note a batch later than the notice: the walk goes on for it and posts nothing twice", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, afterTransferSendId(dbId, OLD)),
          ...movedOn(5, 120, OLD, 1),
          sentAs(125, noteId(dbId, OLD), true),
          ...movedOn(126, 30, OLD, 1),
        ],
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.reads).toEqual([3, 103]);
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toEqual(OLD);
    });

    test("older, with a note a recovery posted hours later, or batches away: it is found, and not posted again", async () => {
      const LATER = new Date(OLD.getTime() + 3 * 3_600_000);
      const hours = ++convSeq;
      await deliver(hours, HELD);
      const dbId = await reserve(hours, OLD);
      const cw = fakeChatwoot({
        convId: hours,
        held: HELD,
        messages: [
          ...transferred,
          sentAs(4, afterTransferSendId(dbId, OLD)),
          // Well past the reservation: proof that a send is not coming, and none about the note.
          ...movedOn(5, 150, LATER, 1),
          sentAs(155, noteId(dbId, OLD), true),
        ],
      });
      await afterTransferScreenHandler(await claimed(hours), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.reads).toEqual([3, 103]);
      expect(cw.sent).toEqual([]);
      expect((await convRow(hours)).afterTransferNoticeAt).toEqual(OLD);

      // The notice in the last batch the run would read for a send, and the note two batches on.
      const far = ++convSeq;
      await deliver(far, HELD);
      const farId = await reserve(far, OLD);
      const cw2 = fakeChatwoot({
        convId: far,
        held: HELD,
        messages: [
          ...transferred,
          ...movedOn(4, 400, OLD, 0),
          sentAs(404, afterTransferSendId(farId, OLD)),
          ...movedOn(405, 250, OLD, 0),
          sentAs(655, noteId(farId, OLD), true),
        ],
      });
      await afterTransferScreenHandler(await claimed(far), appDb, {
        makeClient: cw2.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw2.reads).toEqual([3, 103, 203, 303, 403, 503, 603]);
      expect(cw2.sent).toEqual([]);
      expect((await convRow(far)).afterTransferNoticeAt).toEqual(OLD);
    });

    test("another agent's reservation, left across a rebind: stamped for the interval, with nothing of this agent's added", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      await suDb.conversation.update({
        where: { id: dbId },
        data: { afterTransferNoticePendingAgentId: agentId + 1_000_000n },
      });
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [...transferred, sentAs(4, afterTransferSendId(dbId, OLD))],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(cw.sent).toEqual([]);
      expect(cw.labelWrites).toEqual([]);
      expect(await noticeLines(conv)).toEqual([]);
      expect(j.calls()).toBe(0);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(OLD);
      expect(after.afterTransferNoticePendingAt).toBeNull();
      expect(after.afterTransferNoticePendingAgentId).toBeNull();

      // Its own reservation names it, from the moment it is taken.
      const own = ++convSeq;
      await deliver(own, HELD);
      let holder: bigint | null = null;
      const cw2 = fakeChatwoot({
        convId: own,
        held: HELD,
        messages: transferred,
        onPrivateNote: async () => {
          holder = (await convRow(own)).afterTransferNoticePendingAgentId;
        },
      });
      await afterTransferScreenHandler(await claimed(own), appDb, {
        makeClient: cw2.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(holder as bigint | null).toBe(agentId);
      expect((await convRow(own)).afterTransferNoticePendingAgentId).toBeNull();
    });

    test("older, and nothing after its boundary carries the send: it never went out, so the burst is screened and the notice sent", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          // Another reservation's send, from before the boundary, proves nothing about this one.
          sentAs(1, afterTransferSendId(dbId, new Date(0))),
          row(2, 1, "Vou te transferir."),
          row(3, 0, FAINTED),
        ],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      expect(cw.reads[0]).toBe(3);
      expect(j.calls()).toBe(1);
      expect(cw.sent.filter((m) => !m.private)).toEqual([
        { text: NOTICE, private: false },
      ]);
      expect(cw.sendIds[0]).toBe(afterTransferSendId(dbId, at));
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(at);
      expect(after.afterTransferNoticePendingAt).toBeNull();
    });

    test("older, and a full batch with no send ends on messages well past the reservation: the send is not coming", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        // A minute apart: the hundredth is more than an hour and a half after the reservation.
        messages: [...transferred, ...movedOn(4, 300, OLD, 60)],
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      // One batch settled it, and the job went on to its own screening (the newest page).
      expect(cw.reads.slice(0, 2)).toEqual([3, null]);
      expect((await convRow(conv)).afterTransferNoticePendingAt).not.toEqual(
        OLD,
      );
    });

    test("older, and five full batches all inside the reservation's own minutes: it cannot tell yet, saves how far it read, and the next run goes on from there", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          ...movedOn(4, 520, OLD, 0),
          sentAs(524, afterTransferSendId(dbId, OLD)),
          sentAs(525, noteId(dbId, OLD), true),
        ],
      });
      const j = judge("trip");
      const run = async () =>
        afterTransferScreenHandler(await claimed(conv), appDb, {
          makeClient: cw.makeClient,
          makeModel: j.makeModel,
          now: () => at,
        });
      let thrown: unknown;
      try {
        await run();
      } catch (e) {
        thrown = e;
      }
      expect((thrown as Error | undefined)?.message).toContain(
        "could not tell yet",
      );
      expect(cw.reads).toEqual([3, 103, 203, 303, 403]);
      expect(cw.sent).toEqual([]);
      const stuck = await convRow(conv);
      expect(stuck.afterTransferNoticePendingAt).toEqual(OLD);
      expect(stuck.afterTransferNoticePendingAfter).toBe(503);
      // The retry reads only what the first run did not.
      await run();
      expect(cw.reads.slice(5)).toEqual([503]);
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toEqual(OLD);
      expect(after.afterTransferNoticePendingAt).toBeNull();
    });

    test("a burst whose sends keep vanishing stops after three waits instead of judging forever", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      await reserve(conv, OLD);
      const job = await claimed(conv);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      const j = judge("trip");
      const out = await afterTransferScreenHandler(
        { ...job, payload: { ...job.payload, sendWaits: 3 } },
        appDb,
        { makeClient: cw.makeClient, makeModel: j.makeModel, now: () => at },
      );
      expect(out).toEqual({ outcome: "done" });
      expect(j.calls()).toBe(0);
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
      // One wait short of that, the same burst is still screened and sent.
      await reserve(conv, OLD);
      await afterTransferScreenHandler(
        { ...job, payload: { ...job.payload, sendWaits: 2 } },
        appDb,
        { makeClient: cw.makeClient, makeModel: j.makeModel, now: () => at },
      );
      expect(j.calls()).toBe(1);
      expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
    });

    test("a /reset that lands while Chatwoot is being asked about the reservation leaves no note and no label behind", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [...transferred, sentAs(4, afterTransferSendId(dbId, OLD))],
        // What the command does to this conversation, in its order: the job, then the row.
        onRead: async () => {
          await retireJobsByDedupeKey(
            tenantId,
            "AFTER_TRANSFER_SCREEN",
            afterTransferDedupeKey(instanceId, conv),
            appDb,
          );
          await suDb.conversation.update({
            where: { id: dbId },
            data: {
              afterTransferNoticePendingAt: null,
              afterTransferNoticePendingAfter: null,
            },
          });
        },
      });
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(out).toEqual({ outcome: "done" });
      expect(cw.sent).toEqual([]);
      expect(cw.labelWrites).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
    });

    test("a reservation the row no longer holds is nobody's to finish, even with the job still standing", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [...transferred, sentAs(4, afterTransferSendId(dbId, OLD))],
        onRead: () =>
          suDb.conversation.update({
            where: { id: dbId },
            data: { afterTransferNoticePendingAt: null },
          }),
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.sent).toEqual([]);
      expect(cw.labelWrites).toEqual([]);
    });

    test("the notice on the last row of the last batch a run reads: its note is looked for one batch further, and not posted twice", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [
          ...transferred,
          ...movedOn(4, 499, OLD, 0),
          sentAs(503, afterTransferSendId(dbId, OLD)),
          sentAs(504, noteId(dbId, OLD), true),
        ],
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(cw.reads).toEqual([3, 103, 203, 303, 403, 503]);
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticeAt).toEqual(OLD);
    });

    test("a run a /reset called off writes nothing, even over a reservation whose send landed", async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const dbId = await reserve(conv, OLD);
      const job = await claimed(conv);
      await retireJobsByDedupeKey(
        tenantId,
        "AFTER_TRANSFER_SCREEN",
        afterTransferDedupeKey(instanceId, conv),
        appDb,
      );
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: [...transferred, sentAs(4, afterTransferSendId(dbId, OLD))],
        labels: [],
      });
      const out = await afterTransferScreenHandler(job, appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      expect(out).toEqual({ outcome: "done" });
      expect(cw.sent).toEqual([]);
      expect(cw.labelWrites).toEqual([]);
      const after = await convRow(conv);
      expect(after.afterTransferNoticeAt).toBeNull();
      expect(after.afterTransferNoticePendingAt).toEqual(OLD);
    });
  });

  test("a run called off while the judge thought sends nothing", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(() =>
        retireJobsByDedupeKey(
          tenantId,
          "AFTER_TRANSFER_SCREEN",
          afterTransferDedupeKey(instanceId, conv),
          appDb,
        ),
      ),
    });
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
  });

  test("a conversation that moved to another inbox is neither screened nor notified, before the judge or after it", async () => {
    const elsewhere = (conv: number) => ({
      ...conversation(conv, HELD),
      inbox_id: INBOX_ID + 7,
    });
    const before = ++convSeq;
    await deliver(before, HELD);
    const j1 = judge("trip");
    const cw1 = fakeChatwoot({
      convId: before,
      held: HELD,
      messages: transferred,
      conversationRaw: () => elsewhere(before),
    });
    await afterTransferScreenHandler(await claimed(before), appDb, {
      makeClient: cw1.makeClient,
      makeModel: j1.makeModel,
    });
    expect(j1.calls()).toBe(0);
    expect(cw1.sent).toEqual([]);

    const during = ++convSeq;
    await deliver(during, HELD);
    let moved = false;
    const cw2 = fakeChatwoot({
      convId: during,
      held: HELD,
      messages: transferred,
      conversationRaw: () =>
        moved ? elsewhere(during) : conversation(during, HELD),
    });
    await afterTransferScreenHandler(await claimed(during), appDb, {
      makeClient: cw2.makeClient,
      makeModel: trippingAfter(async () => {
        moved = true;
      }),
    });
    expect(cw2.sent).toEqual([]);
    expect((await convRow(during)).afterTransferNoticePendingAt).toBeNull();
  });

  test("the contact gate is asked per message, and a message it refuses never reaches the judge", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        contactAuth: {
          enabled: true,
          url: "https://203.0.113.9:9443/check",
          method: "POST",
          includeMessageText: true,
          mode: "perMessage",
        },
      },
    });
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const contactId = (await convRow(conv)).contactId;
    if (contactId === null) throw new Error("no mirrored contact");
    await suDb.contact.update({
      where: { id: contactId },
      data: { phone: "+5511988887777" },
    });
    const SECRET_TEXT = "minha senha é 4471, ele desmaiou";
    const asked: string[] = [];
    // The endpoint refuses the message that carries the word, and allows the other.
    const contactAuthFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      asked.push(body);
      return new Response(
        JSON.stringify({ authorized: !body.includes("senha") }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const seen: string[] = [];
    const makeModel = (() =>
      guardrailModel(async (msgs) => {
        seen.push(JSON.stringify(msgs));
        return {
          content: JSON.stringify({
            violated: true,
            categories: ["emergência"],
            rationale: RATIONALE,
          }),
        };
      })) as never;
    const messages = [
      row(1, 1, "Vou te transferir."),
      row(2, 0, SECRET_TEXT),
      row(3, 0, "estou com falta de ar"),
    ];
    const cw = fakeChatwoot({ convId: conv, held: HELD, messages });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel,
      contactAuthFetch,
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("senha");
    expect(asked[1]).toContain("falta de ar");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("falta de ar");
    expect(seen[0]).not.toContain("senha");
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
    // One line for the run, and it is the refusal.
    const lines = await flowLogRows(suDb, {
      where: {
        tenantId,
        stage: "contact_auth",
        conversationId: (await convRow(conv)).id,
      },
      orderBy: { id: "asc" },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.detail).toMatchObject({ outcome: "denied" });

    // With every message refused, nothing is screened.
    const none = ++convSeq;
    await deliver(none, HELD);
    const cwNone = fakeChatwoot({
      convId: none,
      held: HELD,
      messages: [row(1, 0, SECRET_TEXT)],
    });
    await afterTransferScreenHandler(await claimed(none), appDb, {
      makeClient: cwNone.makeClient,
      makeModel,
      contactAuthFetch,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(seen).toHaveLength(1);
    expect(cwNone.sent).toEqual([]);
  });

  test("past the channel's 24h window the notice could not be delivered, so nothing is screened or sent", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const inbox = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: INBOX_ID },
      select: { id: true, channelType: true, provider: true },
    });
    await suDb.inbox.update({
      where: { id: inbox.id },
      data: { channelType: "Channel::Whatsapp", provider: "whatsapp_cloud" },
    });
    const c = await convRow(conv);
    const at = new Date("2026-11-30T12:00:00Z");
    const run = async (lastInboundAt: Date) => {
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastInboundAt },
      });
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      const j = judge("trip");
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
        now: () => at,
      });
      return { calls: j.calls(), sent: cw.sent.filter((m) => !m.private) };
    };
    const closed = await run(new Date(at.getTime() - 25 * 3_600_000));
    const open = await run(new Date(at.getTime() - 23 * 3_600_000));
    await suDb.inbox.update({
      where: { id: inbox.id },
      data: { channelType: inbox.channelType, provider: inbox.provider },
    });
    expect(closed).toEqual({ calls: 0, sent: [] });
    expect(open.calls).toBe(1);
    expect(open.sent).toHaveLength(1);
  });

  test("a voice note's transcription arriving on a later update arms the screening again, once per message", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD, "");
    const heard = messageSeq;
    const finish = () =>
      suDb.schedulerJob.updateMany({
        where: {
          tenantId,
          kind: "AFTER_TRANSFER_SCREEN",
          dedupeKey: afterTransferDedupeKey(instanceId, conv),
        },
        data: { status: "DONE" },
      });
    // The screening its creation armed ran on a message with no words.
    await finish();
    const transcribed = (id: number) =>
      deliverEvent(conv, HELD, {
        event: "message_updated",
        id,
        content: "",
        attachments: [
          {
            id: 1,
            file_type: "audio",
            data_url: "https://chat.aviso.example/a.ogg",
            transcribed_text: FAINTED,
          },
        ],
      });
    await transcribed(heard);
    const armed = await jobFor(conv);
    expect(armed?.status).toBe("PENDING");
    expect(armed?.payload).toMatchObject({
      lateMessageIds: [heard],
      fromMessageId: heard,
    });
    // Chatwoot repeats the update: the same message arms nothing more.
    await finish();
    await transcribed(heard);
    expect((await jobFor(conv))?.status).toBe("DONE");
  });

  test("a screening armed by the flush runs now, and one armed for a late transcription is armed once per message", async () => {
    const conv = ++convSeq;
    const t0 = Date.parse("2026-11-29T21:00:00Z");
    const arm = (over: Record<string, unknown>) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        base: appDb,
        now: () => new Date(t0),
        ...over,
      });
    expect(await arm({ coalesced: true })).toBe(true);
    expect((await jobFor(conv))?.runAt.getTime()).toBe(t0);
    expect(await arm({})).toBe(true);
    expect((await jobFor(conv))?.runAt.getTime()).toBe(t0 + 4_000);
    // A transcription arms only for a message the row was armed for: none yet names 7.
    expect(await arm({ lateMessageId: 7 })).toBe(false);
    expect(await arm({ messageId: 7 })).toBe(true);
    expect(await arm({ messageId: 8 })).toBe(true);
    expect(await arm({ messageId: 8 })).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({
      fromMessageId: 7,
      armed: [
        [7, 7],
        [8, 8],
      ],
    });
    expect(await arm({ lateMessageId: 7, messageId: 7 })).toBe(true);
    expect(await arm({ lateMessageId: 7, messageId: 7 })).toBe(false);
    expect(await arm({ lateMessageId: 8, messageId: 8 })).toBe(true);
    // An ordinary message in between, and the first transcription repeated out of order: the row
    // still knows both.
    expect(await arm({ messageId: 9 })).toBe(true);
    expect(await arm({ lateMessageId: 7, messageId: 7 })).toBe(false);
    expect(await arm({ lateMessageId: 8, messageId: 8 })).toBe(false);
    expect((await jobFor(conv))?.payload).toMatchObject({
      fromMessageId: 7,
      lateMessageIds: [7, 8],
    });
    // A message nobody armed for: one the bot answered before the transfer, or one never seen.
    expect(await arm({ lateMessageId: 6, messageId: 6 })).toBe(false);
    expect(await arm({ lateMessageId: 10, messageId: 10 })).toBe(false);
    // A flush names a whole burst, and every message inside it is one the row was armed for.
    expect(
      await arm({ coalesced: true, messageId: 20, lastMessageId: 24 }),
    ).toBe(true);
    const done = () =>
      suDb.schedulerJob.updateMany({
        where: {
          tenantId,
          kind: "AFTER_TRANSFER_SCREEN",
          dedupeKey: afterTransferDedupeKey(instanceId, conv),
        },
        data: { status: "DONE" },
      });
    // The burst finished and another began: the bound starts over, and what the row was armed for
    // does not. A voice note of the first burst, transcribed only now, is still screened, and the
    // run it arms reads from it.
    await done();
    expect(await arm({ messageId: 30 })).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({ fromMessageId: 30 });
    expect(await arm({ lateMessageId: 9, messageId: 9 })).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({ fromMessageId: 9 });
    await done();
    expect(await arm({ lateMessageId: 22, messageId: 22 })).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({
      fromMessageId: 22,
      armed: [
        [7, 7],
        [8, 8],
        [9, 9],
        [20, 24],
        [30, 30],
      ],
    });
    // Only so many are kept, newest first to stay.
    for (let id = 101; id <= 120; id += 1) await arm({ messageId: id });
    expect(await arm({ lateMessageId: 21, messageId: 21 })).toBe(false);
    expect(await arm({ lateMessageId: 101, messageId: 101 })).toBe(true);
    // Another agent's row is nobody's span.
    const row0 = await jobFor(conv);
    await suDb.schedulerJob.updateMany({
      where: {
        tenantId,
        kind: "AFTER_TRANSFER_SCREEN",
        dedupeKey: afterTransferDedupeKey(instanceId, conv),
      },
      data: {
        payload: {
          ...(row0?.payload as Record<string, unknown>),
          agentId: "1",
          lateMessageIds: [],
        },
      },
    });
    expect(await arm({ lateMessageId: 110, messageId: 110 })).toBe(false);
  });

  test("nothing at or behind a /reset arms a screening, and no run reads behind it", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const c = await convRow(conv);
    const key = {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN" as const,
      dedupeKey: afterTransferDedupeKey(instanceId, conv),
    };
    await suDb.schedulerJob.deleteMany({ where: key });
    const arm = (over: Record<string, unknown>) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        base: appDb,
        ...over,
      });
    expect(await arm({ messageId: 40 })).toBe(true);
    // The command, as it marks the row: retirement keeps the payload, span included.
    await retireJobsByDedupeKey(tenantId, key.kind, key.dedupeKey, appDb);
    await suDb.conversation.update({
      where: { id: c.id },
      data: { resetAtMessageId: 50 },
    });
    expect(await arm({ lateMessageId: 40, messageId: 40 })).toBe(false);
    expect(await arm({ messageId: 50 })).toBe(false);
    expect(
      await arm({ coalesced: true, messageId: 45, lastMessageId: 50 }),
    ).toBe(false);
    expect((await jobFor(conv))?.status).toBe("DONE");
    // A burst the command landed in the middle of starts after it.
    expect(
      await arm({ coalesced: true, messageId: 45, lastMessageId: 55 }),
    ).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({
      fromMessageId: 51,
      armed: [[45, 55]],
    });
    expect(await arm({ lateMessageId: 47 })).toBe(false);
    expect(await arm({ lateMessageId: 52, messageId: 52 })).toBe(true);

    // And a run armed before the fence moved reads nothing behind it.
    const other = ++convSeq;
    await deliver(other, HELD);
    await suDb.conversation.update({
      where: { id: (await convRow(other)).id },
      data: { resetAtMessageId: 3 },
    });
    const seen: string[] = [];
    const cw = fakeChatwoot({
      convId: other,
      held: HELD,
      messages: [
        row(1, 1, "Vou te transferir."),
        row(2, 0, "isso foi no episódio anterior"),
        row(3, 0, "/reset"),
        row(4, 0, FAINTED),
      ],
    });
    await afterTransferScreenHandler(await claimed(other, 2), appDb, {
      makeClient: cw.makeClient,
      makeModel: (() =>
        guardrailModel(async (msgs) => {
          seen.push(JSON.stringify(msgs));
          return {
            content: JSON.stringify({
              violated: true,
              categories: ["emergência"],
              rationale: RATIONALE,
            }),
          };
        })) as never,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("desmaiou");
    expect(seen[0]).not.toContain("episódio anterior");
    expect(seen[0]).not.toContain("/reset");
    // The read after the judge stands on the same floor, so the run is the one it screened.
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
  });

  test("what is sent is what is saved at the send, and a verdict or an allow the settings no longer stand behind is given back", async () => {
    const g = AGENT_SETTINGS.guardrails;
    const AUTH = {
      enabled: true,
      url: "https://203.0.113.9:9443/check",
      method: "POST",
      mode: "perMessage",
    };
    // Each edit lands in the second read of the newest page: after the judge, past the settings
    // read that follows it.
    const editedAtTheSend = async (
      settings: Record<string, unknown>,
      before: Record<string, unknown> = AGENT_SETTINGS,
    ) => {
      await setAgent({ settings: before });
      const conv = ++convSeq;
      await deliver(conv, HELD);
      let reads = 0;
      const at = new Date("2026-11-30T02:00:00Z");
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
        onRead: async (after) => {
          if (after === null && ++reads === 2) await setAgent({ settings });
        },
      });
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("trip").makeModel,
        now: () => at,
      });
      await setAgent({ settings: AGENT_SETTINGS });
      return { conv, cw, out, at };
    };
    // The notice's own text and label, and the labels off limits: the ones that count are the ones
    // saved now. The new label was fenced off until this very edit.
    const text = await editedAtTheSend(
      {
        ...AGENT_SETTINGS,
        guardrails: {
          ...g,
          input: {
            ...g.input,
            afterTransfer: {
              ...g.input.afterTransfer,
              message: "Ligue 193.",
              label: "retorno-urgente",
            },
          },
        },
      },
      { ...AGENT_SETTINGS, setLabels: { protected: ["retorno-urgente"] } },
    );
    expect(text.cw.sent.filter((m) => !m.private).map((m) => m.text)).toEqual([
      "Ligue 193.",
    ]);
    expect(text.cw.labelWrites).toEqual([["retorno-urgente"]]);
    // The policy the verdict answered, and the contact gate the allow came from: nothing is sent,
    // the reservation is given back and the burst is screened again.
    for (const settings of [
      { ...AGENT_SETTINGS, guardrails: { ...g, customPolicy: "Outra." } },
      { ...AGENT_SETTINGS, contactAuth: AUTH },
    ]) {
      const r = await editedAtTheSend(settings);
      expect(r.out).toEqual({ outcome: "reschedule", runAt: r.at });
      expect(r.cw.sent).toEqual([]);
      const after = await convRow(r.conv);
      expect(after.afterTransferNoticePendingAt).toBeNull();
      expect(after.afterTransferNoticeAt).toBeNull();
    }

    // While the judge ran: the contact gate switched on, and the contact merged away.
    for (const during of [
      () => setAgent({ settings: { ...AGENT_SETTINGS, contactAuth: AUTH } }),
      async (conv: number) => {
        await suDb.conversation.update({
          where: { id: (await convRow(conv)).id },
          data: { contactId: null },
        });
      },
    ]) {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const at = new Date("2026-11-30T02:30:00Z");
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: trippingAfter(() => during(conv)),
        now: () => at,
      });
      await setAgent({ settings: AGENT_SETTINGS });
      expect(out).toEqual({ outcome: "reschedule", runAt: at });
      expect(cw.sent).toEqual([]);
      expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
    }
  });

  test("a run a newer message superseded stops before the judge, and a run called off stops asking the contact gate", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        contactAuth: {
          enabled: true,
          url: "https://203.0.113.9:9443/check",
          method: "POST",
          mode: "perMessage",
        },
      },
    });
    const three = [
      row(1, 1, "Vou te transferir."),
      row(2, 0, FAINTED),
      row(3, 0, "alô?"),
      row(4, 0, "tem alguém aí?"),
    ];
    const start = async () => {
      const conv = ++convSeq;
      await deliver(conv, HELD);
      const contactId = (await convRow(conv)).contactId;
      if (contactId === null) throw new Error("no mirrored contact");
      await suDb.contact.update({
        where: { id: contactId },
        data: { phone: `+55119${String(conv).padStart(8, "0")}` },
      });
      return {
        conv,
        cw: fakeChatwoot({ convId: conv, held: HELD, messages: three }),
      };
    };
    const rearm = (conv: number) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        messageId: 5,
        base: appDb,
      });
    const allow = () =>
      new Response(JSON.stringify({ authorized: true }), { status: 200 });
    const j = judge("trip");

    // A newer message re-arms the row during the first authorization call: the rest of the burst
    // is not forwarded, and nothing is billed.
    const a = await start();
    let asked = 0;
    await afterTransferScreenHandler(await claimed(a.conv), appDb, {
      makeClient: a.cw.makeClient,
      makeModel: j.makeModel,
      contactAuthFetch: (async () => {
        asked += 1;
        await rearm(a.conv);
        return allow();
      }) as unknown as typeof fetch,
    });
    expect(asked).toBe(1);
    expect(j.calls()).toBe(0);
    expect((await jobFor(a.conv))?.status).toBe("PENDING");

    // The same during the ceiling's read.
    const b = await start();
    await afterTransferScreenHandler(await claimed(b.conv), appDb, {
      makeClient: b.cw.makeClient,
      makeModel: j.makeModel,
      contactAuthFetch: (async () => allow()) as unknown as typeof fetch,
      spendCeiling: (async () => {
        await rearm(b.conv);
        return { state: "allowed" };
      }) as unknown as typeof spendCeilingVerdict,
    });
    expect(j.calls()).toBe(0);

    // A shutdown during the first call reaches the request in flight, and no other is made.
    const c = await start();
    const off = new AbortController();
    const signals: Array<boolean | undefined> = [];
    const out = await afterTransferScreenHandler(await claimed(c.conv), appDb, {
      makeClient: c.cw.makeClient,
      makeModel: j.makeModel,
      signal: off.signal,
      contactAuthFetch: (async (_url: unknown, init?: RequestInit) => {
        off.abort();
        signals.push(init?.signal?.aborted);
        return allow();
      }) as unknown as typeof fetch,
    });
    expect(signals).toEqual([true]);
    expect(out).toMatchObject({ outcome: "fail" });
    expect(j.calls()).toBe(0);

    // A row another worker claimed under a newer token, after this run's lease ran out.
    const d = await start();
    let again = 0;
    await afterTransferScreenHandler(await claimed(d.conv), appDb, {
      makeClient: d.cw.makeClient,
      makeModel: j.makeModel,
      contactAuthFetch: (async () => {
        again += 1;
        await suDb.schedulerJob.updateMany({
          where: {
            tenantId,
            kind: "AFTER_TRANSFER_SCREEN",
            dedupeKey: afterTransferDedupeKey(instanceId, d.conv),
          },
          data: { claimSeq: { increment: 1 } },
        });
        return allow();
      }) as unknown as typeof fetch,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(again).toBe(1);
    expect(j.calls()).toBe(0);
  });

  test("a /reset keeps what a message newer than the command armed, and retires the rest", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const key = {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN" as const,
      dedupeKey: afterTransferDedupeKey(instanceId, conv),
    };
    await suDb.schedulerJob.deleteMany({ where: key });
    const arm = (over: Record<string, unknown>) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        base: appDb,
        ...over,
      });
    const at = new Date("2026-11-30T03:00:00Z");
    const reset = (commandMessageId: number | null) =>
      retireAfterTransferScreenAtReset({
        tenantId,
        instanceId,
        conversationId: conv,
        commandMessageId,
        base: appDb,
        now: () => at,
      });
    // Everything on the row is the closed episode's.
    await arm({ messageId: 40 });
    await reset(50);
    let job = await jobFor(conv);
    expect(job?.status).toBe("DONE");
    expect(
      ((job?.payload ?? {}) as { cancelledAt?: unknown }).cancelledAt,
    ).toBeDefined();
    // The command's delivery was late: a message of the new episode is already on the row, and
    // the run that had it claimed is superseded.
    await suDb.schedulerJob.deleteMany({ where: key });
    await arm({ messageId: 40 });
    await arm({ messageId: 60 });
    const before = await claimed(conv);
    await reset(50);
    job = await jobFor(conv);
    expect(job?.status).toBe("PENDING");
    expect(job?.claimSeq).not.toBe(before.claimSeq);
    expect(job?.runAt.getTime()).toBeGreaterThanOrEqual(at.getTime());
    expect(job?.payload).toEqual({
      instanceId: String(instanceId),
      conversationId: conv,
      agentId: String(agentId),
      burstStartedAt: expect.any(Number),
      fromMessageId: 51,
      armed: [[60, 60]],
      lateMessageIds: [],
    });
    // A command that names no message retires the row whole, and so does one that finds it done.
    await reset(null);
    expect((await jobFor(conv))?.status).toBe("DONE");
    await reset(10);
    expect((await jobFor(conv))?.status).toBe("DONE");
  });

  test("a run armed by a transcription alone answers for that message, not for what came after a reply to it", async () => {
    const conv = ++convSeq;
    const key = {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN" as const,
      dedupeKey: afterTransferDedupeKey(instanceId, conv),
    };
    const arm = (over: Record<string, unknown>) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        base: appDb,
        ...over,
      });
    const only = async () =>
      (((await jobFor(conv))?.payload ?? {}) as Record<string, unknown>)
        .onlyFor;
    const done = () =>
      suDb.schedulerJob.updateMany({ where: key, data: { status: "DONE" } });
    await arm({ messageId: 5 });
    await arm({ messageId: 6 });
    expect(await only()).toBeUndefined();
    // On a waiting ordinary run the transcription just joins it.
    await arm({ lateMessageId: 5, messageId: 5 });
    expect(await only()).toBeUndefined();
    // On finished business it opens a run of its own, which a second transcription joins.
    await done();
    await arm({ messageId: 7 });
    await done();
    await arm({ lateMessageId: 6, messageId: 6 });
    expect(await only()).toEqual([6]);
    await arm({ lateMessageId: 7, messageId: 7 });
    expect(await only()).toEqual([6, 7]);
    // An ordinary message makes it an ordinary run again.
    await arm({ messageId: 8 });
    expect(await only()).toBeUndefined();

    // The run: a person answered the voice note, and the customer wrote again since.
    const ran = ++convSeq;
    await deliver(ran, HELD);
    const cw = fakeChatwoot({
      convId: ran,
      held: HELD,
      messages: [
        row(1, 0, FAINTED),
        row(2, 1, "Já estamos cuidando disso."),
        row(3, 0, "obrigado"),
      ],
    });
    const j = judge("trip");
    const job = await claimed(ran);
    const run = (onlyFor: number[]) =>
      afterTransferScreenHandler(
        { ...job, payload: { ...job.payload, onlyFor } },
        appDb,
        { makeClient: cw.makeClient, makeModel: j.makeModel },
      );
    await run([1]);
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
    // Still unanswered, it is screened with what follows it.
    await run([3]);
    expect(j.calls()).toBe(1);
  });

  test("a job with nothing to screen and nothing to reconcile ends before Chatwoot is reached", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const job = await claimed(conv);
    const unreachable = (async () => {
      throw new Error("chatwoot is down");
    }) as never;
    await setAgent({ enabled: false });
    const off = await afterTransferScreenHandler(job, appDb, {
      makeClient: unreachable,
    });
    await setAgent({ enabled: true });
    expect(off).toEqual({ outcome: "done" });
    const { fromMessageId: _from, ...nameless } = job.payload;
    expect(
      await afterTransferScreenHandler({ ...job, payload: nameless }, appDb, {
        makeClient: unreachable,
      }),
    ).toEqual({ outcome: "done" });
    // With something to screen, Chatwoot is asked, and its outage is the job's to retry.
    await expect(
      afterTransferScreenHandler(job, appDb, { makeClient: unreachable }),
    ).rejects.toThrow("chatwoot is down");
  });

  test("a /reset that lands while the labels are read writes no label", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      onLabelsRead: () =>
        retireJobsByDedupeKey(
          tenantId,
          "AFTER_TRANSFER_SCREEN",
          afterTransferDedupeKey(instanceId, conv),
          appDb,
        ),
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
    });
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
    expect(cw.labelWrites).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticeAt).toBeNull();
  });

  test("an arm the database refused throws, so the caller's own retry arms it later", async () => {
    const down = new Proxy(
      {},
      {
        get() {
          throw new Error("db down");
        },
      },
    ) as unknown as PrismaClient;
    await expect(
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: ++convSeq,
        agentId,
        status: "open",
        assigneeType: "User",
        messageId: 1,
        base: down,
      }),
    ).rejects.toThrow("db down");
  });

  test("a caller that resolved its agent before the inbox was rebound does not replace the new agent's job", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const before = await jobFor(conv);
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
    const armed = await armAfterTransferScreen({
      tenantId,
      instanceId,
      conversationId: conv,
      agentId,
      status: "open",
      assigneeType: "User",
      messageId: 999_999,
      base: appDb,
    });
    await suDb.inbox.update({ where: { id: inbox.id }, data: { agentId } });
    await suDb.agent.delete({ where: { id: other.id } });
    expect(armed).toBe(false);
    expect((await jobFor(conv))?.payload).toEqual(before?.payload);
  });

  test("a newer message that re-arms the row after the reservation, before the send: the old verdict sends nothing and gives the reservation back", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    // The first database round trip after the reservation is the last read of the settings.
    let fired = false;
    const base = beforeEachTransaction(async () => {
      if (fired) return;
      if ((await convRow(conv)).afterTransferNoticePendingAt === null) return;
      fired = true;
      await armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        messageId: 4,
        base: appDb,
      });
    });
    const out = await afterTransferScreenHandler(await claimed(conv), base, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
    });
    expect(fired).toBe(true);
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticePendingAt).toBeNull();
    expect(after.afterTransferNoticeAt).toBeNull();
    expect((await jobFor(conv))?.status).toBe("PENDING");
  });

  test("a run that changed and is still unanswered is screened again from the same bound, not closed", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let more = false;
    const at = new Date("2026-11-30T01:00:00Z");
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      // Chatwoot already has the follow-up; its webhook has not been processed.
      messages: () =>
        more ? [...transferred, row(4, 0, "alô?")] : transferred,
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        more = true;
      }),
      now: () => at,
    });
    expect(out).toEqual({ outcome: "reschedule", runAt: at });
    expect(cw.sent).toEqual([]);
    // The next pass reads both, under the bound it kept, and the emergency gets its notice.
    const seen: string[] = [];
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: (() =>
        guardrailModel(async (msgs) => {
          seen.push(JSON.stringify(msgs));
          return {
            content: JSON.stringify({
              violated: true,
              categories: ["emergência"],
              rationale: RATIONALE,
            }),
          };
        })) as never,
      now: () => at,
    });
    expect(seen[0]).toContain("desmaiou");
    expect(seen[0]).toContain("alô?");
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
  });

  test("a row a newer message re-armed while the judge ran is not this run's to reserve, even with the same text on the conversation", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      // The re-arm puts the row back to waiting and does not move the claim's token.
      makeModel: trippingAfter(() =>
        armAfterTransferScreen({
          tenantId,
          instanceId,
          conversationId: conv,
          agentId,
          status: "open",
          assigneeType: "User",
          messageId: 3,
          base: appDb,
        }),
      ),
    });
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticePendingAt).toBeNull();
    expect(after.afterTransferNoticeAt).toBeNull();
    expect((await jobFor(conv))?.status).toBe("PENDING");
    // And a row claimed again under a newer token, after this run's lease ran out, is the other
    // run's.
    const stale = ++convSeq;
    await deliver(stale, HELD);
    const cw2 = fakeChatwoot({
      convId: stale,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(stale), appDb, {
      makeClient: cw2.makeClient,
      makeModel: trippingAfter(async () => {
        await suDb.schedulerJob.updateMany({
          where: {
            tenantId,
            kind: "AFTER_TRANSFER_SCREEN",
            dedupeKey: afterTransferDedupeKey(instanceId, stale),
          },
          data: { claimSeq: { increment: 1 } },
        });
      }),
    });
    expect(cw2.sent).toEqual([]);
    expect((await convRow(stale)).afterTransferNoticePendingAt).toBeNull();
  });

  test("an agent switched off between the last read of Chatwoot and the send says nothing, and gives the reservation back", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let reads = 0;
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      // The second read of the newest page is the one after the judge, past the settings read.
      onRead: async (after) => {
        if (after === null && ++reads === 2) await setAgent({ enabled: false });
      },
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
    });
    await setAgent({ enabled: true });
    expect(reads).toBe(2);
    expect(out).toEqual({ outcome: "done" });
    expect(cw.sent).toEqual([]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticePendingAt).toBeNull();
    expect(after.afterTransferNoticeAt).toBeNull();
  });

  test("a /reset during the authorization call, or during the ceiling's read, bills nothing", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        contactAuth: { enabled: true, url: "https://203.0.113.9:9443/check" },
      },
    });
    const retire = (conv: number) =>
      retireJobsByDedupeKey(
        tenantId,
        "AFTER_TRANSFER_SCREEN",
        afterTransferDedupeKey(instanceId, conv),
        appDb,
      );
    const during = ++convSeq;
    await deliver(during, HELD);
    const contactId = (await convRow(during)).contactId;
    if (contactId === null) throw new Error("no mirrored contact");
    await suDb.contact.update({
      where: { id: contactId },
      data: { phone: "+5511988887777" },
    });
    const j = judge("trip");
    const asked: string[] = [];
    const ceiling = (async (p: { source: string }) => {
      asked.push(p.source);
      return { state: "allowed" };
    }) as unknown as typeof spendCeilingVerdict;
    const cw = fakeChatwoot({
      convId: during,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(during), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
      spendCeiling: ceiling,
      contactAuthFetch: (async () => {
        await retire(during);
        return new Response(JSON.stringify({ authorized: true }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    // Retired before the spend gate: no budget is asked about, and no judge is paid.
    expect(asked).toEqual([]);
    expect(j.calls()).toBe(0);

    const later = ++convSeq;
    await deliver(later, HELD);
    const cw2 = fakeChatwoot({
      convId: later,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(later), appDb, {
      makeClient: cw2.makeClient,
      makeModel: j.makeModel,
      spendCeiling: (async () => {
        await retire(later);
        return { state: "allowed" };
      }) as unknown as typeof spendCeilingVerdict,
    });
    expect(j.calls()).toBe(0);
    expect(cw2.sent).toEqual([]);
  });

  test("armed with nobody's word on who holds it, the mirror answers", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const c = await convRow(conv);
    const clear = () =>
      suDb.schedulerJob.deleteMany({
        where: {
          tenantId,
          kind: "AFTER_TRANSFER_SCREEN",
          dedupeKey: afterTransferDedupeKey(instanceId, conv),
        },
      });
    const arm = () =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        coalesced: true,
        messageId: 41,
        base: appDb,
      });
    // The handled watermark is not the bound: a message that met the closed gate after the burst
    // was armed has already moved it past the burst.
    await suDb.conversation.update({
      where: { id: c.id },
      data: { lastHandledMessageId: 90 },
    });
    await clear();
    expect(await arm()).toBe(true);
    expect((await jobFor(conv))?.payload).toMatchObject({ fromMessageId: 41 });
    // Back with the bot on the mirror: nothing to arm.
    await suDb.conversation.update({
      where: { id: c.id },
      data: { status: "pending", assigneeType: null },
    });
    await clear();
    expect(await arm()).toBe(false);
    expect(await jobFor(conv)).toBeNull();
  });

  test("a message that lands while a run is reading keeps the earlier ones in the next screening, for the same agent only", async () => {
    const conv = ++convSeq;
    const key = {
      tenantId,
      kind: "AFTER_TRANSFER_SCREEN" as const,
      dedupeKey: afterTransferDedupeKey(instanceId, conv),
    };
    const arm = (messageId: number) =>
      armAfterTransferScreen({
        tenantId,
        instanceId,
        conversationId: conv,
        agentId,
        status: "open",
        assigneeType: "User",
        messageId,
        base: appDb,
      });
    const from = async () =>
      ((await jobFor(conv))?.payload as Record<string, unknown> | undefined)
        ?.fromMessageId;
    await arm(5);
    // The worker claimed it and its run is at the judge when the customer writes again.
    await suDb.schedulerJob.updateMany({
      where: key,
      data: { status: "CLAIMED" },
    });
    await arm(9);
    expect(await from()).toBe(5);
    expect((await jobFor(conv))?.status).toBe("PENDING");
    // Finished business: the next message opens its own run.
    await suDb.schedulerJob.updateMany({
      where: key,
      data: { status: "DONE" },
    });
    await arm(12);
    expect(await from()).toBe(12);
    // A waiting row another agent armed, before the inbox was rebound: this agent starts at its own
    // message, and the other's burst is not handed to its judge.
    const row0 = await jobFor(conv);
    await suDb.schedulerJob.updateMany({
      where: key,
      data: {
        payload: {
          ...(row0?.payload as Record<string, unknown>),
          agentId: "1",
          fromMessageId: 3,
        },
      },
    });
    await arm(20);
    expect(await from()).toBe(20);
  });

  test("the team taking the conversation while the webhook asks the contact gate still gets the message screened", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        // With no debounce the webhook asks the endpoint itself, where this exit is.
        debounce: { enabled: false },
        contactAuth: { enabled: true, url: "https://203.0.113.9:9443/check" },
      },
    });
    const conv = ++convSeq;
    // First on the mirror as the bot's, with a contact the endpoint can be asked about.
    await deliver(conv, { assigneeType: null, status: "resolved" }, "oi");
    const c = await convRow(conv);
    if (c.contactId === null) throw new Error("no mirrored contact");
    await suDb.contact.update({
      where: { id: c.contactId },
      data: { phone: "+5511988887777" },
    });
    // Reopened and back with the bot, as the mirror has it when the next message arrives.
    await suDb.conversation.update({
      where: { id: c.id },
      data: { status: "pending", assigneeType: null, assigneeId: null },
    });
    let asked = 0;
    await deliverEvent(
      conv,
      { assigneeType: null, status: "pending" },
      { event: "message_created", id: ++messageSeq, content: FAINTED },
      {},
      // The endpoint allows, and a person takes the conversation while it thinks.
      (async () => {
        asked += 1;
        await suDb.conversation.update({
          where: { id: c.id },
          data: { status: "open", assigneeType: "User", assigneeId: 17 },
        });
        return new Response(JSON.stringify({ authorized: true }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    );
    await setAgent({ settings: AGENT_SETTINGS });
    expect(asked).toBe(1);
    const job = await jobFor(conv);
    expect(job?.status).toBe("PENDING");
    expect(job?.payload).toMatchObject({ fromMessageId: messageSeq });
  });

  test("a deadline that falls while the ceiling is read stops the run before the judge", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j = judge("trip");
    const off = new AbortController();
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
      signal: off.signal,
      spendCeiling: (async () => {
        off.abort();
        return { state: "allowed" };
      }) as unknown as typeof spendCeilingVerdict,
    });
    expect(out).toMatchObject({ outcome: "fail" });
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
  });

  test("a deadline that falls while the note is posted leaves the reservation for the retry", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const at = new Date("2026-11-29T23:00:00Z");
    const off = new AbortController();
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
      onPrivateNote: async () => {
        off.abort();
        throw new Error("The operation was aborted.");
      },
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
      signal: off.signal,
      now: () => at,
    });
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
    expect(cw.labelWrites).toEqual([]);
    const after = await convRow(conv);
    expect(after.afterTransferNoticePendingAt).toEqual(at);
    expect(after.afterTransferNoticeAt).toBeNull();
    // A note that failed with the run still wanted is the documented loss: logged, and stamped.
    const other = ++convSeq;
    await deliver(other, HELD);
    const cw2 = fakeChatwoot({
      convId: other,
      held: HELD,
      messages: transferred,
      onPrivateNote: async () => {
        throw new Error("chatwoot 502");
      },
    });
    await afterTransferScreenHandler(await claimed(other), appDb, {
      makeClient: cw2.makeClient,
      makeModel: judge("trip").makeModel,
      now: () => at,
    });
    expect((await convRow(other)).afterTransferNoticeAt).toEqual(at);
    expect((await noticeLines(other)).at(-1)?.detail).toMatchObject({
      noted: false,
    });
  });

  test("the labels off limits are read from the same save as the notice's label", async () => {
    const OTHER = "retorno-urgente";
    const g = AGENT_SETTINGS.guardrails;
    const withLabel = (label: string, fenced: string[]) => ({
      ...AGENT_SETTINGS,
      setLabels: { protected: fenced },
      guardrails: {
        ...g,
        input: {
          ...g.input,
          afterTransfer: { ...g.input.afterTransfer, label },
        },
      },
    });
    // One valid edit while the judge runs: the label leaves the fenced list and becomes the notice's.
    await setAgent({ settings: withLabel(LABEL, [OTHER]) });
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(() =>
        setAgent({ settings: withLabel(OTHER, []) }),
      ),
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(cw.labelWrites).toEqual([[OTHER]]);
  });

  test("nothing older than the message that armed the burst is read, so a transfer with no public reply drags no earlier message in", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD, "obrigado");
    // The first message tripped the input checks in its own turn, which transferred without a
    // word to the customer. Nothing public separates it from the harmless one that came after.
    const messages = [row(1, 0, FAINTED), row(2, 0, "obrigado")];
    const seen: string[] = [];
    const makeModel = (() =>
      guardrailModel(async (msgs) => {
        seen.push(JSON.stringify(msgs));
        return {
          content: JSON.stringify({
            violated: false,
            categories: [],
            rationale: "",
          }),
        };
      })) as never;
    const cw = fakeChatwoot({ convId: conv, held: HELD, messages });
    await afterTransferScreenHandler(await claimed(conv, 2), appDb, {
      makeClient: cw.makeClient,
      makeModel,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("obrigado");
    expect(seen[0]).not.toContain("desmaiou");
    // A row that names no first message cannot say what armed it, and reads nothing.
    await afterTransferScreenHandler(await claimed(conv, null), appDb, {
      makeClient: cw.makeClient,
      makeModel,
    });
    expect(seen).toHaveLength(1);
    // And one armed for a message that is not unanswered any more has nothing to read.
    await afterTransferScreenHandler(await claimed(conv, 3), appDb, {
      makeClient: cw.makeClient,
      makeModel,
    });
    expect(seen).toHaveLength(1);
  });

  test("the same words from a newer message, after a person answered, are a different run: the verdict of the old one sends nothing", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    let repeated = false;
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: () =>
        repeated
          ? [...transferred, row(4, 1, "Oi, aqui é a Ana."), row(5, 0, FAINTED)]
          : transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => {
        repeated = true;
      }),
    });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
  });

  test("a run the scheduler called off bills nothing and writes nothing", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j = judge("trip");
    const off = new AbortController();
    off.abort();
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: j.makeModel,
      signal: off.signal,
    });
    expect(out).toMatchObject({ outcome: "fail" });
    expect(j.calls()).toBe(0);
    expect(cw.sent).toEqual([]);
    // Called off while the judge thought: the verdict is not acted on.
    const late = new AbortController();
    const out2 = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(async () => late.abort()),
      signal: late.signal,
    });
    expect(out2).toMatchObject({ outcome: "fail" });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
  });

  test("a label the operator fenced off is refused on the write, dropped on import and never written by a notice", async () => {
    const bag = (label: string | null, fenced: string[]) => ({
      setLabels: { protected: fenced },
      guardrails: {
        enabled: true,
        input: {
          enabled: true,
          afterTransfer: { enabled: true, message: NOTICE, label },
        },
      },
    });
    let thrown: unknown;
    try {
      assertSettingsAfterTransferNotice(bag("Atencao-Urgente", [LABEL]));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(InvalidSettingsValueError);
    expect((thrown as InvalidSettingsValueError).statusCode).toBe(422);
    expect((thrown as Error).message).toContain(
      "guardrails.input.afterTransfer.label",
    );
    assertSettingsAfterTransferNotice(bag(LABEL, ["outra"]));
    assertSettingsAfterTransferNotice(bag(null, [LABEL]));

    const imported = bag(LABEL, [LABEL]);
    expect(dropUnusableImportedSettingsInPlace(imported).paths).toEqual([
      "guardrails.input.afterTransfer.label",
    ]);
    expect(imported.guardrails.input.afterTransfer).toMatchObject({
      enabled: true,
      label: null,
    });

    // A configuration stored before the write refused the pair: the notice goes out, the label
    // does not, and the line says so.
    await setAgent({
      settings: { ...AGENT_SETTINGS, setLabels: { protected: [LABEL] } },
    });
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
    expect(cw.labelWrites).toEqual([]);
    expect((await noticeLines(conv)).at(-1)?.detail).toMatchObject({
      outcome: "notice_sent",
      labeled: false,
    });
  });

  test("a /reset that lands while the label waits its turn in the queue leaves the label unwritten", async () => {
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
    await until("the note to be posted", () => cw.sent.length === 2);
    await retireJobsByDedupeKey(
      tenantId,
      "AFTER_TRANSFER_SCREEN",
      afterTransferDedupeKey(instanceId, conv),
      appDb,
    );
    release();
    await holding;
    await running;
    expect(cw.labelWrites).toEqual([]);
    // Not settled, and no line claiming a label: the reservation is what a retry would go by.
    const after = await convRow(conv);
    expect(after.afterTransferNoticeAt).toBeNull();
    expect(after.afterTransferNoticePendingAt).not.toBeNull();
    expect(
      (await noticeLines(conv)).some((l) => l.detail.outcome === "notice_sent"),
    ).toBe(false);
  });

  test("the input policy edited while the judge ran: the verdict is dropped and the burst is screened again", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const at = new Date("2026-11-29T19:00:00Z");
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const out = await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: trippingAfter(() =>
        setAgent({
          settings: {
            ...AGENT_SETTINGS,
            guardrails: {
              ...AGENT_SETTINGS.guardrails,
              customPolicy: "Só emergências respiratórias.",
            },
          },
        }),
      ),
      now: () => at,
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(out).toEqual({ outcome: "reschedule", runAt: at });
    expect(cw.sent).toEqual([]);
    expect((await convRow(conv)).afterTransferNoticePendingAt).toBeNull();
  });

  test("a clean screening leaves its own line, with no text on it", async () => {
    const conv = ++convSeq;
    await deliver(conv, HELD, "bom dia, tudo bem?");
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: [row(1, 0, "bom dia, tudo bem?")],
    });
    await afterTransferScreenHandler(await claimed(conv), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("clean").makeModel,
    });
    const lines = await noticeLines(conv);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe("ok");
    expect(lines[0]?.detail).toEqual({
      direction: "input",
      afterTransfer: true,
      outcome: "clean",
    });
    expect(cw.sent).toEqual([]);
  });

  test("the ceiling is not asked for a screening that would reach no provider, and each refused burst is told apart", async () => {
    const g = AGENT_SETTINGS.guardrails;
    const over = (asked: string[]) =>
      (async (p: { source: string }) => {
        asked.push(p.source);
        return { state: "over", usedUsd: 9, ceilingUsd: 5 };
      }) as unknown as typeof spendCeilingVerdict;
    const ceilingLines = async (conv: number) =>
      (
        await flowLogRows(suDb, {
          where: {
            tenantId,
            stage: "spend_ceiling",
            conversationId: (await convRow(conv)).id,
          },
          orderBy: { id: "asc" },
        })
      ).length;
    // No key: the gate reports the missing credential, and the budget is not blamed.
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        guardrails: { ...g, credentialRef: null },
      },
    });
    const keyless = ++convSeq;
    await deliver(keyless, HELD);
    const asked: string[] = [];
    const cw = fakeChatwoot({
      convId: keyless,
      held: HELD,
      messages: transferred,
    });
    await afterTransferScreenHandler(await claimed(keyless), appDb, {
      makeClient: cw.makeClient,
      makeModel: judge("trip").makeModel,
      spendCeiling: over(asked),
    });
    await setAgent({ settings: AGENT_SETTINGS });
    expect(asked).toEqual([]);
    expect(await ceilingLines(keyless)).toBe(0);

    // Two bursts of one conversation, both refused inside the same ten minutes: two lines, and a
    // retry of the second adds none.
    const conv = ++convSeq;
    await deliver(conv, HELD);
    const first = await claimed(conv);
    const run = (job: ClaimedJob) =>
      afterTransferScreenHandler(job, appDb, {
        makeClient: cw2.makeClient,
        makeModel: judge("trip").makeModel,
        spendCeiling: over(asked),
      });
    const cw2 = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    await run(first);
    expect(await ceilingLines(conv)).toBe(1);
    const second = {
      ...first,
      payload: {
        ...first.payload,
        burstStartedAt: (first.payload.burstStartedAt as number) + 120_000,
      },
    };
    await run(second);
    await run(second);
    expect(asked).toEqual(["inbox", "inbox", "inbox"]);
    expect(await ceilingLines(conv)).toBe(2);
    expect(cw2.sent).toEqual([]);
  });

  test("two conversations of one contact are two questions to the authorization endpoint", async () => {
    await setAgent({
      settings: {
        ...AGENT_SETTINGS,
        contactAuth: { enabled: true, url: "https://203.0.113.9:9443/check" },
      },
    });
    const a = ++convSeq;
    const b = ++convSeq;
    await deliver(a, HELD);
    await deliver(b, HELD);
    const contactId = (await convRow(a)).contactId;
    if (contactId === null) throw new Error("no mirrored contact");
    expect((await convRow(b)).contactId).toBe(contactId);
    await suDb.contact.update({
      where: { id: contactId },
      data: { phone: "+5511988887777" },
    });
    const asked: string[] = [];
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // Answers only once both askings are in, so the two are in flight together.
    const contactAuthFetch = (async (_url: unknown, init?: RequestInit) => {
      asked.push(String(init?.body ?? ""));
      if (asked.length === 2) open();
      // A shared flight would never open the gate, and the test would time out.
      await gate;
      return new Response(JSON.stringify({ authorized: true }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const run = async (conv: number) => {
      const cw = fakeChatwoot({
        convId: conv,
        held: HELD,
        messages: transferred,
      });
      await afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: judge("clean").makeModel,
        contactAuthFetch,
      });
    };
    await Promise.all([run(a), run(b)]);
    await setAgent({ settings: AGENT_SETTINGS });
    expect(asked).toHaveLength(2);
  });

  test("a test-mode agent activated on the other half of a redirect pair is activated here too", async () => {
    const WIDGET_INBOX = INBOX_ID + 1;
    const widget = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootInboxId: WIDGET_INBOX,
        name: "Widget",
        agentId,
      },
      select: { id: true },
    });
    await setAgent({
      mode: "test",
      settings: {
        ...AGENT_SETTINGS,
        channelRedirect: {
          enabled: true,
          entryInboxId: INBOX_ID,
          widgetInboxId: WIDGET_INBOX,
        },
      },
    });
    const conv = ++convSeq;
    // Armed while in production mode would be simpler, but the arming is not what is under test.
    await setAgent({ mode: "production" });
    await deliver(conv, HELD);
    await setAgent({ mode: "test" });
    const mine = await convRow(conv);
    const cw = fakeChatwoot({
      convId: conv,
      held: HELD,
      messages: transferred,
    });
    const j = judge("trip");
    const run = async () =>
      afterTransferScreenHandler(await claimed(conv), appDb, {
        makeClient: cw.makeClient,
        makeModel: j.makeModel,
      });
    // Nobody sent /teste on either half: silent.
    await run();
    expect(j.calls()).toBe(0);
    const siblingId = ++convSeq;
    await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        inboxId: widget.id,
        contactId: mine.contactId,
        chatwootConversationId: siblingId,
        status: "open",
        threadId: `${tenantId}:${instanceId}:${siblingId}`,
        lastInboundAt: new Date(),
        testActivatedAt: new Date(),
      },
    });
    await run();
    await setAgent({ mode: "production", settings: AGENT_SETTINGS });
    expect(j.calls()).toBe(1);
    expect(cw.sent.filter((m) => !m.private)).toHaveLength(1);
  });
});
